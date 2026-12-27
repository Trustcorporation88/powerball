import { Bolao, BolaoParticipant, BolaoRateio, GeneratedGame, LotteryType } from '@/types/lottery';
import { LOTTERY_CONFIGS } from '@/constants/lotteryConstants';

/**
 * Bolões: divisão de custo e de prêmio entre cotistas.
 *
 * O ponto sensível de um bolão não é gerar os jogos — é a prestação de contas.
 * Todo o rateio aqui é derivado do número de cotas, nunca digitado à mão, para
 * que ninguém precise confiar na aritmética de quem organizou.
 */

const BOLOES_KEY = 'caixa_lottery_boloes';

export function getBoloes(): Bolao[] {
  try {
    const raw = localStorage.getItem(BOLOES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persist(boloes: Bolao[]): void {
  try {
    localStorage.setItem(BOLOES_KEY, JSON.stringify(boloes));
  } catch {
    // Sem espaço em disco: o bolão segue apenas na sessão atual.
  }
}

export function saveBolao(bolao: Bolao): Bolao {
  const atuais = getBoloes();
  const idx = atuais.findIndex((b) => b.id === bolao.id);

  if (idx >= 0) atuais[idx] = bolao;
  else atuais.unshift(bolao);

  persist(atuais);
  return bolao;
}

export function removeBolao(bolaoId: string): void {
  persist(getBoloes().filter((b) => b.id !== bolaoId));
}

export function createBolao(params: {
  nome: string;
  lottery: LotteryType;
  games: GeneratedGame[];
  participantes: BolaoParticipant[];
  concursoAlvo?: number;
  taxaAdministracao?: number;
}): Bolao {
  const bolao: Bolao = {
    id: `bolao_${Date.now()}`,
    nome: params.nome.trim() || `Bolão ${LOTTERY_CONFIGS[params.lottery].name}`,
    lottery: params.lottery,
    concursoAlvo: params.concursoAlvo,
    createdAt: new Date().toISOString(),
    games: params.games,
    participantes: params.participantes,
    taxaAdministracao: params.taxaAdministracao ?? 0,
  };

  return saveBolao(bolao);
}

/** Custo total dos bilhetes que compõem o bolão. */
export function bolaoCost(bolao: Bolao): number {
  return Math.round(bolao.games.reduce((total, game) => total + game.cost, 0) * 100) / 100;
}

/** Cotas válidas: inteiras e nunca negativas. */
function cotasValidas(cotas: number): number {
  return Number.isFinite(cotas) ? Math.max(0, Math.floor(cotas)) : 0;
}

/**
 * Divide um valor em centavos proporcionalmente aos pesos pelo método do
 * maior resto: cada um recebe a parte inteira e os centavos que sobram vão,
 * um a um, para quem teve a maior fração. A soma fecha exatamente no total.
 */
export function dividirCentavos(totalCentavos: number, pesos: number[]): number[] {
  const somaPesos = pesos.reduce((soma, peso) => soma + peso, 0);
  if (somaPesos <= 0 || totalCentavos <= 0) return pesos.map(() => 0);

  const partes = pesos.map((peso, idx) => {
    const exato = (totalCentavos * peso) / somaPesos;
    return { idx, inteiro: Math.floor(exato), resto: exato - Math.floor(exato) };
  });
  let sobra = totalCentavos - partes.reduce((soma, parte) => soma + parte.inteiro, 0);
  const porResto = [...partes].sort((a, b) => b.resto - a.resto || a.idx - b.idx);
  for (const parte of porResto) {
    if (sobra <= 0) break;
    parte.inteiro += 1;
    sobra -= 1;
  }
  return partes.map((parte) => parte.inteiro);
}

/**
 * Rateio do custo. O valor da cota sai do custo real dos bilhetes dividido
 * pelo total de cotas vendidas — quem comprou 2 cotas paga o dobro e, na
 * premiação, recebe o dobro. As contas são feitas em centavos inteiros e a
 * soma do que cada um deve fecha exatamente no custo total.
 */
export function calcularRateio(bolao: Bolao): BolaoRateio {
  const custoTotal = bolaoCost(bolao);
  const custoCentavos = Math.round(custoTotal * 100);
  const cotas = bolao.participantes.map((p) => cotasValidas(p.cotas));
  const totalCotas = cotas.reduce((soma, c) => soma + c, 0);
  const devidos = dividirCentavos(custoCentavos, cotas);

  const participantes = bolao.participantes.map((participante, idx) => ({
    participante,
    valorDevido: devidos[idx] / 100,
    percentual: totalCotas > 0 ? Math.round((cotas[idx] / totalCotas) * 1000) / 10 : 0,
  }));

  const arrecadadoCentavos = devidos.reduce(
    (soma, centavos, idx) => soma + (bolao.participantes[idx].pago ? centavos : 0),
    0,
  );

  return {
    custoTotal,
    totalCotas,
    valorPorCota: totalCotas > 0 ? Math.round(custoCentavos / totalCotas) / 100 : 0,
    arrecadado: arrecadadoCentavos / 100,
    pendente: (custoCentavos - arrecadadoCentavos) / 100,
    participantes,
  };
}

/** Texto pronto para colar no grupo do WhatsApp, com a prestação de contas. */
export function formatBolaoForWhatsApp(bolao: Bolao): string {
  const config = LOTTERY_CONFIGS[bolao.lottery];
  const rateio = calcularRateio(bolao);
  const linhas: string[] = [];

  linhas.push(`🎟️ *BOLÃO ${bolao.nome.toUpperCase()}*`);
  linhas.push(`🍀 ${config.name}${bolao.concursoAlvo ? ` — concurso ${bolao.concursoAlvo}` : ''}`);
  linhas.push(`----------------------------------`);
  linhas.push(`📊 ${bolao.games.length} bilhetes | Custo total: R$ ${rateio.custoTotal.toFixed(2)}`);
  linhas.push(`👥 ${rateio.totalCotas} cotas | Valor da cota: R$ ${rateio.valorPorCota.toFixed(2)}`);
  linhas.push(`----------------------------------`);

  linhas.push(`*PARTICIPANTES*`);
  rateio.participantes.forEach(({ participante, valorDevido, percentual }) => {
    linhas.push(
      `${participante.pago ? '✅' : '⏳'} ${participante.nome} — ${participante.cotas} cota(s) | ` +
        `R$ ${valorDevido.toFixed(2)} | ${percentual}% do prêmio`,
    );
  });

  if (rateio.pendente > 0) {
    linhas.push(`\n⚠️ Falta receber: R$ ${rateio.pendente.toFixed(2)}`);
  }

  linhas.push(`----------------------------------`);
  linhas.push(`*JOGOS*`);
  bolao.games.forEach((game, idx) => {
    const dezenas = game.numbers.map((n) => String(n).padStart(2, '0')).join(' - ');
    linhas.push(`${idx + 1}. ${dezenas}`);
  });

  if (bolao.taxaAdministracao > 0) {
    linhas.push(`\n💼 Taxa de administração combinada: ${bolao.taxaAdministracao}%`);
  }

  linhas.push(`\n💡 *Jogue com responsabilidade (+18)*`);

  return linhas.join('\n');
}
