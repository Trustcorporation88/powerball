import type { FastifyBaseLogger } from "fastify";
import { prisma } from "./prisma.js";

/**
 * Busca, normalização e cache dos resultados das loterias da Caixa.
 *
 * A API oficial responde 403 para chamadas vindas de datacenters e não
 * publica cabeçalhos de CORS, então nem o servidor nem o navegador podem
 * depender só dela. Tentamos a Caixa primeiro e caímos para um espelho
 * público, gravando tudo em Postgres.
 */

export const LOTTERIES = [
  "megasena",
  "lotofacil",
  "quina",
  "duplasena",
  "diadesorte",
  "maismilionaria",
] as const;

export type Lottery = (typeof LOTTERIES)[number];

export const NOMES: Record<Lottery, string> = {
  megasena: "Mega-Sena",
  lotofacil: "Lotofácil",
  quina: "Quina",
  duplasena: "Dupla Sena",
  diadesorte: "Dia de Sorte",
  maismilionaria: "+Milionária",
};

/**
 * Universo de dezenas, quantas saem por sorteio e quantas cabem num bilhete
 * (mínimo e máximo do volante, os mesmos de src/constants/lotteryConstants.ts
 * no frontend). A carteira recusa bilhete fora disso: senão um bilhete com as
 * 60 dezenas entraria no placar público com "6 acertos".
 */
export const UNIVERSO: Record<
  Lottery,
  { total: number; sorteadas: number; minAposta: number; maxAposta: number; doisSorteios?: boolean }
> = {
  megasena: { total: 60, sorteadas: 6, minAposta: 6, maxAposta: 20 },
  lotofacil: { total: 25, sorteadas: 15, minAposta: 15, maxAposta: 20 },
  quina: { total: 80, sorteadas: 5, minAposta: 5, maxAposta: 15 },
  duplasena: { total: 50, sorteadas: 6, minAposta: 6, maxAposta: 15, doisSorteios: true },
  diadesorte: { total: 31, sorteadas: 7, minAposta: 7, maxAposta: 15 },
  maismilionaria: { total: 50, sorteadas: 6, minAposta: 6, maxAposta: 12 },
};

const CAIXA_BASE = "https://servicebus2.caixa.gov.br/portaldeloterias/api";
const MIRROR_BASE = "https://loteriascaixa-api.herokuapp.com/api";

/** Tempo mínimo entre duas idas à fonte externa disparadas por visitas. */
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;

/** Teto de concursos buscados um a um numa sincronização. */
const MAX_GAP_FETCHES = 50;

/**
 * Teto de concursos antigos faltantes (buracos no meio do histórico) buscados
 * por ciclo. Cada um custa até duas requisições externas; o resto fica para o
 * ciclo seguinte.
 */
const MAX_LACUNAS_POR_CICLO = 20;

/** Lacuna que nenhuma fonte devolveu espera este tempo antes de nova tentativa. */
const LACUNA_ESPERA_MS = 6 * 60 * 60 * 1000;
const lacunasFalhas = new Map<string, number>();

/** Sem resposta de nenhuma fonte por este tempo, a modalidade entra em alerta. */
export const SEM_RESPOSTA_ALERTA_MS = 24 * 60 * 60 * 1000;

const LOG_RETENCAO_MS = 30 * 24 * 60 * 60 * 1000;

const ultimaAtualizacao = new Map<Lottery, number>();
const emAndamento = new Map<Lottery, Promise<SyncOutcome>>();

export function isLottery(value: string): value is Lottery {
  return (LOTTERIES as readonly string[]).includes(value);
}

async function fetchJson(url: string, timeoutMs: number): Promise<any | null> {
  try {
    // O sinal vale até o fim da leitura do corpo. Antes o timer era limpo
    // logo após os cabeçalhos e um corpo que nunca terminava de chegar
    // prendia a sincronização (e o agendador) para sempre.
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: "application/json",
        // A Caixa recusa clientes sem user-agent de navegador.
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      },
    });

    if (!response.ok) return null;
    return semBytesNulos(await response.json());
  } catch {
    return null;
  }
}

/**
 * A Caixa às vezes manda textos com o caractere U+0000, que o Postgres recusa
 * em colunas de texto e JSON ("invalid byte sequence for encoding UTF8: 0x00").
 * Um único campo assim travava a gravação do concurso inteiro.
 */
