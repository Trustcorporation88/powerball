import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import { env, parseCorsOrigin } from "./env.js";
import { authRoutes } from "./routes/auth.js";
import { lotteryRoutes } from "./routes/lottery.js";
import { termsRoutes } from "./routes/terms.js";
import { iniciarAgendador } from "./scheduler.js";
import { prisma } from "./prisma.js";

async function main(): Promise<void> {
  const app = Fastify({
    logger: true,
    bodyLimit: 2 * 1024 * 1024,
    // O Railway põe exatamente um proxy na frente da API. Confiar só nele faz
    // request.ip ser o IP real do visitante (usado no rate limit e no aceite
    // do termo) sem aceitar X-Forwarded-For forjado pelo próprio cliente.
    //
    // É o antigo `trustProxy: 1`, que o Fastify 5.12 passou a ignorar: com ele
    // todo visitante teria o IP do proxy e dividiria o mesmo limite de login.
    // Não se confere o endereço do proxy porque o Railway não garante uma
    // faixa fixa. Isso só é seguro enquanto a API for acessível apenas pelo
    // domínio do Railway: não crie TCP Proxy para este serviço.
    trustProxy: (_endereco, salto) => salto === 0,
  });

  // 5xx nunca devolve a mensagem crua (erro do Prisma, stack de rede etc.):
  // ela vai para o log e o cliente recebe um texto genérico. 4xx (validação,
  // 429 do rate limit, JSON malformado) mantém a mensagem, que é útil e segura.
  app.setErrorHandler((error: { statusCode?: number; message?: string }, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) {
      request.log.error(error);
      return reply.code(status).send({ message: "Erro interno" });
    }
    return reply.code(status).send({ message: error.message ?? "Requisição inválida" });
  });

  const origin = parseCorsOrigin(env.CORS_ORIGIN);
  await app.register(cors, {
    origin,
    // Com origem liberada geral (só em desenvolvimento) não se mandam
    // credenciais: refletir qualquer origem com credentials é CSRF aberto.
    credentials: Array.isArray(origin),
  });

  // Tokens sem expiração valeriam para sempre se vazassem.
  await app.register(jwt, { secret: env.JWT_SECRET, sign: { expiresIn: "30d" } });

  // Teto global generoso, por IP. As rotas de login, cadastro e senha têm
  // limites próprios bem mais estritos (ver routes/auth.ts).
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: "1 minute",
    allowList: (request) => request.url === "/health",
    errorResponseBuilder: (_request, context) => ({
      statusCode: context.statusCode,
      message: `Muitas tentativas. Tente de novo em ${Math.max(1, Math.ceil(context.ttl / 1000))} segundos.`,
    }),
  });

  app.get("/health", async () => ({ status: "ok", time: new Date().toISOString() }));

  await app.register(authRoutes);
  await app.register(lotteryRoutes);
  await app.register(termsRoutes);

  let pararAgendador: () => void = () => undefined;

  const close = async () => {
    pararAgendador();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);

  try {
    await app.listen({ port: env.PORT, host: env.HOST });
    pararAgendador = iniciarAgendador(app.log);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

void main();
