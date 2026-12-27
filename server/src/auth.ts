import bcrypt from "bcryptjs";
import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "./prisma.js";

export interface JwtUser {
  id: string;
  email: string;
  role: string;
  /** Cópia de User.tokenVersion na hora da emissão; divergente = token revogado. */
  tokenVersion: number;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: JwtUser;
    user: JwtUser;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Hash de uma senha qualquer, para o login de e-mail inexistente gastar o
 * mesmo tempo do bcrypt que o de e-mail existente. Sem isso a diferença de
 * tempo revela quais e-mails têm conta.
 */
const HASH_FICTICIO = bcrypt.hashSync("senha-ficticia-para-igualar-o-tempo", 10);

export async function compararComHashFicticio(password: string): Promise<void> {
  await bcrypt.compare(password, HASH_FICTICIO);
}

export function payloadDoUsuario(user: {
  id: string;
  email: string;
  role: string;
  tokenVersion: number;
}): JwtUser {
  return { id: user.id, email: user.email, role: user.role, tokenVersion: user.tokenVersion };
}

/**
 * preHandler que exige um JWT válido. Em caso de falha responde 401.
 *
 * Além da assinatura e da validade, confere a versão do token com a do banco:
 * redefinir a senha ou trocar o e-mail incrementa a versão e derruba todas as
 * sessões abertas, inclusive a de quem roubou o token. Tokens antigos, sem
 * `tokenVersion`, também são recusados (a pessoa só precisa entrar de novo).
 */
export async function authGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    await reply.code(401).send({ message: "Não autenticado" });
    return;
  }

  const { id, tokenVersion } = request.user;
  if (typeof id !== "string" || typeof tokenVersion !== "number") {
    await reply.code(401).send({ message: "Sessão expirada. Entre novamente." });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { id },
    select: { email: true, role: true, tokenVersion: true },
  });
  if (!user || user.tokenVersion !== tokenVersion) {
    await reply.code(401).send({ message: "Sessão expirada. Entre novamente." });
    return;
  }

  // O e-mail e o papel valem os do banco, não os congelados no token.
  request.user = { ...request.user, email: user.email, role: user.role };
}
