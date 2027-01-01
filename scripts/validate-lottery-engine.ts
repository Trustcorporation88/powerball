/**
 * Validação do motor de loterias contra a base histórica real.
 *
 * Executar: `pnpm validate:loterias`
 *
 * Verifica invariantes que já quebraram na prática:
 *  - as tabelas de preço batem com a combinatória oficial da Caixa;
 *  - todo concurso tem exatamente a quantidade de dezenas da modalidade
 *    (foi assim que descobrimos que a Dupla Sena devolve os dois sorteios
 *    concatenados num array de 12);
 *  - o baseline aleatório do backtest converge para a expectativa teórica,
 *    o que prova que a simulação não está enxergando o futuro.
 */

import { readFileSync } from 'node:fs';

import { LOTTERY_CONFIGS, LOTTERY_ORDER, combinations } from '@/constants/lotteryConstants';
import { decodeDraw } from '@/data/lotteryHistory';
import { runBacktest } from '@/services/lotteryBacktest';
import {
  executeFechamento,
  getFechamentosByLottery,
} from '@/services/lotteryFechamento';
import { generateLotteryGames } from '@/services/lotteryGenerator';
import { simularVolante, tamanhosDeVolante } from '@/services/lotterySimulador';
import { calculateLotteryStats } from '@/services/lotteryHistoricalData';
import {
  conferirCarteiraComResultado,
  montarResultadoDigitado,
} from '@/services/lotteryConferencia';
import { FechamentoPlan, LotteryDraw, LotteryType, UserSavedGame } from '@/types/lottery';

let falhas = 0;

/**
 * Confere por força bruta a garantia de um plano: todo cenário em que a
 * condição se cumpre precisa ter um bilhete com a faixa prometida. Com dezenas
 * fixas a garantia só vale nos cenários em que todas elas saem.
 */
function verifyFechamento(plan: FechamentoPlan): { ok: boolean; piorCaso: number } {
  const matrices = plan.matrices ?? [];
  if (matrices.length === 0) return { ok: false, piorCaso: 0 };

  const fixas = plan.fixedCount ?? 0;
  const indices = Array.from({ length: plan.totalSelectedNumbers - fixas }, (_, i) => i + fixas);
  let pior = Infinity;

  const combinar = (inicio: number, atual: number[]) => {
    if (atual.length === plan.conditionHit) {
      let melhor = 0;
      for (const bilhete of matrices) {
        const acertos = bilhete.filter((i) => atual.includes(i)).length;
        if (acertos > melhor) melhor = acertos;
      }
      if (melhor < pior) pior = melhor;
      return;
    }
    for (let i = inicio; i < indices.length; i++) {
      atual.push(indices[i]);
      combinar(i + 1, atual);
      atual.pop();
    }
  };

  combinar(0, Array.from({ length: fixas }, (_, i) => i));
  return { ok: pior >= plan.guaranteedHit, piorCaso: pior };
}

function check(condicao: boolean, descricao: string, detalhe = ''): void {
  if (condicao) {
    console.log(`  ok    ${descricao}`);
  } else {
    falhas++;
    console.error(`  FALHA ${descricao}${detalhe ? ` — ${detalhe}` : ''}`);
  }
}

/**
 * O baseline aleatório usa Math.random. Sem semente, a Mega-Sena às vezes
 * passa da tolerância só pela variação da amostra (80 concursos × 3 bilhetes)
 * e o CI falha sem mudança no motor. A semente fixa a sequência desta
 * validação; o gerador do site continua aleatório.
 */
function semearAleatorio(semente: number): void {
  let estado = semente >>> 0;
  Math.random = () => {
    estado += 0x6d2b79f5;
    let mistura = Math.imul(estado ^ (estado >>> 15), 1 | estado);
    mistura ^= mistura + Math.imul(mistura ^ (mistura >>> 7), 61 | mistura);
    return ((mistura ^ (mistura >>> 14)) >>> 0) / 4294967296;
  };
}

function loadHistory(lottery: LotteryType): LotteryDraw[] {
  const file = JSON.parse(readFileSync(`src/data/history/${lottery}.json`, 'utf8'));
  return (file.draws as string[])
    .map((encoded) => decodeDraw(lottery, encoded))
    .filter((draw): draw is LotteryDraw => draw !== null)
    .sort((a, b) => b.concurso - a.concurso);
}