const BYTE_NULO = String.fromCharCode(0);

export function semBytesNulos<T>(valor: T): T {
  if (typeof valor === "string") return valor.replaceAll(BYTE_NULO, "") as T;
  if (Array.isArray(valor)) return valor.map(semBytesNulos) as T;
  if (valor && typeof valor === "object") {
    return Object.fromEntries(
      Object.entries(valor as Record<string, unknown>).map(([chave, item]) => [
        chave.replaceAll(BYTE_NULO, ""),
        semBytesNulos(item),
      ]),
    ) as T;
  }
  return valor;
}

function toNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item) && item > 0)
    .sort((a, b) => a - b);
}

const MESES = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

function semAcento(texto: string): string {
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
}

/** A Caixa manda o mês em `nomeTimeCoracaoMesSorte`; o espelho, em `mesSorte`. */
function mesDaSorte(raw: any): string | null {
  const bruto = raw?.mesSorte ?? raw?.nomeTimeCoracaoMesSorte;
  if (!bruto || typeof bruto !== "string") return null;
  return MESES.find((mes) => semAcento(mes) === semAcento(bruto)) ?? bruto.trim();
}

/** Formato único de rateio; a Caixa usa `descricaoFaixa` e `numeroDeGanhadores`. */
export function normalizarPremiacoes(lista: unknown) {
  if (!Array.isArray(lista)) return null;
  return lista.map((item: any) => ({
    faixa: Number(item?.faixa ?? 0),
    descricao: String(item?.descricao ?? item?.descricaoFaixa ?? `${item?.faixa} acertos`),
    ganhadores: Number(item?.ganhadores ?? item?.numeroDeGanhadores ?? 0),
    valorPremio: Number(item?.valorPremio ?? 0),
  }));
}

export interface NormalizedDraw {
  lottery: Lottery;
  concurso: number;
  data: string;
  dezenas: number[];
  dezenas2: number[] | null;
  mesSorte: string | null;
  trevos: number[] | null;
  acumulou: boolean;
  premiacoes: unknown;
  estimativaProximoPremio: number;
  valorAcumuladoProximoConcurso: number;
  dataProximoConcurso: string | null;
}

export function normalize(lottery: Lottery, raw: any): NormalizedDraw | null {
  const concurso = Number(raw?.numero ?? raw?.concurso);
  if (!Number.isFinite(concurso)) return null;

  const brutas = raw?.listaDezenas ?? raw?.dezenas;

  let dezenas: number[];
  let dezenas2: number[] | null = null;

  // A Dupla Sena devolve os dois sorteios concatenados num array de 12.
  if (lottery === "duplasena" && Array.isArray(brutas) && brutas.length >= 12) {
    const numeros = brutas.map((item: unknown) => Number(item));
    const metade = Math.floor(numeros.length / 2);
    dezenas = numeros.slice(0, metade).sort((a, b) => a - b);
    dezenas2 = numeros.slice(metade).sort((a, b) => a - b);
  } else {
    dezenas = toNumbers(brutas);
    const segundo = toNumbers(raw?.dezenasSegundoSorteio ?? raw?.listaDezenasSegundoSorteio);
    dezenas2 = segundo.length > 0 ? segundo : null;
  }

  if (dezenas.length === 0) return null;

  const trevos = toNumbers(raw?.trevos ?? raw?.trevosSorteados);

  return {
    lottery,
    concurso,
    data: String(raw?.dataApuracao ?? raw?.data ?? ""),
    dezenas,
    dezenas2,
    mesSorte: mesDaSorte(raw),
    trevos: trevos.length > 0 ? trevos : null,
    acumulou: Boolean(raw?.acumulou ?? raw?.acumulado),
    premiacoes: normalizarPremiacoes(raw?.premiacoes ?? raw?.listaRateioPremio),
    estimativaProximoPremio: Number(
      raw?.valorEstimadoProximoConcurso ?? raw?.estimativaProximoPremio ?? 0,
    ),
    valorAcumuladoProximoConcurso: Number(raw?.valorAcumuladoProximoConcurso ?? 0),
    dataProximoConcurso: raw?.dataProximoConcurso ? String(raw.dataProximoConcurso) : null,
  };
}

