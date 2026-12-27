import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma.js";
import {
  authGuard,
  compararComHashFicticio,
  hashPassword,
  payloadDoUsuario,
  verifyPassword,
} from "../auth.js";
import { env, parseCorsOrigin } from "../env.js";
import { emailConfigurado, enviarEmail } from "../mail.js";

const RESET_VALIDADE_MS = 60 * 60 * 1000;
const RESET_MAX_POR_HORA = 3;

/**
 * Limites das rotas sensíveis. Sem eles dava para testar senhas em massa,
 * criar contas em série ou usar o "esqueci a senha" para disparar e-mails
 * para qualquer endereço.
 *
 * Login e "esqueci a senha" têm dois tetos: um estrito por IP + e-mail (quem
 * tenta adivinhar a senha de uma conta) e um folgado só por IP (quem varre
 * muitas contas). Só por IP, 5/min bloquearia gente honesta atrás do mesmo
 * CGNAT de operadora móvel, que divide um IP entre muitos clientes.
 */
const LIMITE_POR_IP_LOGIN = { rateLimit: { max: 30, timeWindow: "1 minute" } };
const LIMITE_POR_IP_ESQUECI = { rateLimit: { max: 30, timeWindow: "1 minute" } };
const LIMITE_POR_EMAIL = { max: 5, timeWindow: "1 minute" };
const LIMITE_CADASTRO = { rateLimit: { max: 5, timeWindow: "10 minutes" } };
const LIMITE_RESET = { rateLimit: { max: 10, timeWindow: "10 minutes" } };

const emailSchema = z.string().trim().toLowerCase().email("E-mail inválido").max(254, "E-mail inválido");
const nomeSchema = z
  .string()
  .trim()
  .min(1, "Nome é obrigatório")
  .max(100, "Nome deve ter no máximo 100 caracteres");
/** bcrypt ignora o que passa de 72 bytes; o teto evita também corpo gigante. */
const senhaNovaSchema = z
  .string()
  .min(6, "Senha deve ter no mínimo 6 caracteres")
  .max(72, "Senha deve ter no máximo 72 caracteres");

const forgotSchema = z.object({
  email: emailSchema,
});

const resetSchema = z.object({
  token: z.string().min(20, "Link inválido").max(200, "Link inválido"),
  password: senhaNovaSchema,
});

function hashDoToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * O link volta para o endereço de onde a pessoa pediu, se ele estiver na
 * lista explícita do CORS. Com CORS aberto ("*") vale só o APP_URL: senão
 * qualquer site poderia pedir um link que leva o token da vítima para ele.
 */
function enderecoDoSite(origem: string | undefined): string {
  const permitidas = parseCorsOrigin(env.CORS_ORIGIN);
  if (origem && Array.isArray(permitidas) && permitidas.includes(origem)) {
    return origem.replace(/\/+$/, "");
  }
  return env.APP_URL;
}

