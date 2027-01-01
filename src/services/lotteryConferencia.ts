import { LotteryDraw, LotteryType, UserSavedGame } from '@/types/lottery';
import { LOTTERY_CONFIGS } from '@/constants/lotteryConstants';
import { getDrawByConcurso } from '@/services/lotteryApiService';
import { checkTicketAgainstDraw, FaixaAtingida } from '@/services/lotteryGameManager';

/**
 * Conferência da Carteira pelo concurso de cada bilhete.
 *
 * Antes cada bilhete era comparado com "o último sorteio carregado": um jogo
 * de sábado aberto na quarta era conferido contra o concurso errado, e jogos
 * de outra modalidade nem eram conferidos. Agora cada bilhete carrega o
 * concurso para o qual foi feito e só é conferido contra ele.
 */

/**
 * Calendário da Caixa (Brasília = UTC−3):
 * - de segunda a sábado o sorteio é às 21h e as apostas fecham às 20h;
 * - desde 19/07/2026 o sorteio de fim de semana é no domingo às 11h, com
 *   apostas até as 22h de sábado.
 * Quando um feriado ou eleição antecipa o domingo para sábado, a data do
 * concurso já vem como sábado e cai na regra dos dias de semana.
 */
function dataDoConcurso(data: string | undefined): { ano: number; mes: number; dia: number; domingo: boolean } | null {
  const partes = String(data ?? '').split('/');
  if (partes.length !== 3) return null;
  const [dia, mes, ano] = partes.map(Number);
  if (!dia || !mes || !ano) return null;
  const domingo = new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay() === 0;
  return { ano, mes, dia, domingo };
}

/** Hora em que a Caixa sorteia o concurso (usada para saber se o resultado já deveria ter saído). */
export function momentoDoSorteio(data: string | undefined): number | null {
  const d = dataDoConcurso(data);
  if (!d) return null;
  return d.domingo
    ? Date.UTC(d.ano, d.mes - 1, d.dia, 14, 0, 0)
    : Date.UTC(d.ano, d.mes - 1, d.dia + 1, 0, 0, 0);
}

/** Último instante em que uma aposta ainda vale para o concurso. */
export function fechamentoDasApostas(data: string | undefined): number | null {
  const d = dataDoConcurso(data);
  if (!d) return null;
  return d.domingo
    ? Date.UTC(d.ano, d.mes - 1, d.dia, 1, 0, 0)
    : Date.UTC(d.ano, d.mes - 1, d.dia, 23, 0, 0);
}

/**
 * Próximo concurso ainda aberto para apostas.
 *
 * Se as apostas do próximo concurso já fecharam (mesmo que o resultado ainda
 * não tenha saído), apostar agora vale para o seguinte.
 */
export function proximoConcursoAberto(draws: LotteryDraw[], agora = Date.now()): number | null {
  const ultimo = draws[0];
  if (!ultimo) return null;

  const fechamento = fechamentoDasApostas(ultimo.dataProximoConcurso);
  return fechamento !== null && fechamento <= agora ? ultimo.concurso + 2 : ultimo.concurso + 1;
}

/**
 * Concurso de um bilhete antigo, gravado antes de existir o campo: o
 * primeiro sorteio realizado depois do momento em que ele foi criado.
 */
export function inferirConcursoAlvo(criadoEm: string, draws: LotteryDraw[]): number | null {
  const criado = new Date(criadoEm).getTime();
  if (!Number.isFinite(criado) || draws.length === 0) return null;

  let alvo: number | null = null;
  for (const draw of draws) {
    const momento = momentoDoSorteio(draw.data);
    if (momento === null) continue;
    if (momento <= criado) break;
    alvo = draw.concurso;
  }

  return alvo ?? proximoConcursoAberto(draws, criado);
}

/**
 * Sobe quando a regra de premiação muda, para a Carteira reconferir bilhetes
 * já conferidos. 2: Mês da Sorte do Dia de Sorte como faixa própria.
 * 3: apostas múltiplas premiadas por aposta simples, Dupla Sena nos dois
 * sorteios e faixas oficiais da +Milionária.
 * 4 (só Dupla Sena): guarda as dezenas acertadas no 2º sorteio.
 */
const VERSAO_DA_REGRA = 3;
const VERSAO_DA_REGRA_POR_MODALIDADE: Partial<Record<LotteryType, number>> = { duplasena: 4 };

function versaoDaRegra(lottery: LotteryType): number {
  return VERSAO_DA_REGRA_POR_MODALIDADE[lottery] ?? VERSAO_DA_REGRA;
}

/**
 * Prêmio bruto do bilhete: soma, faixa a faixa, das apostas simples premiadas
 * vezes o valor que a Caixa publicou. Fica indefinido enquanto alguma faixa
 * atingida não tiver valor publicado (rateio ainda não saiu).
 */
