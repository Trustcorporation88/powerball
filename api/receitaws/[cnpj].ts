/**
 * Proxy para ReceitaWS (evita CORS no navegador)
 * Deploy: Vercel Serverless Function
 * URL: /api/receitaws/[cnpj]
 *
 * Usado pelo validador de CNPJ (src/services/receitaws.ts). Só aceita CNPJ
 * com 14 dígitos, não libera CORS para outros sites, corta a consulta após
 * alguns segundos e nunca repassa detalhes internos do erro.
 */

export const config = {
  runtime: 'edge',
};

const TIMEOUT_MS = 8000;

function json(corpo: unknown, status: number): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export default async function handler(request: Request) {
  if (request.method !== 'GET') {
    return json({ error: 'Método não permitido' }, 405);
  }

  const url = new URL(request.url);
  const cnpj = url.pathname.split('/').pop();

  if (!cnpj || !/^\d{14}$/.test(cnpj)) {
    return json({ error: 'CNPJ inválido' }, 400);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`https://www.receitaws.com.br/v1/cnpj/${cnpj}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (response.status === 429) {
      return json({ error: 'Limite de consultas excedido. Aguarde 1 minuto.' }, 429);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return json({ error: 'Resposta inválida do serviço de CNPJ' }, 502);
    }

    return json(data, response.ok ? 200 : response.status >= 500 ? 502 : response.status);
  } catch (error) {
    const expirou = error instanceof Error && error.name === 'AbortError';
    return json(
      { error: expirou ? 'O serviço de CNPJ demorou para responder' : 'Falha ao consultar o CNPJ' },
      expirou ? 504 : 502,
    );
  } finally {
    clearTimeout(timeout);
  }
}