/**
 * Calendário da Caixa (Brasília = UTC−3): de segunda a sábado o sorteio é às
 * 21h e as apostas fecham às 20h; desde 19/07/2026 o sorteio de fim de semana
 * é no domingo às 11h, com apostas até as 22h de sábado. Quando uma eleição ou
 * feriado antecipa o domingo, a data do concurso já vem como sábado.
 */
function dataDoConcurso(data: string | null | undefined) {
  const partes = String(data ?? "").split("/");
  if (partes.length !== 3) return null;
  const [dia, mes, ano] = partes.map(Number);
  if (!dia || !mes || !ano) return null;
  const domingo = new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay() === 0;
  return { ano, mes, dia, domingo };
}

/** Hora do sorteio, base para saber se o resultado já deveria ter saído. */
export function momentoDoSorteio(data: string | null | undefined): number | null {
  const d = dataDoConcurso(data);
  if (!d) return null;
  return d.domingo
    ? Date.UTC(d.ano, d.mes - 1, d.dia, 14, 0, 0)
    : Date.UTC(d.ano, d.mes - 1, d.dia + 1, 0, 0, 0);
}

/** Último instante em que um bilhete ainda vale para o concurso. */
export function fechamentoDasApostas(data: string | null | undefined): number | null {
  const d = dataDoConcurso(data);
  if (!d) return null;
  return d.domingo
    ? Date.UTC(d.ano, d.mes - 1, d.dia, 1, 0, 0)
    : Date.UTC(d.ano, d.mes - 1, d.dia, 23, 0, 0);
}

function premioDoPayload(payload: unknown): {
  estimativaProximoPremio?: number;
  valorAcumuladoProximoConcurso?: number;
  dataProximoConcurso?: string;
} {
  if (!payload || typeof payload !== "object") return {};
  const dados = payload as Record<string, unknown>;
  return {
    estimativaProximoPremio: Number(dados.estimativaProximoPremio ?? 0) || undefined,
    valorAcumuladoProximoConcurso: Number(dados.valorAcumuladoProximoConcurso ?? 0) || undefined,
    dataProximoConcurso:
      typeof dados.dataProximoConcurso === "string" ? dados.dataProximoConcurso : undefined,
  };
}

export function concursoPublico(registro: {
  concurso: number;
  data: string;
  dezenas: unknown;
  dezenas2: unknown;
  mesSorte: string | null;
  trevos: unknown;
  acumulou: boolean;
  premiacoes: unknown;
  payload: unknown;
  updatedAt?: Date;
}) {
  const premio = premioDoPayload(registro.payload);
  return {
    concurso: registro.concurso,
    data: registro.data,
    dezenas: registro.dezenas,
    dezenasSegundoSorteio: registro.dezenas2 ?? undefined,
    mesSorte: registro.mesSorte ?? undefined,
    trevos: registro.trevos ?? undefined,
    acumulou: registro.acumulou,
    premiacoes: normalizarPremiacoes(registro.premiacoes) ?? undefined,
    valorEstimadoProximoConcurso: premio.estimativaProximoPremio,
    valorAcumuladoProximoConcurso: premio.valorAcumuladoProximoConcurso,
    dataProximoConcurso: premio.dataProximoConcurso,
    atualizadoEm: registro.updatedAt?.toISOString(),
  };
}

export async function persistDraws(draws: NormalizedDraw[]): Promise<void> {
  for (const draw of draws) {
    const dados = {
      data: draw.data,
      dezenas: draw.dezenas,
      dezenas2: draw.dezenas2 ?? undefined,
      mesSorte: draw.mesSorte,
      trevos: draw.trevos ?? undefined,
      acumulou: draw.acumulou,
      premiacoes: (draw.premiacoes as any) ?? undefined,
      payload: {
        estimativaProximoPremio: draw.estimativaProximoPremio,
        valorAcumuladoProximoConcurso: draw.valorAcumuladoProximoConcurso,
        dataProximoConcurso: draw.dataProximoConcurso,
      },
    };

    await prisma.lotteryDrawCache.upsert({
      where: { lottery_concurso: { lottery: draw.lottery, concurso: draw.concurso } },
      create: { lottery: draw.lottery, concurso: draw.concurso, ...dados },
      update: dados,
    });
  }
}