function bilheteMega(id: string, numbers: number[], extra: Partial<UserSavedGame> = {}): UserSavedGame {
  return {
    id,
    lottery: 'megasena',
    numbers,
    strategy: 'random',
    strategyLabel: 'Teste',
    createdAt: '2027-01-01T00:00:00.000Z',
    cost: 6,
    score: 0,
    scoreLabel: 'Regular',
    analysis: {} as UserSavedGame['analysis'],
    concursoAlvo: 3100,
    ...extra,
  };
}

/** Conferência digitada: tokens inválidos, data, resultado oficial e 217 bilhetes sem marca de aposta. */
function validarConferenciaDigitada(): void {
  console.log('\n### Conferência digitada da Carteira');

  const comHifen = montarResultadoDigitado('megasena', {
    concurso: '3100',
    dezenas: '05-12-33-41-47-58',
  });
  check(
    !('mensagem' in comHifen) && comHifen.draw.dezenas.join(',') === '5,12,33,41,47,58',
    'hífen entre dezenas continua válido',
  );
  check(!('mensagem' in comHifen) && comHifen.draw.data === '', 'resultado digitado não grava a data de hoje');

  const negativo = montarResultadoDigitado('megasena', {
    concurso: '3100',
    dezenas: '-05 12 33 41 47 58',
  });
  check('mensagem' in negativo, 'recusa -05 em vez de transformar em 5');

  const negativoNoMeio = montarResultadoDigitado('megasena', {
    concurso: '3100',
    dezenas: '05 -12 33 41 47 58',
  });
  check('mensagem' in negativoNoMeio, 'recusa -12 no meio da lista');

  const negativoDepois = montarResultadoDigitado('megasena', {
    concurso: '3100',
    dezenas: '05 12 33 -41 47 58',
  });
  check('mensagem' in negativoDepois, 'recusa -41 depois de outras dezenas');

  const incompleto = montarResultadoDigitado('megasena', {
    concurso: '3100',
    dezenas: '05 12 33',
  });
  check('mensagem' in incompleto, 'recusa resultado incompleto');

  if ('mensagem' in comHifen) return;

  const oficial = bilheteMega('oficial', [5, 12, 33, 41, 47, 58], {
    checkResult: {
      drawNumber: 3100,
      hits: 6,
      hitNumbers: [5, 12, 33, 41, 47, 58],
      isWinner: true,
      prizeLabel: 'Sena — premiado!',
      valorPremio: 1500000,
      drawDate: '01/01/2027',
      conferidoEm: '2027-01-01T21:00:00.000Z',
    },
  });
  const mantido = conferirCarteiraComResultado([oficial], comHifen.draw);
  check(
    mantido.mantidosOficiais === 1 &&
      mantido.conferidos === 0 &&
      mantido.carteira[0].checkResult?.valorPremio === 1500000 &&
      mantido.carteira[0].checkResult?.drawDate === '01/01/2027',
    'resultado digitado mantém a conferência oficial e o valor do prêmio',
  );

  const resultado = new Set([5, 12, 33, 41, 47, 58]);
  const bilhetes: UserSavedGame[] = [
    bilheteMega('sena', [5, 12, 33, 41, 47, 58]),
    bilheteMega('quina', [5, 12, 33, 41, 47, 1]),
    bilheteMega('quadra', [5, 12, 33, 41, 1, 2]),
  ];
  const vistos = new Set(bilhetes.map((bilhete) => bilhete.numbers.join(',')));
  for (let a = 1; a <= 60 && bilhetes.length < 217; a++) {
    for (let b = a + 1; b <= 60 && bilhetes.length < 217; b++) {
      for (let c = b + 1; c <= 60 && bilhetes.length < 217; c++) {
        for (let d = c + 1; d <= 60 && bilhetes.length < 217; d++) {
          for (let e = d + 1; e <= 60 && bilhetes.length < 217; e++) {
            for (let f = e + 1; f <= 60 && bilhetes.length < 217; f++) {
              const numbers = [a, b, c, d, e, f];
              const chave = numbers.join(',');
              if (vistos.has(chave)) continue;
              const acertos = numbers.filter((numero) => resultado.has(numero)).length;
              if (acertos >= 4) continue;
              vistos.add(chave);
              bilhetes.push(bilheteMega(`t${bilhetes.length}`, numbers));
            }
          }
        }
      }
    }
  }

  const inicio = Date.now();
  const conferencia = conferirCarteiraComResultado(bilhetes, comHifen.draw);
  const ms = Date.now() - inicio;
  const conferidos = conferencia.carteira.filter((bilhete) => bilhete.checkResult?.drawNumber === 3100);
  const premiados = conferencia.carteira.filter((bilhete) => bilhete.checkResult?.isWinner);
  check(bilhetes.length === 217, 'monta 217 bilhetes da Mega-Sena');
  check(
    bilhetes.every((bilhete) => !bilhete.isBet),
    'os 217 bilhetes ficam sem marca de aposta',
  );
  check(conferencia.conferidos === 217 && conferidos.length === 217, 'confere os 217 bilhetes do concurso 3100');
  check(
    conferencia.carteira.every((bilhete) => bilhete.checkResult?.drawDate === ''),
    'cartão da conferência digitada fica sem data inventada',
  );
  check(
    premiados.length === 3 &&
      premiados.some((bilhete) => bilhete.checkResult?.prizeLabel?.includes('Sena')) &&
      premiados.some((bilhete) => bilhete.checkResult?.prizeLabel?.includes('Quina')) &&
      premiados.some((bilhete) => bilhete.checkResult?.prizeLabel?.includes('Quadra')),
    'mostra Sena, Quina e Quadra nos bilhetes premiados sem marca de aposta',
  );
  check(ms < 1000, `confere 217 bilhetes sem travar (${ms} ms)`);
}

