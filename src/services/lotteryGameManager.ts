import {
  GeneratedGame,
  LotteryDraw,
  LotteryExtraSelection,
  LotteryType,
  UserSavedGame,
} from '@/types/lottery';
import { combinations, LOTTERY_CONFIGS } from '@/constants/lotteryConstants';
import { clearCachedDraws } from '@/services/lotteryApiService';

const SAVED_GAMES_KEY = 'caixa_lottery_saved_games';
const DELETED_GAMES_KEY = 'caixa_lottery_deleted_games';

/** Por quanto tempo uma exclusão é lembrada para a sincronização não ressuscitar o bilhete. */
const TOMBSTONE_VALIDADE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_EXCLUSOES = 2000;

/** Registro de bilhete excluído, trocado com a nuvem para a exclusão valer em todos os aparelhos. */
export interface DeletedGame {
  id: string;
  deletedAt: string;
}

function agoraIso(): string {
  return new Date().toISOString();
}

function ehFaltaDeEspaco(error: unknown): boolean {
  if (!(error instanceof DOMException)) return false;
  return (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.code === 22 ||
    error.code === 1014
  );
}

/**
 * Grava no localStorage. Se faltar espaço, descarta o cache de concursos
 * (que a rede repõe) e tenta de novo: a Carteira vale mais que o cache.
 */
function gravar(chave: string, valor: unknown): boolean {
  const json = JSON.stringify(valor);
  try {
    localStorage.setItem(chave, json);
    return true;
  } catch (error) {
    if (!ehFaltaDeEspaco(error)) return false;
    clearCachedDraws();
    try {
      localStorage.setItem(chave, json);
      return true;
    } catch {
      return false;
    }
  }
}

export function getSavedGames(): UserSavedGame[] {
  try {
    const raw = localStorage.getItem(SAVED_GAMES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    // fallback
  }
  return [];
}

/* ------------------------------------------------------------------ *
 * Exclusões (tombstones)
 * ------------------------------------------------------------------ */

function podarExclusoes(lista: DeletedGame[]): DeletedGame[] {
  const limite = Date.now() - TOMBSTONE_VALIDADE_MS;
  const porId = new Map<string, DeletedGame>();
  for (const item of lista) {
    if (!item?.id || !item.deletedAt) continue;
    const momento = new Date(item.deletedAt).getTime();
    if (!Number.isFinite(momento) || momento < limite) continue;
    const existente = porId.get(item.id);
    if (!existente || existente.deletedAt < item.deletedAt) porId.set(item.id, item);
  }
  // O servidor aceita no máximo 2000 exclusões por envio; acima disso o PUT
  // inteiro seria recusado. Ficam as mais recentes.
  return Array.from(porId.values())
    .sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1))
    .slice(0, MAX_EXCLUSOES);
}

