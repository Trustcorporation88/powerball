import { LotteryDraw, LotteryType } from '@/types/lottery';
import { loadEmbeddedHistory } from '@/data/lotteryHistory';
import { API_URL } from '@/services/apiClient';

/**
 * Camada de dados das loterias da Caixa.
 *
 * CADEIA DE FONTES (a primeira que responder vence, e as demais viram fallback):
 *
 * 1. Proxy próprio (`VITE_API_URL`) — servidor Fastify no Railway com cache em
 *    Postgres. É a fonte preferida porque não depende do IP do visitante nem
 *    sofre com CORS.
 * 2. API oficial da Caixa — funciona direto do navegador do usuário, mas é
 *    instável a partir de datacenters (responde 403) e não expõe CORS formal.
 * 3. Espelho público comunitário — cobre todas as modalidades no mesmo formato.
 * 4. Base histórica embarcada — ~5.000 concursos reais dentro do bundle.
 *
 * O histórico embarcado é sempre carregado primeiro para que a tela pinte
 * estatísticas confiáveis de imediato; as fontes ao vivo apenas completam os
 * concursos mais recentes.
 */

const STORAGE_KEY_PREFIX = 'caixa_lottery_draws_v2_';

/** Quantos concursos recentes guardamos no localStorage (o resto vem do bundle). */
const LIVE_CACHE_SIZE = 250;

/** Teto de concursos faltantes buscados por carregamento (o resto fica para o próximo). */
const MAX_GAP_FETCHES = 120;

/** Quantos concursos faltantes são buscados ao mesmo tempo. */
const GAP_FETCH_CONCURRENCY = 5;

const CAIXA_BASE = 'https://servicebus2.caixa.gov.br/portaldeloterias/api';
const MIRROR_BASE = 'https://loteriascaixa-api.herokuapp.com/api';

export type LotterySource = 'proxy' | 'caixa' | 'mirror' | 'cache' | 'embedded';

export interface LotteryHistory {
  lottery: LotteryType;
  draws: LotteryDraw[];
  source: LotterySource;
  lastUpdated: string;
}

/* ------------------------------------------------------------------ *
 * Normalização
 * ------------------------------------------------------------------ */

function toNumbers(list: unknown): number[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
}

const CARACTERE_NULO = String.fromCharCode(0);

/**
 * A Caixa às vezes preenche campos vazios com U+0000 (ex.: o Mês da Sorte na
 * Dupla Sena). O servidor já limpa isso; aqui limpamos o que vem direto da
 * Caixa ou do espelho, sem regex de caractere de controle.
 */
function semCaracteresNulos<T>(valor: T): T {
  if (typeof valor === 'string') return valor.split(CARACTERE_NULO).join('') as T;
  if (Array.isArray(valor)) return valor.map((item) => semCaracteresNulos(item)) as T;
  if (valor && typeof valor === 'object') {
    const limpo: Record<string, unknown> = {};
    for (const [chave, item] of Object.entries(valor as Record<string, unknown>)) {
      limpo[chave] = semCaracteresNulos(item);
    }
    return limpo as T;
  }
  return valor;
}

