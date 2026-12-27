import { UserSavedGame } from '@/types/lottery';
import { API_URL, getToken, isRemote, sessaoExpirada } from '@/services/apiClient';
import {
  getDeletedGames,
  getSavedGames,
  replaceDeletedGames,
  replaceSavedGames,
  type DeletedGame,
} from '@/services/lotteryGameManager';

/**
 * Sincronização da carteira com a nuvem.
 *
 * O armazenamento local continua sendo a fonte primária: quem não faz login
 * segue usando o site inteiro sem conta. Com login e `VITE_API_URL`
 * configurado, a carteira passa a acompanhar o usuário entre celular e
 * computador.
 *
 * Contrato com o servidor:
 * - GET  /lottery/wallet → `{ games, deleted? }`, cada bilhete com `updatedAt`;
 * - PUT  /lottery/wallet ← `{ games, deleted }`. Mandar `deleted` (mesmo vazio)
 *   liga o modo incremental: ids ausentes não são apagados, só os listados.
 * Servidor antigo, que não devolve `deleted`, continua funcionando.
 */

export type SyncStatus = 'desativado' | 'sem-login' | 'sincronizado' | 'erro';

export interface SyncResult {
  status: SyncStatus;
  games?: UserSavedGame[];
  mensagem?: string;
}

interface CarteiraRemota {
  games?: UserSavedGame[];
  deleted?: DeletedGame[];
}

export function isCloudSyncAvailable(): boolean {
  return isRemote() && getToken().length > 0;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getToken()}`,
      ...(init?.headers ?? {}),
    },
  });

  if (response.status === 401) {
    sessaoExpirada();
    throw new Error('Sua sessão expirou. Entre de novo para sincronizar a carteira.');
  }

  if (!response.ok) {
    const corpo = await response.json().catch(() => ({}));
    throw new Error((corpo as { message?: string }).message ?? `Falha na sincronização (${response.status})`);
  }

  return (await response.json()) as T;
}

function momento(iso: string | undefined): number {
  const valor = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(valor) ? valor : 0;
}

/** Hora da última alteração do bilhete; bilhetes antigos sem `updatedAt` usam a criação. */
function versao(game: UserSavedGame): number {
  return momento(game.updatedAt) || momento(game.createdAt);
}

/** Une exclusões locais e remotas, ficando com a mais recente de cada id. */
function unirExclusoes(...listas: DeletedGame[][]): DeletedGame[] {
  const porId = new Map<string, DeletedGame>();
  for (const lista of listas) {
    for (const item of lista) {
      if (!item?.id) continue;
      const existente = porId.get(item.id);
      if (!existente || momento(item.deletedAt) > momento(existente.deletedAt)) porId.set(item.id, item);
    }
  }
  return Array.from(porId.values());
}

/**
 * Une carteira local e remota e devolve a versão consolidada.
 *
 * Por id vence o bilhete alterado por último (`updatedAt`, ou `createdAt` em
 * bilhetes antigos). Uma exclusão, local ou remota, remove o bilhete se for
 * igual ou posterior à última alteração dele — assim excluir no celular não é
 * desfeito por uma aba antiga aberta no desktop, e editar depois de excluir em
 * outro aparelho traz o bilhete de volta.
 */
export function mergeWallets(
  local: UserSavedGame[],
  remoto: UserSavedGame[],
  exclusoes: DeletedGame[],
): UserSavedGame[] {
  const porId = new Map<string, UserSavedGame>();

  for (const game of [...remoto, ...local]) {
    if (!game?.id) continue;
    const existente = porId.get(game.id);
    // Empate: fica o local (vem por último), que é o que o usuário está vendo.
    if (!existente || versao(game) >= versao(existente)) porId.set(game.id, game);
  }

  const excluidoEm = new Map(exclusoes.map((item) => [item.id, momento(item.deletedAt)]));
  for (const [id, game] of porId) {
    const exclusao = excluidoEm.get(id);
    if (exclusao !== undefined && exclusao >= versao(game)) porId.delete(id);
  }

  return Array.from(porId.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

/** Baixa a carteira remota, funde com a local e sobe o resultado. */
export async function syncWallet(): Promise<SyncResult> {
  if (!isRemote()) return { status: 'desativado' };
  if (!getToken()) return { status: 'sem-login' };

  try {
    const remoto = await request<CarteiraRemota>('/lottery/wallet');
    const jogosRemotos = Array.isArray(remoto.games) ? remoto.games : [];
    const exclusoesRemotas = Array.isArray(remoto.deleted) ? remoto.deleted : [];

    const exclusoes = unirExclusoes(getDeletedGames(), exclusoesRemotas);
    const consolidado = mergeWallets(getSavedGames(), jogosRemotos, exclusoes);

    await request('/lottery/wallet', {
      method: 'PUT',
      body: JSON.stringify({ games: consolidado, deleted: exclusoes }),
    });

    // Bilhetes gerados ou excluídos durante as chamadas de rede não podem se
    // perder: relê o local e refaz a fusão antes de gravar.
    const exclusoesFinais = unirExclusoes(getDeletedGames(), exclusoes);
    const final = mergeWallets(getSavedGames(), consolidado, exclusoesFinais);
    replaceDeletedGames(exclusoesFinais);
    replaceSavedGames(final);

    return { status: 'sincronizado', games: final };
  } catch (error) {
    return {
      status: 'erro',
      mensagem: error instanceof Error ? error.message : 'Erro desconhecido',
    };
  }
}

/** Envia a carteira local sem baixar antes. Usado após alterações pontuais. */
export async function pushWallet(games: UserSavedGame[]): Promise<boolean> {
  if (!isCloudSyncAvailable()) return true;

  try {
    await request('/lottery/wallet', {
      method: 'PUT',
      body: JSON.stringify({ games, deleted: getDeletedGames() }),
    });
    return true;
  } catch {
    // Falha de rede não pode travar a carteira local; o próximo sync resolve.
    return false;
  }
}