/** Busca um concurso específico na Caixa e, se ela recusar, no espelho. */
export async function fetchConcurso(lottery: Lottery, concurso: number): Promise<NormalizedDraw | null> {
  const bruto =
    (await fetchJson(`${CAIXA_BASE}/${lottery}/${concurso}`, 8000)) ??
    (await fetchJson(`${MIRROR_BASE}/${lottery}/${concurso}`, 10_000));
  return bruto ? normalize(lottery, bruto) : null;
}

export interface SyncOutcome {
  lottery: Lottery;
  ok: boolean;
  source: "caixa" | "mirror" | null;
  latestConcurso: number | null;
  newDraws: number;
  error?: string;
}

async function registrarTentativa(inicio: Date, resultado: SyncOutcome): Promise<void> {
  await prisma.lotterySyncLog.create({
    data: {
      lottery: resultado.lottery,
      startedAt: inicio,
      finishedAt: new Date(),
      ok: resultado.ok,
      source: resultado.source,
      latestConcurso: resultado.latestConcurso,
      newDraws: resultado.newDraws,
      error: resultado.error?.slice(0, 500),
    },
  });
}

async function sincronizar(lottery: Lottery, log: FastifyBaseLogger): Promise<SyncOutcome> {
  const conhecidoAntes = await prisma.lotteryDrawCache.findFirst({
    where: { lottery },
    orderBy: { concurso: "desc" },
    select: { concurso: true },
  });

  // Banco vazio: carrega o histórico inteiro do espelho de uma vez.
  if (!conhecidoAntes) {
    const historico = await fetchJson(`${MIRROR_BASE}/${lottery}`, 60_000);
    if (Array.isArray(historico)) {
      const draws = historico
        .map((raw) => normalize(lottery, raw))
        .filter((draw): draw is NormalizedDraw => draw !== null);
      await persistDraws(draws);
      log.info(`[loterias] carga inicial de ${lottery}: ${draws.length} concursos`);
      const maior = draws.reduce((max, draw) => Math.max(max, draw.concurso), 0);
      return {
        lottery,
        ok: draws.length > 0,
        source: "mirror",
        latestConcurso: maior || null,
        newDraws: draws.length,
      };
    }
  }

  let source: SyncOutcome["source"] = null;
  let ultimo = await fetchJson(`${CAIXA_BASE}/${lottery}`, 8000);
  if (ultimo) {
    source = "caixa";
  } else {
    ultimo = await fetchJson(`${MIRROR_BASE}/${lottery}/latest`, 10_000);
    if (ultimo) source = "mirror";
  }

  let draw = ultimo ? normalize(lottery, ultimo) : null;

  // O endpoint "último" da Caixa costuma demorar horas para virar depois do
  // sorteio, enquanto o endpoint do concurso seguinte já responde.
  const maiorConhecido = Math.max(draw?.concurso ?? 0, conhecidoAntes?.concurso ?? 0);
  if (maiorConhecido > 0) {
    const seguinte = await fetchConcurso(lottery, maiorConhecido + 1);
    if (seguinte && seguinte.concurso === maiorConhecido + 1) {
      draw = seguinte;
      source ??= "caixa";
    }
  }

  if (!draw) {
    return {
      lottery,
      ok: false,
      source: null,
      latestConcurso: conhecidoAntes?.concurso ?? null,
      newDraws: 0,
      error: ultimo ? "Resposta da fonte em formato inesperado" : "Caixa e espelho não responderam",
    };
  }

  const conhecido = conhecidoAntes?.concurso ?? 0;
  const pendentes: NormalizedDraw[] = [draw];

  const inicioLacuna = Math.max(conhecido + 1, draw.concurso - MAX_GAP_FETCHES);
  for (let concurso = inicioLacuna; concurso < draw.concurso; concurso++) {
    const normalizado = await fetchConcurso(lottery, concurso);
    if (normalizado) pendentes.push(normalizado);
  }

  await persistDraws(pendentes);
  await preencherLacunas(lottery, log);
  await repararMesesDaSorte(lottery, log);

  return {
    lottery,
    ok: true,
    source,
    latestConcurso: draw.concurso,
    newDraws: pendentes.filter((item) => item.concurso > conhecido).length,
  };
}

/**
 * Concursos que faltam no meio do histórico.
 *
 * A busca acima só olha para frente: um concurso que falhou naquela hora, ou
 * que ficou fora da janela de MAX_GAP_FETCHES depois de uma parada longa,
 * nunca mais era buscado. Aqui os buracos entre o menor e o maior concurso
 * gravados são rebuscados aos poucos, do mais recente para o mais antigo.
 */