function escaparHtml(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const registerSchema = z.object({
  name: nomeSchema,
  email: emailSchema,
  password: senhaNovaSchema,
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Senha é obrigatória").max(200, "E-mail ou senha inválidos"),
});

const profileSchema = z.object({
  name: nomeSchema,
  email: emailSchema,
  /** Obrigatória só quando o e-mail muda (ver PUT /auth/profile). */
  currentPassword: z.string().max(200).optional(),
});

/** Violação de unique do Prisma (e-mail já usado por outra conta). */
function eEmailDuplicado(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function publicUser(user: { id: string; name: string; email: string; role: string }) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

/** E-mail do corpo, normalizado como no schema, para compor a chave do limite. */
function emailDoCorpo(request: FastifyRequest): string {
  const bruto = (request.body as { email?: unknown } | null)?.email;
  return typeof bruto === "string" ? bruto.trim().toLowerCase().slice(0, 254) : "";
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /**
   * O plugin aplica um único limite por requisição (o da rota, por IP); o de
   * IP + e-mail roda à parte num preHandler, quando o corpo já foi lido.
   * Cada rota tem o seu, para login e "esqueci" não somarem tentativas.
   */
  const limitePorEmail = (rota: string) => {
    const limitar = app.createRateLimit({
      ...LIMITE_POR_EMAIL,
      keyGenerator: (request) => `${rota}|${request.ip}|${emailDoCorpo(request)}`,
    });
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const resultado = await limitar(request);
      if (!resultado.isAllowed && resultado.isExceeded) {
        await reply
          .code(429)
          .header("retry-after", String(resultado.ttlInSeconds))
          .send({
            message: `Muitas tentativas. Tente de novo em ${Math.max(1, resultado.ttlInSeconds)} segundos.`,
          });
      }
    };
  };

  app.post("/auth/register", { config: LIMITE_CADASTRO }, async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    // O schema já normaliza o e-mail (trim + minúsculas).
    const { name, email, password } = parsed.data;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return reply.code(409).send({ message: "E-mail já cadastrado" });
    }

    let user;
    try {
      user = await prisma.user.create({
        data: {
          email,
          name,
          passwordHash: await hashPassword(password),
          role: "user",
        },
      });
    } catch (error) {
      // Dois cadastros simultâneos com o mesmo e-mail: o segundo cai aqui.
      if (eEmailDuplicado(error)) return reply.code(409).send({ message: "E-mail já cadastrado" });
      throw error;
    }

    const token = app.jwt.sign(payloadDoUsuario(user));
    return reply.code(201).send({ token, user: publicUser(user) });
  });

  app.post(
    "/auth/login",
    { config: LIMITE_POR_IP_LOGIN, preHandler: limitePorEmail("login") },
    async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    if (!user) {
      // Gasta o mesmo tempo de um bcrypt de verdade para não revelar pelo
      // tempo de resposta que o e-mail não tem conta.
      await compararComHashFicticio(parsed.data.password);
      return reply.code(401).send({ message: "E-mail ou senha inválidos" });
    }

    const ok = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!ok) {
      return reply.code(401).send({ message: "E-mail ou senha inválidos" });
    }

    const token = app.jwt.sign(payloadDoUsuario(user));
    return reply.send({ token, user: publicUser(user) });
  });

  app.post(
    "/auth/forgot-password",
    { config: LIMITE_POR_IP_ESQUECI, preHandler: limitePorEmail("esqueci") },
    async (request, reply) => {
    if (!emailConfigurado()) {
      return reply.code(503).send({
        message: "A recuperação por e-mail ainda não foi configurada neste site.",
      });
    }

    const parsed = forgotSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    // A resposta é a mesma com ou sem conta, para não revelar quem é cliente.
    const resposta = {
      message: "Se existir uma conta com esse e-mail, enviamos um link para criar uma nova senha.",
    };

    const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    if (!user) return reply.send(resposta);

    const recentes = await prisma.passwordResetToken.count({
      where: { userId: user.id, createdAt: { gt: new Date(Date.now() - RESET_VALIDADE_MS) } },
    });
    if (recentes >= RESET_MAX_POR_HORA) return reply.send(resposta);

    const token = randomBytes(32).toString("base64url");
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashDoToken(token),
        expiresAt: new Date(Date.now() + RESET_VALIDADE_MS),
      },
    });

    const link = `${enderecoDoSite(request.headers.origin)}/redefinir-senha?token=${token}`;
    const nome = escaparHtml(user.name.split(" ")[0] ?? "");

    try {
      await enviarEmail({
        para: user.email,
        assunto: "Powerball — criar nova senha",
        texto:
          `Olá ${user.name.split(" ")[0] ?? ""},\n\n` +
          `Recebemos um pedido para trocar a senha da sua conta no Powerball.\n` +
          `Abra o link abaixo em até 1 hora:\n\n${link}\n\n` +
          `Se não foi você, ignore este e-mail: sua senha continua a mesma.`,
        html:
          `<p>Olá ${nome},</p>` +
          `<p>Recebemos um pedido para trocar a senha da sua conta no Powerball.</p>` +
          `<p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#1E3054;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold">Criar nova senha</a></p>` +
          `<p>O link vale por 1 hora. Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>`,
      });
    } catch (error) {
      request.log.error(error, "[auth] falha ao enviar e-mail de redefinição");
      return reply.code(502).send({ message: "Não conseguimos enviar o e-mail agora. Tente de novo em alguns minutos." });
    }

    return reply.send(resposta);
  });

  app.post("/auth/reset-password", { config: LIMITE_RESET }, async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    const tokenHash = hashDoToken(parsed.data.token);
    // O hash da senha sai antes da transação: bcrypt leva ~100 ms e não deve
    // segurar conexão do pool aberta.
    const passwordHash = await hashPassword(parsed.data.password);
    const agora = new Date();

    // Consumir o token é a primeira escrita e é condicional: de duas
    // requisições simultâneas com o mesmo link, só uma consegue marcar
    // `usedAt` (count === 1); a outra desiste sem trocar a senha.
    const trocou = await prisma.$transaction(async (tx) => {
      const consumido = await tx.passwordResetToken.updateMany({
        where: { tokenHash, usedAt: null, expiresAt: { gt: agora } },
        data: { usedAt: agora },
      });
      if (consumido.count !== 1) return false;

      const registro = await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        select: { userId: true },
      });
      if (!registro) return false;

      await tx.user.update({
        where: { id: registro.userId },
        // Incrementar a versão derruba as sessões abertas: se a senha foi
        // trocada por suspeita de invasão, o token do invasor para de valer.
        data: { passwordHash, tokenVersion: { increment: 1 } },
      });
      // Invalida qualquer outro link pendente da mesma conta.
      await tx.passwordResetToken.updateMany({
        where: { userId: registro.userId, usedAt: null },
        data: { usedAt: agora },
      });
      return true;
    });

    if (!trocou) {
      return reply.code(400).send({ message: "Este link expirou ou já foi usado. Peça um novo." });
    }

    return reply.send({ message: "Senha alterada. Entre com a nova senha." });
  });

  app.get("/auth/me", { preHandler: authGuard }, async (request, reply) => {
    const user = await prisma.user.findUnique({ where: { id: request.user.id } });
    if (!user) {
      return reply.code(404).send({ message: "Usuário não encontrado" });
    }
    return reply.send({ user: publicUser(user) });
  });

  app.put("/auth/profile", { preHandler: authGuard }, async (request, reply) => {
    const parsed = profileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Dados inválidos" });
    }

    const { name, email, currentPassword } = parsed.data;

    const atual = await prisma.user.findUnique({ where: { id: request.user.id } });
    if (!atual) {
      return reply.code(404).send({ message: "Usuário não encontrado" });
    }

    const mudouEmail = email !== atual.email;

    // Trocar o e-mail é trocar o "login" e o destino do link de nova senha:
    // com um token roubado daria para tomar a conta. Por isso exige a senha.
    if (mudouEmail) {
      if (!currentPassword) {
        return reply.code(400).send({ message: "Informe sua senha atual para trocar o e-mail" });
      }
      if (!(await verifyPassword(currentPassword, atual.passwordHash))) {
        return reply.code(401).send({ message: "Senha atual incorreta" });
      }
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing && existing.id !== atual.id) {
        return reply.code(409).send({ message: "E-mail já cadastrado" });
      }
    }

    let user;
    try {
      user = await prisma.user.update({
        where: { id: atual.id },
        data: mudouEmail
          ? // Novo e-mail invalida as sessões abertas; esta recebe token novo.
            { name, email, tokenVersion: { increment: 1 } }
          : { name },
      });
    } catch (error) {
      if (eEmailDuplicado(error)) return reply.code(409).send({ message: "E-mail já cadastrado" });
      throw error;
    }

    // Sempre devolve um token válido; o cliente deve trocar o que tem guardado.
    const token = app.jwt.sign(payloadDoUsuario(user));
    return reply.send({ user: publicUser(user), token });
  });
}