/** Converte o payload da Caixa/espelho (que compartilham o mesmo formato) em `LotteryDraw`. */
export function normalizeDraw(lottery: LotteryType, original: Record<string, any>): LotteryDraw | null {
  const raw = semCaracteresNulos(original);
  const concurso = Number(raw.numero ?? raw.concurso);
  const brutas = raw.listaDezenas ?? raw.dezenas;

  // A Dupla Sena devolve os dois sorteios concatenados num array único
  // (6 dezenas do 1º, 6 do 2º). Separar antes de ordenar é obrigatório.
  let dezenas: number[];
  let segundoSorteioConcatenado: number[] = [];

  if (lottery === 'duplasena' && Array.isArray(brutas) && brutas.length >= 12) {
    const numeros = brutas.map((value: unknown) => Number(value));
    const metade = Math.floor(numeros.length / 2);
    dezenas = numeros.slice(0, metade).sort((a, b) => a - b);
    segundoSorteioConcatenado = numeros.slice(metade).sort((a, b) => a - b);
  } else {
    dezenas = toNumbers(brutas);
  }

  if (!Number.isFinite(concurso) || dezenas.length === 0) return null;

  const draw: LotteryDraw = {
    loteria: lottery,
    concurso,
    data: raw.dataApuracao ?? raw.data ?? '',
    local: raw.localSorteio ?? raw.local ?? raw.nomeMunicipioUFSorteio,
    dezenas,
    dezenasOrdemSorteio: toNumbers(raw.dezenasOrdemSorteio ?? raw.listaDezenasSorteadas),
    acumulou: Boolean(raw.acumulou ?? raw.acumulado),
    valorAcumuladoProximoConcurso: Number(raw.valorAcumuladoProximoConcurso ?? 0),
    dataProximoConcurso: raw.dataProximoConcurso,
    estimativaProximoPremio: Number(
      raw.valorEstimadoProximoConcurso ?? raw.estimativaProximoPremio ?? 0,
    ),
    arrecadacaoTotal: Number(raw.valorArrecadado ?? 0),
    premiacoes: Array.isArray(raw.premiacoes ?? raw.listaRateioPremio)
      ? (raw.premiacoes ?? raw.listaRateioPremio).map((item: any) => ({
          descricao: item.descricao ?? item.descricaoFaixa ?? `${item.faixa} acertos`,
          faixa: Number(item.faixa ?? 0),
          ganhadores: Number(item.ganhadores ?? item.numeroDeGanhadores ?? 0),
          valorPremio: Number(item.valorPremio ?? 0),
        }))
      : undefined,
  };

  const segundoSorteio =
    segundoSorteioConcatenado.length > 0
      ? segundoSorteioConcatenado
      : toNumbers(raw.dezenasSegundoSorteio ?? raw.listaDezenasSegundoSorteio);
  if (segundoSorteio.length > 0) draw.dezenasSegundoSorteio = segundoSorteio;

  const mesSorte = String(raw.mesSorte ?? raw.nomeTimeCoracaoMesSorte ?? '').trim();
  if (mesSorte) draw.mesSorte = mesSorte;

  const trevos = toNumbers(raw.trevos ?? raw.trevosSorteados);
  if (trevos.length > 0) draw.trevos = trevos;

  return draw;
}

/* ------------------------------------------------------------------ *
 * Cache local
 * ------------------------------------------------------------------ */

export function getCachedDraws(lottery: LotteryType): LotteryDraw[] {
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${lottery}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Guarda os concursos recentes. `foraDoBundleAcimaDe` é o último concurso da
 * base embarcada: tudo acima dele também fica, senão os buracos preenchidos
 * além dos 250 mais novos seriam buscados de novo a cada carga.
 */
function saveCachedDraws(lottery: LotteryType, draws: LotteryDraw[], foraDoBundleAcimaDe = Infinity): void {
  try {
    const recent = draws.filter((draw, idx) => idx < LIVE_CACHE_SIZE || draw.concurso > foraDoBundleAcimaDe);
    localStorage.setItem(`${STORAGE_KEY_PREFIX}${lottery}`, JSON.stringify(recent));
  } catch {
    // localStorage indisponível ou sem quota — o app segue com o bundle.
  }
}

/** Apaga o cache de concursos de todas as modalidades (libera espaço para a Carteira). */
export function clearCachedDraws(): void {
  try {
    const chaves: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const chave = localStorage.key(i);
      if (chave?.startsWith(STORAGE_KEY_PREFIX)) chaves.push(chave);
    }
    chaves.forEach((chave) => localStorage.removeItem(chave));
  } catch {
    // localStorage indisponível: nada a liberar.
  }
}

export function saveDrawToCache(lottery: LotteryType, newDraw: LotteryDraw): void {
  const current = getCachedDraws(lottery);
  // Não corta nada do que já estava guardado: só acrescenta o concurso.
  saveCachedDraws(lottery, mergeDraws(current, [newDraw]), -Infinity);
}