export function valorDoResultado(
  lottery: LotteryType,
  draw: LotteryDraw,
  faixas: FaixaAtingida[] | undefined,
): number | undefined {
  const config = LOTTERY_CONFIGS[lottery];
  if (!faixas?.length || !draw.premiacoes?.length) return undefined;

  const ehFaixaDoMes = (descricao: string) => /m[eê]s/i.test(descricao);
  // A Caixa numera as faixas em sequência (Dupla Sena: 1–4 no 1º sorteio e
  // 5–8 no 2º, conferido no concurso 3048). Se algum dia vierem numeradas
  // repetidas (1–4 duas vezes), ordenar por número intercalaria os sorteios:
  // nesse caso vale a ordem original da lista.
  const numeros = draw.premiacoes.map((faixa) => faixa.faixa);
  const numeracaoUnica = new Set(numeros).size === numeros.length;
  const ordenadas = numeracaoUnica
    ? [...draw.premiacoes].sort((a, b) => a.faixa - b.faixa)
    : [...draw.premiacoes];
  const dezenas = ordenadas.filter((faixa) => !ehFaixaDoMes(faixa.descricao));
  const faixaDoMes = ordenadas.find((faixa) => ehFaixaDoMes(faixa.descricao));
  // Na Dupla Sena a Caixa publica as faixas do 1º sorteio e depois as do 2º.
  const porSorteio = config.prizeTiers.length;
  if (dezenas.length !== porSorteio * (config.hasSecondDraw ? 2 : 1)) return undefined;

  let total = 0;
  for (const faixa of faixas) {
    const publicada = faixa.mesSorte
      ? faixaDoMes
      : faixa.tier !== undefined
        ? dezenas[faixa.tier + (faixa.sorteio === 2 ? porSorteio : 0)]
        : undefined;
    if (!publicada?.valorPremio || publicada.valorPremio <= 0) return undefined;
    total += publicada.valorPremio * faixa.quantidade;
  }
  return Math.round(total * 100) / 100;
}

export type SituacaoBilhete =
  | { tipo: 'sem-concurso' }
  | { tipo: 'aguardando'; concurso: number }
  | { tipo: 'conferido'; concurso: number };

export function situacaoDoBilhete(game: UserSavedGame): SituacaoBilhete {
  if (!game.concursoAlvo) return { tipo: 'sem-concurso' };
  if (game.checkResult && game.checkResult.drawNumber === game.concursoAlvo) {
    return { tipo: 'conferido', concurso: game.concursoAlvo };
  }
  return { tipo: 'aguardando', concurso: game.concursoAlvo };
}

export interface ResultadoConferencia {
  carteira: UserSavedGame[];
  /** Bilhetes que ganharam conferência nesta rodada. */
  recemConferidos: UserSavedGame[];
  alterou: boolean;
}

/**
 * Completa o concurso-alvo que faltar e confere os bilhetes cujo sorteio já
 * aconteceu. `historicos` traz os concursos conhecidos de cada modalidade,
 * do mais novo para o mais antigo.
 */
export async function conferirCarteira(
  games: UserSavedGame[],
  historicos: Partial<Record<LotteryType, LotteryDraw[]>>,
): Promise<ResultadoConferencia> {
  const recemConferidos: UserSavedGame[] = [];
  const buscados = new Map<string, LotteryDraw | null>();
  let alterou = false;

  const carteira: UserSavedGame[] = [];

  for (const original of games) {
    let game = original;
    const draws = historicos[game.lottery] ?? [];

    if (!game.concursoAlvo) {
      const inferido = inferirConcursoAlvo(game.createdAt, draws);
      if (inferido) {
        game = { ...game, concursoAlvo: inferido, updatedAt: new Date().toISOString() };
        alterou = true;
      }
    }

    const alvo = game.concursoAlvo;
    const ultimoConhecido = draws[0]?.concurso ?? 0;
    const anterior = game.checkResult;
    const jaConferido =
      anterior?.drawNumber === alvo &&
      (anterior.regra ?? 1) >= versaoDaRegra(game.lottery) &&
      !anterior.manual;

    if (!alvo || jaConferido || alvo > ultimoConhecido) {
      carteira.push(game);
      continue;
    }

    const chave = `${game.lottery}:${alvo}`;
    let draw = draws.find((item) => item.concurso === alvo) ?? buscados.get(chave);
    if (draw === undefined) {
      draw = await getDrawByConcurso(game.lottery, alvo);
      buscados.set(chave, draw);
    }

    if (!draw) {
      carteira.push(game);
      continue;
    }

    game = aplicarConferencia(game, draw, false);

    alterou = true;
    // Reconferir pela regra nova só avisa de novo quando o resultado mudou.
    const mudou =
      anterior?.drawNumber !== alvo ||
      anterior.isWinner !== game.checkResult?.isWinner ||
      anterior.prizeLabel !== game.checkResult?.prizeLabel;
    if (mudou) recemConferidos.push(game);
    carteira.push(game);
  }

  return { carteira, recemConferidos, alterou };
}