/** Exclusões dos últimos 90 dias, usadas pela sincronização com a nuvem. */
export function getDeletedGames(): DeletedGame[] {
  try {
    const raw = localStorage.getItem(DELETED_GAMES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return podarExclusoes(Array.isArray(parsed) ? parsed : []);
  } catch {
    return [];
  }
}

/** Substitui a lista de exclusões. Usado pela sincronização com a nuvem. */
export function replaceDeletedGames(lista: DeletedGame[]): boolean {
  return gravar(DELETED_GAMES_KEY, podarExclusoes(lista));
}

function registrarExclusoes(gameIds: string[]): void {
  const deletedAt = agoraIso();
  replaceDeletedGames([...getDeletedGames(), ...gameIds.map((id) => ({ id, deletedAt }))]);
}

/* ------------------------------------------------------------------ *
 * Gravação da Carteira
 * ------------------------------------------------------------------ */

/**
 * Guarda os bilhetes na Carteira. Devolve `false` se o navegador não deixou
 * gravar (armazenamento cheio ou bloqueado): a tela precisa avisar, senão o
 * usuário acha que os jogos estão salvos.
 */
export function saveGames(games: GeneratedGame[], notes?: string): boolean {
  if (games.length === 0) return true;
  const updated = [...getSavedGames()];
  const momento = agoraIso();

  for (const game of games) {
    const existingIdx = updated.findIndex((g) => g.id === game.id);
    const existing = existingIdx >= 0 ? updated[existingIdx] : undefined;

    // Regravar o mesmo bilhete (ex.: reenviar no WhatsApp) não pode apagar a
    // marcação de apostado, o concurso-alvo nem a conferência já feita.
    const userGame: UserSavedGame = {
      ...existing,
      ...game,
      isBet: game.isBet ?? existing?.isBet,
      concursoAlvo: game.concursoAlvo ?? existing?.concursoAlvo,
      notes: notes || existing?.notes,
      updatedAt: momento,
    };

    if (existingIdx >= 0) updated[existingIdx] = userGame;
    else updated.unshift(userGame);
  }

  return gravar(SAVED_GAMES_KEY, updated);
}

export function saveGame(game: GeneratedGame, notes?: string): boolean {
  return saveGames([game], notes);
}

/** Substitui a carteira inteira. Usado pela sincronização com a nuvem. */
export function replaceSavedGames(games: UserSavedGame[]): boolean {
  return gravar(SAVED_GAMES_KEY, games);
}

/** Aplica uma alteração nos bilhetes indicados, marcando a hora da edição. */
function alterarBilhetes(
  gameIds: Iterable<string>,
  alterar: (game: UserSavedGame) => UserSavedGame,
): UserSavedGame[] {
  const alvos = new Set(gameIds);
  const momento = agoraIso();
  const current = getSavedGames().map((game) =>
    alvos.has(game.id) ? { ...alterar(game), updatedAt: momento } : game,
  );
  replaceSavedGames(current);
  return current;
}

/** Remove os bilhetes indicados e devolve a carteira que ficou. */
export function removeSavedGames(gameIds: string[]): UserSavedGame[] {
  const alvos = new Set(gameIds);
  registrarExclusoes(gameIds);
  const remaining = getSavedGames().filter((game) => !alvos.has(game.id));
  replaceSavedGames(remaining);
  return remaining;
}

export function removeSavedGame(gameId: string) {
  removeSavedGames([gameId]);
}

/** Troca o concurso de um bilhete e descarta a conferência feita para o anterior. */
export function setConcursoAlvo(gameId: string, concurso: number): UserSavedGame[] {
  return setConcursoAlvoEmLote([gameId], concurso);
}

export function setConcursoAlvoEmLote(gameIds: string[], concurso: number): UserSavedGame[] {
  return alterarBilhetes(gameIds, (game) => ({ ...game, concursoAlvo: concurso, checkResult: undefined }));
}

export function toggleBetStatus(gameId: string): boolean {
  let marcado = false;
  alterarBilhetes([gameId], (game) => {
    marcado = !game.isBet;
    return { ...game, isBet: marcado };
  });
  return marcado;
}

export const MES_DA_SORTE_LABEL = 'Mês da Sorte';

/** Uma faixa atingida e quantas apostas simples do bilhete caíram nela. */
export interface FaixaAtingida {
  /** Posição da faixa em `prizeTiers`; ausente para o Mês da Sorte. */
  tier?: number;
  label: string;
  quantidade: number;
  /** Dupla Sena: 1º ou 2º sorteio. */
  sorteio?: 1 | 2;
  mesSorte?: boolean;
}

export interface TicketCheckResult {
  hits: number;
  /** Dezenas acertadas no (1º) sorteio. */
  hitNumbers: number[];
  isWinner: boolean;
  prizeLabel?: string;
  /** Acertos no 2º sorteio da Dupla Sena. */
  secondDrawHits?: number;
  /** Dezenas acertadas no 2º sorteio da Dupla Sena. */
  secondDrawHitNumbers?: number[];
  /** Acertou o Mês da Sorte / algum trevo. */
  extraHit?: boolean;
  faixas: FaixaAtingida[];
}

function normalizarMes(mes: string): string {
  return mes.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

/**
 * Conferidor guiado pelas regras oficiais de cada modalidade.
 *
 * Um bilhete com mais dezenas que o mínimo equivale a todas as apostas
 * simples que ele contém, e cada uma é premiada (Lotofácil de 16 dezenas
 * com 15 acertos = 1 prêmio de 15 + 15 prêmios de 14). Por isso a conta é
 * feita por aposta simples: C(acertos, j) × C(erros, mínimo − j) apostas
 * fazem exatamente j pontos.
 *
 * - Dupla Sena: o bilhete concorre nos dois sorteios e pode ganhar nos dois.
 * - +Milionária: cada aposta simples leva 2 dos trevos marcados; a faixa
 *   depende de quantos desses 2 saíram.
 * - Dia de Sorte: o Mês da Sorte é a 5ª faixa, independente das dezenas e
 *   cumulativa com elas (Portaria SPA/MF nº 2.755/2026).
 */
export function checkTicketAgainstDraw(
  gameNumbers: number[],
  draw: LotteryDraw,
  extra?: LotteryExtraSelection,
): TicketCheckResult {
  const config = LOTTERY_CONFIGS[draw.loteria];
  const porAposta = config.minSelection;
  const marcadas = gameNumbers.length;

  const hitNumbers = gameNumbers.filter((n) => draw.dezenas.includes(n));
  let hits = hitNumbers.length;
  let secondDrawHits: number | undefined;
  let secondDrawHitNumbers: number[] | undefined;
  const segundo = config.hasSecondDraw && draw.dezenasSegundoSorteio?.length ? draw.dezenasSegundoSorteio : null;
  if (segundo) {
    secondDrawHitNumbers = gameNumbers.filter((n) => segundo.includes(n));
    secondDrawHits = secondDrawHitNumbers.length;
    hits = Math.max(hits, secondDrawHits);
  }

  // Combinações de trevos por aposta simples, agrupadas por trevos acertados.
  const trevosMarcados = extra?.trevos?.length ?? 0;
  const trevosAcertados = extra?.trevos?.filter((t) => draw.trevos?.includes(t)).length ?? 0;
  const combinacoesDeTrevos: Array<{ acertos: number; quantidade: number }> =
    config.extraField?.key === 'trevos' && trevosMarcados >= 2
      ? [2, 1, 0].map((acertos) => ({
          acertos,
          quantidade:
            combinations(trevosAcertados, acertos) *
            combinations(trevosMarcados - trevosAcertados, 2 - acertos),
        }))
      : [{ acertos: 0, quantidade: 1 }];

  const faixas: FaixaAtingida[] = [];
  const conferirSorteio = (acertos: number, sorteio?: 1 | 2) => {
    for (let j = Math.min(acertos, porAposta); j >= 0; j--) {
      const apostas = combinations(acertos, j) * combinations(marcadas - acertos, porAposta - j);
      if (apostas === 0) continue;
      for (const trevos of combinacoesDeTrevos) {
        if (trevos.quantidade === 0) continue;
        const tier = config.prizeTiers.findIndex(
          (faixa) => faixa.hits === j && (faixa.trevos === undefined || trevos.acertos >= faixa.trevos),
        );
        if (tier < 0) continue;
        const existente = faixas.find((f) => f.tier === tier && f.sorteio === sorteio);
        const quantidade = apostas * trevos.quantidade;
        if (existente) existente.quantidade += quantidade;
        else faixas.push({ tier, label: config.prizeTiers[tier].label, quantidade, sorteio });
      }
    }
  };

  conferirSorteio(hitNumbers.length, segundo ? 1 : undefined);
  if (segundo) conferirSorteio(secondDrawHits ?? 0, 2);

  const mesAcertado = Boolean(
    extra?.mesSorte && draw.mesSorte && normalizarMes(extra.mesSorte) === normalizarMes(draw.mesSorte),
  );
  if (config.extraField?.key === 'mesSorte' && mesAcertado) {
    faixas.push({ label: MES_DA_SORTE_LABEL, quantidade: combinations(marcadas, porAposta), mesSorte: true });
  }

  faixas.sort((a, b) => (a.tier ?? Infinity) - (b.tier ?? Infinity) || (a.sorteio ?? 0) - (b.sorteio ?? 0));

  const extraHit = config.extraField
    ? config.extraField.key === 'trevos'
      ? trevosAcertados > 0
      : mesAcertado
    : undefined;

  return {
    hits,
    hitNumbers,
    isWinner: faixas.length > 0,
    prizeLabel: faixas.length > 0 ? `${descreverFaixas(faixas)} — premiado!` : undefined,
    secondDrawHits,
    secondDrawHitNumbers,
    extraHit,
    faixas,
  };
}

export function descreverFaixas(faixas: FaixaAtingida[]): string {
  return faixas
    .map((faixa) => {
      const quantidade = faixa.quantidade > 1 ? `${faixa.quantidade}× ` : '';
      const sorteio = faixa.sorteio ? ` (${faixa.sorteio}º sorteio)` : '';
      return `${quantidade}${faixa.label}${sorteio}`;
    })
    .join(' + ');
}

/** Descreve o campo extra do bilhete para exportações e listagens. */
export function describeExtra(game: GeneratedGame): string {
  if (game.extra?.mesSorte) return `Mês da Sorte: ${game.extra.mesSorte}`;
  if (game.extra?.trevos?.length) return `Trevos: ${game.extra.trevos.join(' e ')}`;
  return '';
}

// Exportador em formato texto para envio fácil no WhatsApp
export function formatGamesForWhatsApp(games: GeneratedGame[], title?: string): string {
  const lines: string[] = [];
  const modalidade = games[0] ? LOTTERY_CONFIGS[games[0].lottery].name : 'Loterias Caixa';

  lines.push(`🍀 *PALPITES INTELIGENTES — ${modalidade.toUpperCase()}*`);
  if (title) lines.push(`📌 *${title}*`);
  lines.push(`📅 Data: ${new Date().toLocaleDateString('pt-BR')}`);
  lines.push(`----------------------------------`);

  let totalCost = 0;
  games.forEach((game, idx) => {
    totalCost += game.cost;
    const formattedNums = game.numbers
      .map((n) => String(n).padStart(2, '0'))
      .join(' - ');
    const extra = describeExtra(game);
    lines.push(
      `Jogo ${idx + 1} (${game.score} pts): ${formattedNums} [R$ ${game.cost.toFixed(2)}]${extra ? `\n   ${extra}` : ''}`
    );
  });

  lines.push(`----------------------------------`);
  lines.push(`💰 Custo Total das Apostas: R$ ${totalCost.toFixed(2)}`);
  lines.push(``);
  lines.push(`⚠️ *AVISO:* Loterias são jogos de azar.`);
  lines.push(`Padrões históricos NÃO garantem resultados.`);
  lines.push(`💡 *Jogue com responsabilidade! (+18)*`);

  return lines.join('\n');
}

// Exportador CSV para abrir direto no Excel / Google Sheets
export function exportGamesToCSV(games: GeneratedGame[], filename: string = 'apostas.csv') {
  const rows: string[] = [];
  rows.push('ID;Loteria;Estrategia;Score;Dezenas;Extra;Custo;CriadoEm');

  games.forEach((g) => {
    const nums = g.numbers.map((n) => String(n).padStart(2, '0')).join(' ');
    rows.push(
      `"${g.id}";"${LOTTERY_CONFIGS[g.lottery].name}";"${g.strategyLabel}";"${g.score}";"${nums}";"${describeExtra(g)}";"${g.cost.toFixed(2).replace('.', ',')}";"${g.createdAt}"`
    );
  });

  // Blob em vez de data URI: carteiras grandes estouram o limite de tamanho da
  // URL em alguns navegadores. O BOM mantém os acentos corretos no Excel.
  const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