/** Une listas de concursos removendo duplicatas e mantendo a ordem decrescente. */
export function mergeDraws(...lists: LotteryDraw[][]): LotteryDraw[] {
  const byConcurso = new Map<number, LotteryDraw>();

  for (const list of lists) {
    for (const draw of list) {
      const existing = byConcurso.get(draw.concurso);
      if (!existing) {
        byConcurso.set(draw.concurso, draw);
        continue;
      }

      const merged = { ...existing };
      if (!existing.premiacoes?.length && draw.premiacoes?.length) {
        merged.premiacoes = draw.premiacoes;
      }
      if (!existing.estimativaProximoPremio && draw.estimativaProximoPremio) {
        merged.estimativaProximoPremio = draw.estimativaProximoPremio;
      }
      if (!existing.local && draw.local) merged.local = draw.local;
      byConcurso.set(draw.concurso, merged);
    }
  }

  return Array.from(byConcurso.values()).sort((a, b) => b.concurso - a.concurso);
}

/* ------------------------------------------------------------------ *
 * Fontes remotas
 * ------------------------------------------------------------------ */

async function fetchJson(url: string, timeoutMs: number): Promise<any | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });

    clearTimeout(timeout);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** Histórico completo via proxy próprio — uma única requisição, já normalizada. */
async function fetchFromProxy(lottery: LotteryType, limit: number): Promise<LotteryDraw[]> {
  if (!API_URL) return [];

  const payload = await fetchJson(`${API_URL}/lottery/${lottery}/history?limit=${limit}`, 6000);
  if (!payload || !Array.isArray(payload.draws)) return [];

  return payload.draws
    .map((raw: Record<string, any>) => normalizeDraw(lottery, raw))
    .filter((draw: LotteryDraw | null): draw is LotteryDraw => draw !== null);
}

async function fetchLatestFromCaixa(lottery: LotteryType): Promise<LotteryDraw | null> {
  const payload = await fetchJson(`${CAIXA_BASE}/${lottery}`, 3500);
  return payload ? normalizeDraw(lottery, payload) : null;
}

async function fetchLatestFromMirror(lottery: LotteryType): Promise<LotteryDraw | null> {
  const payload = await fetchJson(`${MIRROR_BASE}/${lottery}/latest`, 5000);
  return payload ? normalizeDraw(lottery, payload) : null;
}

async function fetchConcurso(lottery: LotteryType, concurso: number): Promise<LotteryDraw | null> {
  if (API_URL) {
    const proxy = await fetchJson(`${API_URL}/lottery/${lottery}/${concurso}`, 5000);
    const draw = proxy ? normalizeDraw(lottery, proxy) : null;
    if (draw) return draw;
  }

  const caixa = await fetchJson(`${CAIXA_BASE}/${lottery}/${concurso}`, 3500);
  if (caixa) {
    const draw = normalizeDraw(lottery, caixa);
    if (draw) return draw;
  }

  const mirror = await fetchJson(`${MIRROR_BASE}/${lottery}/${concurso}`, 5000);
  return mirror ? normalizeDraw(lottery, mirror) : null;
}

/* ------------------------------------------------------------------ *
 * API pública do serviço
 * ------------------------------------------------------------------ */

/**
 * Concursos ausentes entre o menor conhecido e `ultimo`, do mais novo para o
 * mais antigo.
 */
export function concursosFaltantes(draws: LotteryDraw[], ultimo: number): number[] {
  const conhecidos = new Set(draws.map((draw) => draw.concurso));
  const menor = draws.length > 0 ? Math.min(...conhecidos) : ultimo;
  const faltantes: number[] = [];
  for (let concurso = ultimo - 1; concurso > menor; concurso--) {
    if (!conhecidos.has(concurso)) faltantes.push(concurso);
  }
  return faltantes;
}

/**
 * Devolve o histórico da modalidade combinando base embarcada, cache local e
 * fontes ao vivo. Nunca lança: se tudo falhar, o bundle ainda responde.
 */