/**
 * Modalidades da carteira com bilhete esperando conferência, sem concurso ou
 * conferido por uma regra antiga.
 */
export function modalidadesPendentes(games: UserSavedGame[]): LotteryType[] {
  const pendentes = new Set<LotteryType>();
  for (const game of games) {
    const desatualizado = (game.checkResult?.regra ?? 1) < versaoDaRegra(game.lottery);
    if (situacaoDoBilhete(game).tipo !== 'conferido' || desatualizado || game.checkResult?.manual) {
      pendentes.add(game.lottery);
    }
  }
  return Array.from(pendentes);
}

function aplicarConferencia(game: UserSavedGame, draw: LotteryDraw, manual: boolean): UserSavedGame {
  const resultado = checkTicketAgainstDraw(game.numbers, draw, game.extra);
  return {
    ...game,
    updatedAt: new Date().toISOString(),
    checkResult: {
      drawNumber: draw.concurso,
      hits: resultado.hits,
      hitNumbers: resultado.hitNumbers,
      isWinner: resultado.isWinner,
      prizeLabel: resultado.prizeLabel,
      secondDrawHits: resultado.secondDrawHits,
      secondDrawHitNumbers: resultado.secondDrawHitNumbers,
      extraHit: resultado.extraHit,
      faixas: resultado.faixas,
      valorPremio: valorDoResultado(game.lottery, draw, resultado.faixas),
      drawDate: draw.data,
      conferidoEm: new Date().toISOString(),
      regra: versaoDaRegra(game.lottery),
      ...(manual ? { manual: true } : {}),
    },
  };
}

export interface ResultadoDigitado {
  concurso: string;
  dezenas: string;
  segundoSorteio?: string;
  mesSorte?: string;
  trevos?: string;
}

export type ValidacaoResultado =
  | { ok: true; draw: LotteryDraw }
  | { ok: false; mensagem: string };

/**
 * Lê dezenas separadas por espaço, vírgula, ponto e vírgula ou hífen colado
 * (`05-12`). Um hífen com espaço antes, como em `05 -12`, é sinal negativo
 * e a entrada inteira é recusada.
 */
function lerNumeros(texto: string): { ok: true; numeros: number[] } | { ok: false } {
  const limpo = texto.trim();
  if (!limpo) return { ok: true, numeros: [] };
  if (/[^\d\s,;-]/.test(limpo)) return { ok: false };

  const partes = limpo.split(/[\s,;]+/).filter(Boolean);
  const numeros: number[] = [];
  for (const parte of partes) {
    if (!/^\d+(?:-\d+)*$/.test(parte)) return { ok: false };
    for (const pedaco of parte.split('-')) numeros.push(Number(pedaco));
  }
  if (numeros.length === 0) return { ok: false };
  return { ok: true, numeros };
}

function validarDezenas(
  texto: string,
  quantidade: number,
  minimo: number,
  maximo: number,
  nome: string,
  rotulo: string,
): { ok: true; dezenas: number[] } | { ok: false; mensagem: string } {
  const lidas = lerNumeros(texto);
  if (!lidas.ok) {
    return {
      ok: false,
      mensagem: `Há um número inválido em ${rotulo}. Separe as dezenas com espaço, vírgula, ponto e vírgula ou hífen, como 05-12-33.`,
    };
  }
  if (lidas.numeros.length === 0) {
    return {
      ok: false,
      mensagem: `Digite ${rotulo} da ${nome}: ${quantidade} números de ${minimo} a ${maximo}.`,
    };
  }
  if (lidas.numeros.length !== quantidade) {
    return {
      ok: false,
      mensagem: `A ${nome} precisa de ${quantidade} ${rotulo}. Você digitou ${lidas.numeros.length}.`,
    };
  }

  const vistas = new Set<number>();
  for (const numero of lidas.numeros) {
    if (!Number.isInteger(numero) || numero < minimo || numero > maximo) {
      return {
        ok: false,
        mensagem: `O número ${numero} não vale na ${nome}: use ${rotulo} de ${minimo} a ${maximo}.`,
      };
    }
    if (vistas.has(numero)) {
      return {
        ok: false,
        mensagem: `Há números repetidos em ${rotulo}. Cada um sai uma vez só.`,
      };
    }
    vistas.add(numero);
  }

  return { ok: true, dezenas: [...lidas.numeros].sort((a, b) => a - b) };
}

