import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { authGuard } from "../auth.js";
import { env } from "../env.js";
import {
  LOTTERIES,
  UNIVERSO,
  concursoPublico,
  fetchConcurso,
  isLottery,
  maiorConcursoConhecido,
  persistDraws,
  refreshLottery,
  statusDasModalidades,
} from "../lotteryData.js";
import { relatorioTransparencia } from "../transparencia.js";

const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

/** Datas vindas do navegador: ISO 8601, com "Z" ou fuso explícito. */
const dataIso = z.string().datetime({ offset: true });

const walletGameSchema = z
  .object({
    id: z.string().min(1).max(100),
    lottery: z.enum(LOTTERIES),
    numbers: z.array(z.number().int()).min(1).max(100),
    extra: z.record(z.unknown()).nullish(),
    strategy: z.string().min(1).max(50),
    strategyLabel: z.string().min(1).max(80),
    cost: z.number().nonnegative(),
    score: z.number().int().min(0).max(100),
    scoreLabel: z.string().min(1).max(80),
    analysis: z.record(z.unknown()).nullish(),
    isBet: z.boolean().optional(),
    notes: z.string().max(1000).nullish(),
    folder: z.string().max(80).nullish(),
    bolaoId: z.string().max(100).nullish(),
    concursoAlvo: z.number().int().positive().nullish(),
    checkResult: z.record(z.unknown()).nullish(),
    createdAt: dataIso.optional(),
    /** Hora da última edição no navegador; decide conflitos no sync incremental. */
    updatedAt: dataIso.optional(),
  })
  .superRefine((game, ctx) => {
    // As dezenas alimentam o placar público de transparência: um bilhete com
    // dezenas repetidas, fora do volante ou com mais dezenas que o permitido
    // inflaria os acertos de uma estratégia.
    const { total, minAposta, maxAposta } = UNIVERSO[game.lottery];
    if (new Set(game.numbers).size !== game.numbers.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["numbers"], message: "Dezenas repetidas no bilhete" });
    }
    if (game.numbers.some((n) => n < 1 || n > total)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["numbers"],
        message: `Dezenas devem estar entre 1 e ${total}`,
      });
    }
    if (game.numbers.length < minAposta || game.numbers.length > maxAposta) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["numbers"],
        message: `O bilhete deve ter de ${minAposta} a ${maxAposta} dezenas`,
      });
    }
  });

type WalletGameInput = z.infer<typeof walletGameSchema>;

/**
 * Só o envelope derruba o PUT inteiro. Cada bilhete é validado à parte: um
 * bilhete ruim guardado num navegador antigo não pode impedir a sincronização
 * de todos os outros.
 */
const walletSyncSchema = z.object({
  games: z.array(z.unknown()).max(500),
  /**
   * Presente = cliente novo, sincronização incremental (ids ausentes NÃO são
   * apagados; só os listados aqui). Ausente = cliente antigo, substituição
   * completa da carteira.
   */
  deleted: z.array(z.unknown()).max(2000).optional(),
});

const walletDeletedSchema = z.object({ id: z.string().min(1).max(100), deletedAt: dataIso });