async function main(): Promise<void> {
  semearAleatorio(3100);
  validarConferenciaDigitada();

  for (const lottery of LOTTERY_ORDER) {
    const config = LOTTERY_CONFIGS[lottery];
    console.log(`\n### ${config.name}`);

    // 1. Tabela de preços x combinatória
    const divergencias = Object.entries(config.priceTable).filter(([dezenas, valor]) => {
      const esperado = combinations(Number(dezenas), config.minSelection) * config.basePrice;
      return Math.abs(esperado - valor) > 0.01;
    });
    check(
      divergencias.length === 0,
      'tabela de preços confere com a combinatória oficial',
      divergencias.map(([d, v]) => `${d} dezenas = R$ ${v}`).join(', '),
    );

    // 2. Integridade do histórico
    const draws = loadHistory(lottery);
    check(draws.length >= 300, `histórico carregado (${draws.length} concursos)`);

    const tamanhoErrado = draws.filter((d) => d.dezenas.length !== config.minSelection);
    check(
      tamanhoErrado.length === 0,
      `todo concurso tem ${config.minSelection} dezenas`,
      tamanhoErrado
        .slice(0, 3)
        .map((d) => `concurso ${d.concurso} com ${d.dezenas.length}`)
        .join(', '),
    );

    const foraDoIntervalo = draws.filter((d) =>
      d.dezenas.some((n) => n < 1 || n > config.totalNumbers),
    );
    check(foraDoIntervalo.length === 0, `dezenas dentro de 1..${config.totalNumbers}`);

    if (config.hasSecondDraw) {
      const semSegundo = draws.filter(
        (d) => d.dezenasSegundoSorteio?.length !== config.minSelection,
      );
      check(semSegundo.length === 0, 'todo concurso tem o 2º sorteio separado');
    }

    // 3. Geração de bilhetes
    const stats = calculateLotteryStats(lottery, draws);
    const games = generateLotteryGames(
      lottery,
      {
        strategy: 'ai_smart',
        numbersCount: config.minSelection,
        fixedNumbers: [],
        excludedNumbers: [],
        gamesCount: 3,
      },
      stats,
    );
    check(games.length === 3, 'gerador devolve a quantidade pedida de bilhetes');
    check(
      games.every((g) => new Set(g.numbers).size === config.minSelection),
      'bilhetes sem dezenas repetidas',
    );
    check(
      !config.extraField || games.every((g) => g.extra !== undefined),
      'campo extra preenchido (Mês da Sorte / Trevos)',
    );

    // 4. Fechamentos: nenhuma garantia pode ser anunciada sem se sustentar
    const fechamentos = getFechamentosByLottery(lottery);
    check(fechamentos.length > 0, `catálogo de fechamentos disponível (${fechamentos.length})`);

    const mentirosos = fechamentos.filter((plano) => !verifyFechamento(plano).ok);
    check(
      mentirosos.length === 0,
      'toda garantia de fechamento se confirma no pior caso',
      mentirosos
        .map((p) => `${p.id} entrega ${verifyFechamento(p).piorCaso} e promete ${p.guaranteedHit}`)
        .join('; '),
    );

    const chancesInvalidas = fechamentos.filter(
      (plano) => !(plano.chanceGarantia! > 0 && plano.chanceGarantia! < 1),
    );
    check(chancesInvalidas.length === 0, 'chance de a garantia valer está entre 0 e 1');
    if (lottery === 'megasena') {
      // Conta feita à mão: P(4+ das 6 sorteadas entre 10 dezenas) = 270.060 / 50.063.860.
      const dez = fechamentos.find((p) => p.id === 'megasena-10-4-4');
      check(
        Math.abs((dez?.chanceGarantia ?? 0) - 270060 / 50063860) < 1e-12,
        'chance da garantia confere com a conta exata (Mega 10 dezenas)',
      );
    }

    const atalhos = tamanhosDeVolante(lottery).flatMap((n) => {
      const sim = simularVolante(lottery, n);
      const volante = sim.montagens[0].custo;
      return sim.montagens
        .filter((m) => m.custo < sim.custoMinimo - 0.005 || Math.abs(volante - sim.custoMinimo) > 0.005)
        .map((m) => `${n} dezenas: ${m.descricao}`);
    });
    check(
      atalhos.length === 0,
      'nenhuma montagem garante o prêmio máximo por menos que o volante cheio',
      atalhos.join('; '),
    );

    const custosErrados = fechamentos.filter(
      (plano) =>
        Math.abs(plano.totalCost - plano.ticketsCount * config.priceTable[plano.numbersPerTicket]) >
        0.01,
    );
    check(custosErrados.length === 0, 'custo do fechamento bate com a tabela oficial');

    // A redistribuição contra divisão e as fixas não podem quebrar a garantia
    // nos bilhetes que o usuário recebe de fato.
    const quebrados = fechamentos.filter((plano) => {
      const dezenas = Array.from({ length: config.totalNumbers }, (_, i) => i + 1)
        .sort(() => Math.random() - 0.5)
        .slice(0, plano.totalSelectedNumbers);
      const fixas = dezenas.slice(0, plano.fixedCount ?? 0);
      const bilhetes = executeFechamento(plano, dezenas, stats, undefined, fixas);
      if (!bilhetes.every((b) => fixas.every((f) => b.numbers.includes(f)))) return true;

      const outras = dezenas.filter((d) => !fixas.includes(d));
      const faltam = plano.conditionHit - fixas.length;
      let ok = true;
      const percorrer = (inicio: number, escolhidas: number[]) => {
        if (!ok) return;
        if (escolhidas.length === faltam) {
          const sorteadas = [...fixas, ...escolhidas];
          ok = bilhetes.some(
            (b) => b.numbers.filter((n) => sorteadas.includes(n)).length >= plano.guaranteedHit,
          );
          return;
        }
        for (let i = inicio; i < outras.length; i++) percorrer(i + 1, [...escolhidas, outras[i]]);
      };
      percorrer(0, []);
      return !ok;
    });
    check(
      quebrados.length === 0,
      'bilhetes entregues mantêm a garantia (fixas e redistribuição)',
      quebrados.map((p) => p.id).join(', '),
    );

    const antiPopulares = generateLotteryGames(
      lottery,
      {
        strategy: 'anti_popular',
        numbersCount: config.minSelection,
        fixedNumbers: [],
        excludedNumbers: [],
        gamesCount: 20,
      },
      stats,
    );
    check(
      antiPopulares.length === 20 && antiPopulares.every((g) => g.popularidade?.nivel === 'baixa'),
      'Anti-Popular só entrega jogos pouco marcados',
    );

    // 5. Backtest sem lookahead: o aleatório tem que convergir para a teoria
    const report = await runBacktest({
      lottery,
      draws,
      strategies: ['ai_smart', 'hot', 'cold', 'balanced'],
      janela: 80,
      ticketsPorConcurso: 3,
    });

    const desvio = Math.abs(report.baselineAleatorio - report.esperancaTeorica);
    const tolerancia = Math.max(0.12, report.esperancaTeorica * 0.18);
    check(
      desvio <= tolerancia,
      `baseline aleatório (${report.baselineAleatorio}) converge para a esperança teórica (${report.esperancaTeorica})`,
      `desvio ${desvio.toFixed(3)} acima da tolerância ${tolerancia.toFixed(3)}`,
    );

    const melhor = report.resultados[0];
    console.log(
      `  info  melhor estratégia na janela: ${melhor.strategy} (${melhor.mediaAcertos} acertos médios, ${melhor.vantagemSobreAleatorio >= 0 ? '+' : ''}${melhor.vantagemSobreAleatorio} vs aleatório)`,
    );
  }

  console.log(
    falhas === 0
      ? '\nTodas as verificações passaram.'
      : `\n${falhas} verificação(ões) falharam.`,
  );
  process.exit(falhas === 0 ? 0 : 1);
}

void main();
