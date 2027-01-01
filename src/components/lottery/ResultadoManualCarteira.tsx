import React, { useEffect, useRef, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { toast } from 'sonner';

import { LotteryDraw, LotteryType, UserSavedGame } from '@/types/lottery';
import { LOTTERY_CONFIGS } from '@/constants/lotteryConstants';
import {
  concursoPadraoDaCarteira,
  montarResultadoDigitado,
} from '@/services/lotteryConferencia';

import { Button } from '@/components/ui/button';

interface ResultadoManualCarteiraProps {
  lottery: LotteryType;
  savedGames: UserSavedGame[];
  onConferir: (draw: LotteryDraw) => void;
}

const campo =
  'h-9 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-transparent px-2 text-sm';

/**
 * Lugar da Carteira para o dono digitar o resultado oficial e conferir
 * na hora todos os bilhetes daquele concurso, sem esperar a busca automática.
 */
export const ResultadoManualCarteira: React.FC<ResultadoManualCarteiraProps> = ({
  lottery,
  savedGames,
  onConferir,
}) => {
  const config = LOTTERY_CONFIGS[lottery];
  const [concurso, setConcurso] = useState(() => concursoPadraoDaCarteira(savedGames, lottery));
  const [dezenas, setDezenas] = useState('');
  const [segundoSorteio, setSegundoSorteio] = useState('');
  const [mesSorte, setMesSorte] = useState('');
  const [trevos, setTrevos] = useState('');
  const [erro, setErro] = useState('');
  const loteriaAnterior = useRef(lottery);

  useEffect(() => {
    if (loteriaAnterior.current !== lottery) {
      loteriaAnterior.current = lottery;
      setDezenas('');
      setSegundoSorteio('');
      setMesSorte('');
      setTrevos('');
      setErro('');
      setConcurso(concursoPadraoDaCarteira(savedGames, lottery));
      return;
    }
    setConcurso((atual) => atual || concursoPadraoDaCarteira(savedGames, lottery));
  }, [lottery, savedGames]);

  const conferir = () => {
    const validacao = montarResultadoDigitado(lottery, {
      concurso,
      dezenas,
      segundoSorteio,
      mesSorte,
      trevos,
    });
    if ('mensagem' in validacao) {
      setErro(validacao.mensagem);
      toast.error(validacao.mensagem);
      return;
    }
    setErro('');
    onConferir(validacao.draw);
  };

  const exemplo =
    lottery === 'lotofacil'
      ? '01 02 03 04 05 06 07 08 09 10 11 12 13 14 15'
      : lottery === 'quina'
        ? '05 12 33 41 47'
        : lottery === 'diadesorte'
          ? '02 08 11 17 22 28 31'
          : '05 12 33 41 47 58';

  return (
    <form
      className="p-4 rounded-lg border-2 border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/20 space-y-3"
      onSubmit={(evento) => {
        evento.preventDefault();
        conferir();
      }}
    >
      <div>
        <h4 className="font-bold text-sm flex items-center gap-2">
          <ClipboardCheck className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          Resultado do sorteio — {config.name}
        </h4>
        <p className="text-xs text-muted-foreground mt-1">
          Digite as dezenas oficiais. O sistema confere todos os bilhetes desta Carteira
          ligados a esse concurso e mostra os acertos e a faixa de cada um.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs font-semibold">
          Concurso
          <input
            type="number"
            min={1}
            value={concurso}
            onChange={(evento) => {
              setConcurso(evento.target.value);
              setErro('');
            }}
            className={`${campo} w-28`}
            aria-label="Número do concurso do resultado"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs font-semibold flex-1 min-w-[220px]">
          Dezenas sorteadas ({config.minSelection} números de 1 a {config.totalNumbers})
          <input
            type="text"
            inputMode="numeric"
            value={dezenas}
            onChange={(evento) => {
              setDezenas(evento.target.value);
              setErro('');
            }}
            placeholder={exemplo}
            className={`${campo} w-full font-mono`}
            aria-label={`Dezenas sorteadas da ${config.name}`}
          />
        </label>
      </div>

      {config.hasSecondDraw && (
        <label className="flex flex-col gap-1 text-xs font-semibold">
          2º sorteio ({config.minSelection} números de 1 a {config.totalNumbers})
          <input
            type="text"
            inputMode="numeric"
            value={segundoSorteio}
            onChange={(evento) => {
              setSegundoSorteio(evento.target.value);
              setErro('');
            }}
            placeholder={exemplo}
            className={`${campo} w-full font-mono`}
            aria-label="Dezenas do 2º sorteio da Dupla Sena"
          />
        </label>
      )}

      {config.extraField?.key === 'mesSorte' && (
        <label className="flex flex-col gap-1 text-xs font-semibold">
          Mês da Sorte
          <select
            value={mesSorte}
            onChange={(evento) => {
              setMesSorte(evento.target.value);
              setErro('');
            }}
            className={`${campo} w-48`}
            aria-label="Mês da Sorte do resultado"
          >
            <option value="">Escolha o mês</option>
            {config.extraField.options.map((mes) => (
              <option key={mes} value={mes}>
                {mes}
              </option>
            ))}
          </select>
        </label>
      )}

      {config.extraField?.key === 'trevos' && (
        <label className="flex flex-col gap-1 text-xs font-semibold">
          Trevos sorteados (2 números de 1 a 6)
          <input
            type="text"
            inputMode="numeric"
            value={trevos}
            onChange={(evento) => {
              setTrevos(evento.target.value);
              setErro('');
            }}
            placeholder="2 5"
            className={`${campo} w-32 font-mono`}
            aria-label="Trevos sorteados da +Milionária"
          />
        </label>
      )}

      {erro && (
        <p className="text-xs font-semibold text-rose-700 dark:text-rose-400" role="alert">
          {erro}
        </p>
      )}

      <Button type="submit" size="sm" className="text-xs">
        <ClipboardCheck className="h-3.5 w-3.5 mr-1" />
        Conferir bilhetes deste concurso
      </Button>
    </form>
  );
};