async function preencherLacunas(lottery: Lottery, log: FastifyBaseLogger): Promise<void> {
  const faltando = await prisma.$queryRaw<{ concurso: number }[]>`
    WITH limites AS (
      SELECT MIN(concurso) AS menor, MAX(concurso) AS maior
      FROM "LotteryDrawCache"
      WHERE lottery = ${lottery}
    )
    SELECT s.concurso::int AS concurso
    FROM limites, generate_series(limites.menor, limites.maior) AS s(concurso)
    WHERE NOT EXISTS (
      SELECT 1 FROM "LotteryDrawCache" c
      WHERE c.lottery = ${lottery} AND c.concurso = s.concurso
    )
    ORDER BY s.concurso DESC
    LIMIT ${MAX_LACUNAS_POR_CICLO * 5}
  `;

  // Um concurso que as fontes não têm não pode travar todo ciclo com 20
  // timeouts: depois de falhar, ele espera LACUNA_ESPERA_MS.
  const agora = Date.now();
  const tentar = faltando
    .map((linha) => Number(linha.concurso))
    .filter((concurso) => agora - (lacunasFalhas.get(`${lottery}:${concurso}`) ?? 0) > LACUNA_ESPERA_MS)
    .slice(0, MAX_LACUNAS_POR_CICLO);
  if (tentar.length === 0) return;

  const recuperados: NormalizedDraw[] = [];
  for (const concurso of tentar) {
    const draw = await fetchConcurso(lottery, concurso);
    if (draw && draw.concurso === concurso) {
      recuperados.push(draw);
      lacunasFalhas.delete(`${lottery}:${concurso}`);
    } else {
      lacunasFalhas.set(`${lottery}:${concurso}`, agora);
    }
  }
  if (recuperados.length > 0) await persistDraws(recuperados);
  log.info(
    `[loterias] ${lottery}: ${recuperados.length}/${tentar.length} concursos faltantes recuperados`,
  );
}

/** Maior concurso gravado da modalidade, ou 0 se não houver nenhum. */
export async function maiorConcursoConhecido(lottery: Lottery): Promise<number> {
  const registro = await prisma.lotteryDrawCache.findFirst({
    where: { lottery },
    orderBy: { concurso: "desc" },
    select: { concurso: true },
  });
  return registro?.concurso ?? 0;
}

/**
 * Concursos do Dia de Sorte gravados sem o Mês da Sorte (vindos da Caixa antes
 * de o campo `nomeTimeCoracaoMesSorte` ser lido) são buscados de novo.
 */
async function repararMesesDaSorte(lottery: Lottery, log: FastifyBaseLogger): Promise<void> {
  if (lottery !== "diadesorte") return;
  const faltando = await prisma.lotteryDrawCache.findMany({
    where: { lottery, mesSorte: null },
    orderBy: { concurso: "desc" },
    select: { concurso: true },
    take: 20,
  });
  const reparados: NormalizedDraw[] = [];
  for (const { concurso } of faltando) {
    const draw = await fetchConcurso(lottery, concurso);
    if (draw?.mesSorte) reparados.push(draw);
  }
  if (reparados.length > 0) {
    await persistDraws(reparados);
    log.info(`[loterias] Mês da Sorte recuperado em ${reparados.length} concursos`);
  }
}

/**
 * Sincroniza a modalidade com a fonte externa e registra a tentativa.
 *
 * Visitas chamam sem `force` e respeitam o intervalo mínimo; o agendador
 * chama com `force`. Duas chamadas simultâneas compartilham a mesma ida à
 * fonte. Devolve `null` quando a chamada foi dispensada pelo intervalo.
 */