function normalizarMes(mes: string): string {
  return mes.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

/**
 * Monta o concurso a partir do que o dono digitou. Recusa resultado
 * incompleto ou fora da faixa da modalidade, com mensagem em português.
 */
export function montarResultadoDigitado(
  lottery: LotteryType,
  entrada: ResultadoDigitado,
): ValidacaoResultado {
  const config = LOTTERY_CONFIGS[lottery];
  const concurso = Number(entrada.concurso);
  if (!Number.isInteger(concurso) || concurso <= 0) {
    return { ok: false, mensagem: 'Informe o número do concurso.' };
  }

  const principais = validarDezenas(
    entrada.dezenas,
    config.minSelection,
    1,
    config.totalNumbers,
    config.name,
    'dezenas',
  );
  if ('mensagem' in principais) return { ok: false, mensagem: principais.mensagem };

  let dezenasSegundoSorteio: number[] | undefined;
  if (config.hasSecondDraw) {
    const segundo = validarDezenas(
      entrada.segundoSorteio ?? '',
      config.minSelection,
      1,
      config.totalNumbers,
      config.name,
      'dezenas do 2º sorteio',
    );
    if ('mensagem' in segundo) return { ok: false, mensagem: segundo.mensagem };
    dezenasSegundoSorteio = segundo.dezenas;
  }

  let mesSorte: string | undefined;
  if (config.extraField?.key === 'mesSorte') {
    const pedido = (entrada.mesSorte ?? '').trim();
    const oficial = config.extraField.options.find(
      (mes) => normalizarMes(mes) === normalizarMes(pedido),
    );
    if (!oficial) {
      return { ok: false, mensagem: 'Informe o Mês da Sorte do resultado.' };
    }
    mesSorte = oficial;
  }

  let trevos: number[] | undefined;
  if (config.extraField?.key === 'trevos') {
    const campo = config.extraField;
    const lidos = validarDezenas(
      entrada.trevos ?? '',
      campo.minSelection,
      1,
      campo.options.length,
      config.name,
      'trevos',
    );
    if ('mensagem' in lidos) return { ok: false, mensagem: lidos.mensagem };
    trevos = lidos.dezenas;
  }

  return {
    ok: true,
    draw: {
      loteria: lottery,
      concurso,
      // A data da digitação não é a data do sorteio. O cartão lê bem sem ela.
      data: '',
      dezenas: principais.dezenas,
      dezenasSegundoSorteio,
      mesSorte,
      trevos,
      acumulou: false,
    },
  };
}

/**
 * Confere todos os bilhetes da modalidade ligados ao concurso digitado.
 * Não depende da busca automática do resultado oficial.
 */
export function conferirCarteiraComResultado(
  games: UserSavedGame[],
  draw: LotteryDraw,
): ResultadoConferencia & { conferidos: number; mantidosOficiais: number } {
  const recemConferidos: UserSavedGame[] = [];
  let conferidos = 0;
  let mantidosOficiais = 0;
  let alterou = false;

  const carteira = games.map((game) => {
    if (game.lottery !== draw.loteria || game.concursoAlvo !== draw.concurso) return game;

    const anterior = game.checkResult;
    // O resultado oficial da Caixa já traz a faixa e o valor do prêmio.
    // Digitar de novo não pode apagar essa conferência.
    if (anterior?.drawNumber === draw.concurso && !anterior.manual) {
      mantidosOficiais += 1;
      return game;
    }

    const conferido = aplicarConferencia(game, draw, true);
    conferidos += 1;
    alterou = true;

    const mudou =
      anterior?.drawNumber !== draw.concurso ||
      anterior.isWinner !== conferido.checkResult?.isWinner ||
      anterior.prizeLabel !== conferido.checkResult?.prizeLabel ||
      anterior.hits !== conferido.checkResult?.hits;
    if (mudou) recemConferidos.push(conferido);
    return conferido;
  });

  return { carteira, recemConferidos, alterou, conferidos, mantidosOficiais };
}

/** Concurso mais comum entre os bilhetes ainda sem conferência da modalidade. */
export function concursoPadraoDaCarteira(games: UserSavedGame[], lottery: LotteryType): string {
  const daLoteria = games.filter((game) => game.lottery === lottery && game.concursoAlvo);
  const aguardando = daLoteria.filter((game) => situacaoDoBilhete(game).tipo !== 'conferido');
  const fonte = aguardando.length > 0 ? aguardando : daLoteria;
  if (fonte.length === 0) return '';

  const contagem = new Map<number, number>();
  for (const game of fonte) {
    const concurso = game.concursoAlvo!;
    contagem.set(concurso, (contagem.get(concurso) ?? 0) + 1);
  }

  let escolhido = fonte[0].concursoAlvo!;
  let maior = 0;
  for (const [concurso, quantidade] of contagem) {
    if (quantidade > maior || (quantidade === maior && concurso > escolhido)) {
      escolhido = concurso;
      maior = quantidade;
    }
  }
  return String(escolhido);
}