export async function getLotteryHistory(
  lottery: LotteryType,
  options: { skipNetwork?: boolean } = {},
): Promise<LotteryHistory> {
  const embedded = await loadEmbeddedHistory(lottery);
  const cached = getCachedDraws(lottery);

  let draws = mergeDraws(cached, embedded);
  let source: LotterySource = cached.length > 0 ? 'cache' : 'embedded';

  if (options.skipNetwork) {
    return { lottery, draws, source, lastUpdated: new Date().toISOString() };
  }

  const proxyDraws = await fetchFromProxy(lottery, 1000);
  if (proxyDraws.length > 0) {
    draws = mergeDraws(proxyDraws, draws);
    source = 'proxy';
  }

  // O proxy devolve o que está no banco. Se a sincronização atrasou, o
  // concurso da Carteira fica parado. A Caixa e o espelho, chamados daqui do
  // navegador, trazem o sorteio do dia e entram na frente do cache.
  let latest = await fetchLatestFromCaixa(lottery);
  if (latest) source = 'caixa';

  if (!latest) {
    latest = await fetchLatestFromMirror(lottery);
    if (latest) source = 'mirror';
  }

  if (!latest) {
    return { lottery, draws, source, lastUpdated: new Date().toISOString() };
  }

  const novos: LotteryDraw[] = [latest];

  // Preenche os concursos que faltam: os que saíram enquanto o bundle
  // envelhecia e os buracos no meio do histórico (cache e bundle de épocas
  // diferentes). Os mais recentes primeiro; o que passar do teto fica para a
  // próxima carga, que continua de onde esta parou.
  const faltantes = concursosFaltantes(draws, latest.concurso).slice(0, MAX_GAP_FETCHES);
  for (let i = 0; i < faltantes.length; i += GAP_FETCH_CONCURRENCY) {
    const lote = faltantes.slice(i, i + GAP_FETCH_CONCURRENCY);
    const encontrados = await Promise.all(lote.map((concurso) => fetchConcurso(lottery, concurso)));
    for (const draw of encontrados) if (draw) novos.push(draw);
  }

  draws = mergeDraws(novos, draws);
  saveCachedDraws(lottery, draws, embedded[0]?.concurso ?? 0);

  return { lottery, draws, source, lastUpdated: new Date().toISOString() };
}

/**
 * Uma página do histórico completo guardado na API, do mais novo para o mais
 * antigo. `null` quando a API não está disponível.
 */
export async function getHistoryPage(
  lottery: LotteryType,
  offset: number,
  limit: number,
): Promise<{ total: number; draws: LotteryDraw[] } | null> {
  if (!API_URL) return null;

  const payload = await fetchJson(
    `${API_URL}/lottery/${lottery}/history?limit=${limit}&offset=${offset}`,
    8000,
  );
  if (!payload || !Array.isArray(payload.draws)) return null;

  return {
    total: Number(payload.total ?? 0),
    draws: payload.draws
      .map((raw: Record<string, any>) => normalizeDraw(lottery, raw))
      .filter((draw: LotteryDraw | null): draw is LotteryDraw => draw !== null),
  };
}

/** Compatibilidade: devolve apenas o concurso mais recente conhecido. */
export async function fetchLatestCaixaDraw(lottery: LotteryType): Promise<LotteryDraw> {
  const history = await getLotteryHistory(lottery);

  return (
    history.draws[0] ?? {
      loteria: lottery,
      concurso: 0,
      data: new Date().toLocaleDateString('pt-BR'),
      dezenas: [],
      acumulou: false,
    }
  );
}

/** Busca um concurso específico (usado pelas páginas públicas de resultado). */
export async function getDrawByConcurso(
  lottery: LotteryType,
  concurso: number,
): Promise<LotteryDraw | null> {
  const history = await getLotteryHistory(lottery, { skipNetwork: true });
  const local = history.draws.find((draw) => draw.concurso === concurso);
  if (local?.premiacoes) return local;

  const remote = await fetchConcurso(lottery, concurso);
  if (remote) {
    saveDrawToCache(lottery, remote);
    return remote;
  }

  return local ?? null;
}