export async function refreshLottery(
  lottery: Lottery,
  log: FastifyBaseLogger,
  options: { force?: boolean } = {},
): Promise<SyncOutcome | null> {
  const atual = emAndamento.get(lottery);
  if (atual) return atual;

  const anterior = ultimaAtualizacao.get(lottery) ?? 0;
  if (!options.force && Date.now() - anterior < REFRESH_INTERVAL_MS) return null;

  const inicio = new Date();
  const tarefa = sincronizar(lottery, log)
    .catch(
      (error): SyncOutcome => ({
        lottery,
        ok: false,
        source: null,
        latestConcurso: null,
        newDraws: 0,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    .then(async (resultado) => {
      ultimaAtualizacao.set(lottery, Date.now());
      await registrarTentativa(inicio, resultado).catch((error) => log.warn(error));
      if (!resultado.ok) log.warn(`[loterias] ${lottery}: ${resultado.error}`);
      return resultado;
    })
    .finally(() => emAndamento.delete(lottery));

  emAndamento.set(lottery, tarefa);
  return tarefa;
}

export async function limparLogsAntigos(): Promise<void> {
  await prisma.lotterySyncLog.deleteMany({
    where: { startedAt: { lt: new Date(Date.now() - LOG_RETENCAO_MS) } },
  });
}

export interface StatusModalidade {
  lottery: Lottery;
  nome: string;
  ultimoConcurso: number | null;
  dataUltimoConcurso: string | null;
  dataProximoConcurso: string | null;
  ultimaSincronizacaoOk: string | null;
  fonteUltimaSincronizacao: string | null;
  ultimaTentativa: string | null;
  ultimoErro: string | null;
  /** Nenhuma fonte respondeu nas últimas 24h. */
  fonteSemResposta: boolean;
  /** A data do próximo sorteio passou e o resultado ainda não chegou. */
  resultadoAtrasado: boolean;
  alerta: string | null;
}

/** Tolerância entre o sorteio e a publicação do resultado. */
const PUBLICACAO_TOLERANCIA_MS = 6 * 60 * 60 * 1000;

export async function statusDasModalidades(agora = Date.now()): Promise<StatusModalidade[]> {
  const lista: StatusModalidade[] = [];
  // Uma modalidade por vez: seis em paralelo somam 24 consultas e esgotam o
  // pool pequeno do Supabase.
  for (const lottery of LOTTERIES) {
    lista.push(await statusDaModalidade(lottery, agora));
  }
  return lista;
}

async function statusDaModalidade(lottery: Lottery, agora: number): Promise<StatusModalidade> {
  const [ok, tentativa, primeira, maisRecente] = await Promise.all([
    prisma.lotterySyncLog.findFirst({
      where: { lottery, ok: true },
      orderBy: { startedAt: "desc" },
    }),
    prisma.lotterySyncLog.findFirst({ where: { lottery }, orderBy: { startedAt: "desc" } }),
    prisma.lotterySyncLog.findFirst({ where: { lottery }, orderBy: { startedAt: "asc" } }),
    prisma.lotteryDrawCache.findFirst({ where: { lottery }, orderBy: { concurso: "desc" } }),
  ]);

  const dataProximo = premioDoPayload(maisRecente?.payload).dataProximoConcurso ?? null;
  const momentoProximo = momentoDoSorteio(dataProximo);

  // A janela conta da última resposta boa ou, sem nenhuma, da primeira
  // tentativa: uma falha isolada logo depois do deploy não é alerta.
  const referencia = ok?.finishedAt ?? primeira?.startedAt ?? null;
  const fonteSemResposta = Boolean(
    referencia && agora - referencia.getTime() > SEM_RESPOSTA_ALERTA_MS,
  );
  const resultadoAtrasado =
    momentoProximo !== null && agora > momentoProximo + PUBLICACAO_TOLERANCIA_MS;

  let alerta: string | null = null;
  if (fonteSemResposta) {
    alerta = ok
      ? `Nenhuma fonte responde desde ${ok.finishedAt.toISOString()}.`
      : "Nenhuma fonte respondeu desde que a API subiu.";
  } else if (resultadoAtrasado) {
    alerta = `O sorteio de ${dataProximo} já aconteceu e o resultado ainda não chegou.`;
  }

  return {
    lottery,
    nome: NOMES[lottery],
    ultimoConcurso: maisRecente?.concurso ?? null,
    dataUltimoConcurso: maisRecente?.data ?? null,
    dataProximoConcurso: dataProximo,
    ultimaSincronizacaoOk: ok?.finishedAt.toISOString() ?? null,
    fonteUltimaSincronizacao: ok?.source ?? null,
    ultimaTentativa: tentativa?.finishedAt.toISOString() ?? null,
    ultimoErro: tentativa && !tentativa.ok ? tentativa.error : null,
    fonteSemResposta,
    resultadoAtrasado,
    alerta,
  };
}