/** Id de um bilhete recusado, se der para ler um; vai na lista `rejeitados`. */
function idDoBruto(bruto: unknown): string | null {
  const id = (bruto as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.length > 0 && id.length <= 100 ? id : null;
}

/** Texto público das falhas de sincronização (o detalhe fica no log). */
const ERRO_PUBLICO = "Falha ao consultar as fontes de resultados";

/** Tempo máximo que uma visita espera a sincronização antes de usar o cache. */
const ESPERA_SINCRONIZACAO_MS = 8000;

/**
 * Espera a sincronização do concurso do dia, mas no máximo
 * ESPERA_SINCRONIZACAO_MS: se a fonte externa travar, responde com o cache.
 */
async function sincronizarComTeto(lottery: (typeof LOTTERIES)[number], app: FastifyInstance) {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    refreshLottery(lottery, app.log),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ESPERA_SINCRONIZACAO_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Lápides devolvidas no GET para os outros dispositivos apagarem também. */
const LAPIDE_RETENCAO_MS = 90 * 24 * 60 * 60 * 1000;

/** Concursos que nenhuma fonte tem; guardados um tempo para não repetir a busca. */
const NAO_ENCONTRADO_CACHE_MS = 5 * 60 * 1000;
const naoEncontrados = new Map<string, number>();

/**
 * Hora informada pelo navegador, sem aceitar o futuro: um relógio adiantado
 * faria aquela edição vencer todas as seguintes, de qualquer dispositivo.
 */
function horaDoCliente(valor: string | undefined, agora: Date): Date {
  if (!valor) return agora;
  const data = new Date(valor);
  return Number.isNaN(data.getTime()) || data > agora ? agora : data;
}

function dadosDoBilhete(game: WalletGameInput) {
  return {
    lottery: game.lottery,
    numbers: game.numbers,
    extra: (game.extra as any) ?? undefined,
    strategy: game.strategy,
    strategyLabel: game.strategyLabel,
    cost: game.cost,
    score: game.score,
    scoreLabel: game.scoreLabel,
    analysis: (game.analysis as any) ?? undefined,
    isBet: game.isBet ?? false,
    notes: game.notes ?? null,
    folder: game.folder ?? null,
    bolaoId: game.bolaoId ?? null,
    concursoAlvo: game.concursoAlvo ?? null,
    checkResult: (game.checkResult as any) ?? undefined,
  };
}

/**
 * Trocar dezenas, concurso, modalidade ou estratégia reinicia o carimbo do
 * servidor: senão daria para ajustar o bilhete depois do sorteio (ou mudá-lo
 * de estratégia) e entrar no placar como se tivesse sido feito antes.
 */
function mudouAposta(
  existente: { numbers: unknown; concursoAlvo: number | null; strategy: string; lottery: string },
  game: WalletGameInput,
): boolean {
  return (
    JSON.stringify(existente.numbers) !== JSON.stringify(game.numbers) ||
    (existente.concursoAlvo ?? null) !== (game.concursoAlvo ?? null) ||
    existente.strategy !== game.strategy ||
    existente.lottery !== game.lottery
  );
}

export async function lotteryRoutes(app: FastifyInstance): Promise<void> {
  /* ---------------------------------------------------------------- *
   * Saúde dos dados e transparência — públicos
   * ---------------------------------------------------------------- */

  app.get("/lottery/status", async (_request, reply) => {
    const modalidades = await statusDasModalidades();
    const falhasRecentes = await prisma.lotterySyncLog.findMany({
      where: { ok: false },
      orderBy: { startedAt: "desc" },
      take: 10,
      select: { lottery: true, startedAt: true },
    });

    // A rota é pública: o texto cru do erro (mensagem do Prisma, URL e
    // detalhes de rede) fica só nos logs. Aqui vai um aviso genérico.
    return reply.header("Cache-Control", "public, max-age=60").send({
      geradoEm: new Date().toISOString(),
      intervaloMinutos: env.SYNC_INTERVAL_MINUTES,
      modalidades: modalidades.map((modalidade) => ({
        ...modalidade,
        ultimoErro: modalidade.ultimoErro ? ERRO_PUBLICO : null,
      })),
      falhasRecentes: falhasRecentes.map((falha) => ({
        lottery: falha.lottery,
        em: falha.startedAt.toISOString(),
        erro: ERRO_PUBLICO,
      })),
    });
  });

  app.get("/lottery/transparencia/:lottery", async (request, reply) => {
    const { lottery } = request.params as { lottery: string };
    if (!isLottery(lottery)) {
      return reply.code(404).send({ message: "Modalidade desconhecida" });
    }

    const relatorio = await relatorioTransparencia(lottery);
    return reply.header("Cache-Control", "public, max-age=300").send(relatorio);
  });

  /* ---------------------------------------------------------------- *
   * Resultados — públicos
   * ---------------------------------------------------------------- */

  app.get("/lottery/:lottery/history", async (request, reply) => {
    const { lottery } = request.params as { lottery: string };
    if (!isLottery(lottery)) {
      return reply.code(404).send({ message: "Modalidade desconhecida" });
    }

    const parsed = historyQuerySchema.safeParse(request.query);
    const limit = parsed.success ? (parsed.data.limit ?? 1000) : 1000;
    const offset = parsed.success ? (parsed.data.offset ?? 0) : 0;

    // Espera a sincronização do concurso do dia. Se a fonte externa travar,
    // responde com o cache em vez de deixar a Carteira no concurso antigo.
    // Páginas antigas do histórico não dependem do concurso do dia.
    if (offset === 0) {
      await sincronizarComTeto(lottery, app);
    }

    const [registros, total] = await Promise.all([
      prisma.lotteryDrawCache.findMany({
        where: { lottery },
        orderBy: { concurso: "desc" },
        skip: offset,
        take: limit,
      }),
      prisma.lotteryDrawCache.count({ where: { lottery } }),
    ]);

    return reply
      .header("Cache-Control", offset === 0 ? "public, max-age=60" : "public, max-age=3600")
      .send({
        lottery,
        total,
        offset,
        draws: registros.map(concursoPublico),
      });
  });

  app.get("/lottery/:lottery/latest", async (request, reply) => {
    const { lottery } = request.params as { lottery: string };
    if (!isLottery(lottery)) {
      return reply.code(404).send({ message: "Modalidade desconhecida" });
    }

    // Mesmo teto do /history: a fonte externa travada não prende a resposta.
    await sincronizarComTeto(lottery, app);

    const registro = await prisma.lotteryDrawCache.findFirst({
      where: { lottery },
      orderBy: { concurso: "desc" },
    });

    if (!registro) {
      return reply.code(503).send({ message: "Resultado ainda não disponível" });
    }

    return reply.header("Cache-Control", "public, max-age=120").send(concursoPublico(registro));
  });

  app.get("/lottery/:lottery/:concurso", async (request, reply) => {
    const { lottery, concurso } = request.params as { lottery: string; concurso: string };
    if (!isLottery(lottery)) {
      return reply.code(404).send({ message: "Modalidade desconhecida" });
    }

    const numero = Number(concurso);
    if (!Number.isInteger(numero) || numero <= 0) {
      return reply.code(400).send({ message: "Concurso inválido" });
    }

    let registro = await prisma.lotteryDrawCache.findUnique({
      where: { lottery_concurso: { lottery, concurso: numero } },
    });

    if (!registro) {
      // Rota pública: sem este filtro, qualquer um disparava idas à Caixa
      // para concursos que ainda não existem (/megasena/999999999). Só vale
      // buscar até o seguinte ao maior conhecido; e um "não encontrado"
      // fica guardado alguns minutos para não repetir a busca a cada acesso.
      const chave = `${lottery}:${numero}`;
      const falhouEm = naoEncontrados.get(chave);
      const maior = await maiorConcursoConhecido(lottery);
      const recente = falhouEm !== undefined && Date.now() - falhouEm < NAO_ENCONTRADO_CACHE_MS;

      if (numero <= maior + 1 && !recente) {
        const normalizado = await fetchConcurso(lottery, numero);
        if (normalizado && normalizado.concurso === numero) {
          naoEncontrados.delete(chave);
          await persistDraws([normalizado]);
          registro = await prisma.lotteryDrawCache.findUnique({
            where: { lottery_concurso: { lottery, concurso: numero } },
          });
        } else {
          naoEncontrados.set(chave, Date.now());
          // Limpa as entradas vencidas para o mapa não crescer sem fim.
          if (naoEncontrados.size > 1000) {
            for (const [k, em] of naoEncontrados) {
              if (Date.now() - em >= NAO_ENCONTRADO_CACHE_MS) naoEncontrados.delete(k);
            }
          }
        }
      }
    }

    if (!registro) {
      return reply.code(404).send({ message: "Concurso não encontrado" });
    }

    return reply.header("Cache-Control", "public, max-age=86400").send(concursoPublico(registro));
  });

  /* ---------------------------------------------------------------- *
   * Carteira sincronizada — exige login
   * ---------------------------------------------------------------- */

  app.get("/lottery/wallet", { preHandler: authGuard }, async (request) => {
    const userId = request.user.id;
    const [games, lapides] = await Promise.all([
      prisma.lotteryWalletGame.findMany({
        where: { userId, deletedAt: null },
        orderBy: { createdAt: "desc" },
      }),
      prisma.lotteryWalletGame.findMany({
        where: { userId, deletedAt: { gte: new Date(Date.now() - LAPIDE_RETENCAO_MS) } },
        select: { id: true, deletedAt: true },
      }),
    ]);

    return {
      games: games.map((game) => ({
        id: game.id,
        lottery: game.lottery,
        numbers: game.numbers,
        extra: game.extra ?? undefined,
        strategy: game.strategy,
        strategyLabel: game.strategyLabel,
        cost: game.cost,
        score: game.score,
        scoreLabel: game.scoreLabel,
        analysis: game.analysis ?? undefined,
        isBet: game.isBet,
        notes: game.notes ?? undefined,
        folder: game.folder ?? undefined,
        bolaoId: game.bolaoId ?? undefined,
        concursoAlvo: game.concursoAlvo ?? undefined,
        checkResult: game.checkResult ?? undefined,
        createdAt: game.createdAt.toISOString(),
        updatedAt: (game.clientUpdatedAt ?? game.updatedAt).toISOString(),
      })),
      deleted: lapides.map((lapide) => ({
        id: lapide.id,
        deletedAt: (lapide.deletedAt as Date).toISOString(),
      })),
    };
  });

  app.put("/lottery/wallet", { preHandler: authGuard }, async (request, reply) => {
    const parsed = walletSyncSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    const userId = request.user.id;
    const agora = new Date();

    const games: WalletGameInput[] = [];
    const rejeitados: { id: string | null; motivo: string }[] = [];
    // Ids de todos os bilhetes recebidos, válidos ou não: no modo legado o
    // que veio no envio não vira lápide, mesmo que tenha sido recusado.
    const idsRecebidos = new Set<string>();
    for (const bruto of parsed.data.games) {
      const id = idDoBruto(bruto);
      if (id) idsRecebidos.add(id);
      const jogo = walletGameSchema.safeParse(bruto);
      if (jogo.success) {
        games.push(jogo.data);
      } else {
        rejeitados.push({ id, motivo: jogo.error.issues[0]?.message ?? "Bilhete inválido" });
      }
    }

    // Exclusões com formato inválido são só descartadas.
    const deleted = parsed.data.deleted?.flatMap((item) => {
      const pedido = walletDeletedSchema.safeParse(item);
      return pedido.success ? [pedido.data] : [];
    });

    // Ids repetidos no mesmo envio: vale a última ocorrência.
    const porIdEnviado = new Map(games.map((game) => [game.id, game]));
    const enviados = Array.from(porIdEnviado.keys());
    const naoApagar = Array.from(idsRecebidos);

    const existentes = enviados.length
      ? await prisma.lotteryWalletGame.findMany({
          where: { id: { in: enviados } },
          select: {
            id: true,
            userId: true,
            lottery: true,
            strategy: true,
            numbers: true,
            concursoAlvo: true,
            clientUpdatedAt: true,
            deletedAt: true,
          },
        })
      : [];
    const porId = new Map(existentes.map((game) => [game.id, game]));

    // Um id que já pertence a outra conta não pode ser sobrescrito. Além deste
    // filtro, toda escrita abaixo leva `userId` no where (e a criação ignora
    // id duplicado), então nem uma corrida entre o findMany e a escrita
    // consegue tocar o bilhete de outra pessoa.
    const proprios = Array.from(porIdEnviado.values()).filter((game) => {
      const existente = porId.get(game.id);
      return !existente || existente.userId === userId;
    });

    // Pedidos de exclusão do modo incremental, por id (vale o mais recente).
    const pedidos = new Map<string, Date>();
    for (const item of deleted ?? []) {
      const em = horaDoCliente(item.deletedAt, agora);
      const anterior = pedidos.get(item.id);
      if (!anterior || em > anterior) pedidos.set(item.id, em);
    }

    const operacoes: Prisma.PrismaPromise<unknown>[] = [];
    const novos: Prisma.LotteryWalletGameCreateManyInput[] = [];
    let ignorados = 0;

    for (const game of proprios) {
      const existente = porId.get(game.id);
      const editadoEm = horaDoCliente(game.updatedAt, agora);
      const dados = dadosDoBilhete(game);

      // O mesmo envio pede a exclusão depois desta edição: vale a exclusão
      // (tratada mais abaixo), não a edição.
      const apagadoNoEnvio = pedidos.get(game.id);
      if (deleted !== undefined && apagadoNoEnvio && apagadoNoEnvio >= editadoEm) {
        ignorados++;
        continue;
      }

      if (!existente) {
        novos.push({
          id: game.id,
          userId,
          createdAt: game.createdAt ? horaDoCliente(game.createdAt, agora) : agora,
          clientUpdatedAt: editadoEm,
          ...dados,
        });
        continue;
      }

      if (deleted !== undefined) {
        // Incremental: vence a edição mais recente, não a última a chegar.
        if (existente.clientUpdatedAt && existente.clientUpdatedAt > editadoEm) {
          ignorados++;
          continue;
        }
        // Apagado depois desta edição: continua apagado.
        if (existente.deletedAt && !(editadoEm > existente.deletedAt)) {
          ignorados++;
          continue;
        }
      }

      operacoes.push(
        prisma.lotteryWalletGame.updateMany({
          where: { id: game.id, userId },
          data: {
            ...dados,
            clientUpdatedAt: editadoEm,
            deletedAt: null,
            ...(mudouAposta(existente, game) ? { registradoEm: agora } : {}),
          },
        }),
      );
    }

    if (novos.length > 0) {
      // skipDuplicates: um id criado por outra conta entre o findMany e aqui
      // é ignorado em vez de sobrescrito ou de derrubar a transação.
      operacoes.unshift(prisma.lotteryWalletGame.createMany({ data: novos, skipDuplicates: true }));
    }

    let removidos = 0;

    if (deleted === undefined) {
      // Cliente antigo: a carteira enviada é a verdade e o que não veio foi
      // apagado lá. Agora vira lápide (deletedAt) em vez de sumir do banco,
      // para que os clientes novos também fiquem sabendo da exclusão.
      // Lista vazia esvazia a conta. `notIn: []` não é um filtro confiável.
      operacoes.push(
        prisma.lotteryWalletGame.updateMany({
          where: naoApagar.length
            ? { userId, deletedAt: null, id: { notIn: naoApagar } }
            : { userId, deletedAt: null },
          data: { deletedAt: agora },
        }),
      );
    } else if (pedidos.size > 0) {
      // Exclusões explícitas: só vale se a exclusão for posterior (ou igual)
      // à última edição conhecida do bilhete. Ids de outra conta não batem
      // com o where e são ignorados; ids que o servidor nunca viu também.
      const alvos = await prisma.lotteryWalletGame.findMany({
        where: { userId, id: { in: Array.from(pedidos.keys()) } },
        select: { id: true, clientUpdatedAt: true, deletedAt: true },
      });

      for (const alvo of alvos) {
        // Já é lápide: mantém a data original da exclusão.
        if (alvo.deletedAt) continue;
        const apagadoEm = pedidos.get(alvo.id) as Date;
        // Compara com a edição mais recente conhecida: a do banco ou a que
        // veio neste mesmo envio (se ela for mais nova, já foi aplicada acima).
        const editado = porIdEnviado.get(alvo.id);
        const edicoes = [alvo.clientUpdatedAt, editado ? horaDoCliente(editado.updatedAt, agora) : null]
          .filter((data): data is Date => data !== null)
          .map((data) => data.getTime());
        if (edicoes.length > 0 && apagadoEm.getTime() < Math.max(...edicoes)) continue;

        removidos++;
        operacoes.push(
          prisma.lotteryWalletGame.updateMany({
            where: { id: alvo.id, userId },
            data: { deletedAt: apagadoEm },
          }),
        );
      }
    }

    const resultados = await prisma.$transaction(operacoes);

    if (deleted === undefined) {
      const lapides = resultados[resultados.length - 1] as { count: number };
      removidos = lapides.count;
    }

    return {
      synced: proprios.length - ignorados,
      removed: removidos,
      ignored: ignorados + rejeitados.length,
      rejeitados,
    };
  });
}
