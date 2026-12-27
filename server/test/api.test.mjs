/**
 * Testes de ponta a ponta da API: sobe o `dist/index.js` de verdade contra um
 * Postgres descartável e fala com ele por HTTP.
 *
 * Uso: TEST_DATABASE_URL=postgresql://... pnpm test
 *
 * Só aceita banco local: os testes criam contas e gravam dados.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const RAIZ = fileURLToPath(new URL("..", import.meta.url));
const BANCO = process.env.TEST_DATABASE_URL;
const SITE = "https://powerballbr.com.br";
const SEGREDO = randomBytes(32).toString("hex");
const SENHA = "senha-de-teste-1";

if (!BANCO) throw new Error("Defina TEST_DATABASE_URL com um Postgres local e descartável");
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(BANCO).hostname)) {
  throw new Error("TEST_DATABASE_URL precisa apontar para um banco local");
}

const prisma = new PrismaClient({ datasources: { db: { url: BANCO } } });
let base;
let servidor;
let saida = "";

function portaLivre() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

let ultimoIp = 0;
/** Cada teste usa IPs próprios, para um não gastar o limite de tentativas do outro. */
function novoIp() {
  ultimoIp++;
  return `203.0.113.${ultimoIp}`;
}

async function chamar(metodo, caminho, { corpo, token, ip = novoIp(), headers = {} } = {}) {
  const resposta = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "x-forwarded-for": ip,
      ...(corpo === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: corpo === undefined ? undefined : typeof corpo === "string" ? corpo : JSON.stringify(corpo),
  });
  const texto = await resposta.text();
  let json = null;
  try {
    json = JSON.parse(texto);
  } catch {
    // resposta sem corpo JSON
  }
  return { status: resposta.status, json, headers: resposta.headers };
}

async function novaConta() {
  const email = `${randomUUID()}@exemplo.test`;
  const r = await chamar("POST", "/auth/register", { corpo: { name: "Teste", email, password: SENHA } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}

const b64 = (valor) => Buffer.from(JSON.stringify(valor)).toString("base64url");

/** Monta um JWT à mão, para testar tokens que a biblioteca nunca emitiria. */
function forjar(header, payload, segredo) {
  const corpo = `${b64(header)}.${b64(payload)}`;
  const assinatura =
    segredo === null ? "" : createHmac("sha256", segredo).update(corpo).digest("base64url");
  return `${corpo}.${assinatura}`;
}

const lerPayload = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

before(async () => {
  const env = {
    ...process.env,
    DATABASE_URL: BANCO,
    MIGRATE_DATABASE_URL: "",
    JWT_SECRET: SEGREDO,
    NODE_ENV: "production",
    CORS_ORIGIN: SITE,
    HOST: "127.0.0.1",
    PORT: String(await portaLivre()),
    SYNC_INTERVAL_MINUTES: "0",
    RESEND_API_KEY: "",
    ALERT_WEBHOOK_URL: "",
  };
  const migracao = spawnSync(process.execPath, ["scripts/migrate.mjs"], { cwd: RAIZ, env, encoding: "utf8" });
  assert.equal(migracao.status, 0, migracao.stdout + migracao.stderr);

  base = `http://127.0.0.1:${env.PORT}`;
  servidor = spawn(process.execPath, ["dist/index.js"], { cwd: RAIZ, env });
  servidor.stdout.on("data", (d) => (saida += d));
  servidor.stderr.on("data", (d) => (saida += d));

  for (let i = 0; i < 100; i++) {
    if (servidor.exitCode !== null) break;
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // ainda subindo
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`A API não subiu:\n${saida}`);
});

after(async () => {
  servidor?.kill();
  await prisma.$disconnect();
});

test("cadastro, login e /auth/me", async () => {
  const conta = await novaConta();
  const login = await chamar("POST", "/auth/login", { corpo: { email: conta.email, password: SENHA } });
  assert.equal(login.status, 200);

  const eu = await chamar("GET", "/auth/me", { token: login.json.token });
  assert.equal(eu.status, 200);
  assert.equal(eu.json.user.email, conta.email);
  assert.equal(eu.json.user.passwordHash, undefined);
});

test("senha errada e conta inexistente dão a mesma resposta", async () => {
  const conta = await novaConta();
  const errada = await chamar("POST", "/auth/login", { corpo: { email: conta.email, password: "outra-senha" } });
  const inexistente = await chamar("POST", "/auth/login", {
    corpo: { email: `${randomUUID()}@exemplo.test`, password: SENHA },
  });
  assert.equal(errada.status, 401);
  assert.equal(inexistente.status, 401);
  assert.deepEqual(errada.json, inexistente.json);
});

test("token emitido vale 30 dias e usa HS256", async () => {
  const { token } = await novaConta();
  const { iat, exp } = lerPayload(token);
  assert.equal(exp - iat, 30 * 24 * 60 * 60);
  assert.equal(JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString()).alg, "HS256");
});

test("token emitido antes da atualização continua valendo", async () => {
  // Formato exato do fast-jwt 5: quem já está logado não pode ser derrubado.
  const conta = await novaConta();
  const agora = Math.floor(Date.now() / 1000);
  const payload = { id: conta.id, email: conta.email, role: "user", tokenVersion: 0, iat: agora, exp: agora + 3600 };
  const r = await chamar("GET", "/auth/me", { token: forjar({ alg: "HS256", typ: "JWT" }, payload, SEGREDO) });
  assert.equal(r.status, 200);
});

test("tokens inválidos são recusados com 401", async (t) => {
  const conta = await novaConta();
  const agora = Math.floor(Date.now() / 1000);
  const hs = { alg: "HS256", typ: "JWT" };
  const bom = { id: conta.id, email: conta.email, role: "user", tokenVersion: 0, iat: agora, exp: agora + 3600 };
  const [h, , s] = conta.token.split(".");

  const casos = {
    "sem token": undefined,
    "texto qualquer": "abc",
    "outro segredo": forjar(hs, bom, "outro-segredo"),
    "segredo vazio": forjar(hs, bom, ""),
    "sem assinatura (alg none)": forjar({ alg: "none", typ: "JWT" }, bom, null),
    "HS256 sem assinatura": forjar(hs, bom, null),
    "payload adulterado": `${h}.${b64({ ...bom, role: "admin" })}.${s}`,
    expirado: forjar(hs, { ...bom, iat: agora - 7200, exp: agora - 3600 }, SEGREDO),
    "payload em lista": forjar(hs, [bom], SEGREDO),
    "sem tokenVersion": forjar(hs, { ...bom, tokenVersion: undefined }, SEGREDO),
    "versão revogada": forjar(hs, { ...bom, tokenVersion: 99 }, SEGREDO),
    "conta inexistente": forjar(hs, { ...bom, id: randomUUID() }, SEGREDO),
  };

  for (const [nome, token] of Object.entries(casos)) {
    await t.test(nome, async () => {
      const r = await chamar("GET", "/auth/me", { token });
      assert.equal(r.status, 401);
    });
  }
});

test("rotas privadas exigem login, mesmo com URL malformada", async () => {
  for (const [metodo, caminho] of [
    ["GET", "/auth/me"],
    ["PUT", "/auth/profile"],
    ["GET", "/lottery/wallet"],
    ["PUT", "/lottery/wallet"],
    ["GET", "/terms/acceptances"],
    ["POST", "/terms/accept"],
  ]) {
    const r = await chamar(metodo, caminho, { corpo: metodo === "GET" ? undefined : {} });
    assert.equal(r.status, 401, `${metodo} ${caminho}`);
  }
  for (const caminho of ["/lottery/wallet%", "/auth/me%zz", "//auth/me"]) {
    const r = await chamar("GET", caminho);
    assert.ok(r.status >= 400 && r.status < 500, `${caminho} → ${r.status}`);
  }
});

test("trocar a senha derruba as sessões abertas e o link só vale uma vez", async () => {
  const conta = await novaConta();
  const link = randomBytes(32).toString("base64url");
  await prisma.passwordResetToken.create({
    data: {
      userId: conta.id,
      tokenHash: createHash("sha256").update(link).digest("hex"),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });

  const nova = "senha-nova-de-teste";
  const troca = await chamar("POST", "/auth/reset-password", { corpo: { token: link, password: nova } });
  assert.equal(troca.status, 200);
  assert.equal((await chamar("GET", "/auth/me", { token: conta.token })).status, 401);
  assert.equal((await chamar("POST", "/auth/login", { corpo: { email: conta.email, password: nova } })).status, 200);
  assert.equal(
    (await chamar("POST", "/auth/reset-password", { corpo: { token: link, password: nova } })).status,
    400,
  );
});

test("trocar o e-mail exige a senha e renova o token", async () => {
  const conta = await novaConta();
  const email = `${randomUUID()}@exemplo.test`;
  const semSenha = await chamar("PUT", "/auth/profile", { token: conta.token, corpo: { name: "Teste", email } });
  assert.equal(semSenha.status, 400);

  const ok = await chamar("PUT", "/auth/profile", {
    token: conta.token,
    corpo: { name: "Teste", email, currentPassword: SENHA },
  });
  assert.equal(ok.status, 200);
  assert.equal((await chamar("GET", "/auth/me", { token: conta.token })).status, 401);
  assert.equal((await chamar("GET", "/auth/me", { token: ok.json.token })).status, 200);
});

test("limite de tentativas não é burlado forjando X-Forwarded-For", async () => {
  const email = `${randomUUID()}@exemplo.test`;
  const real = novoIp();
  const status = [];
  for (let i = 0; i < 7; i++) {
    // O proxy acrescenta o IP real no fim; o começo é escrito pelo atacante.
    const r = await chamar("POST", "/auth/login", {
      corpo: { email, password: "errada" },
      ip: `198.51.100.${i + 1}, ${real}`,
    });
    status.push(r.status);
  }
  assert.deepEqual(status, [401, 401, 401, 401, 401, 429, 429]);

  const outraPessoa = await chamar("POST", "/auth/login", { corpo: { email, password: "errada" } });
  assert.equal(outraPessoa.status, 401, "outro IP não pode ser bloqueado junto");
});

test("aceite do termo guarda o IP visto pelo proxy", async () => {
  const conta = await novaConta();
  const real = novoIp();
  const r = await chamar("POST", "/terms/accept", {
    token: conta.token,
    corpo: { version: "teste" },
    ip: `198.51.100.200, ${real}`,
  });
  assert.equal(r.status, 201);
  const aceite = await prisma.lotteryTermAcceptance.findFirst({ where: { userId: conta.id } });
  assert.equal(aceite.ip, real);
});

test("carteira: grava, lê, exclui e não mistura contas", async () => {
  const [ana, bia] = [await novaConta(), await novaConta()];
  const agora = Date.now();
  const jogo = {
    id: randomUUID(),
    lottery: "megasena",
    numbers: [1, 2, 3, 4, 5, 6],
    strategy: "random",
    strategyLabel: "Aleatório",
    cost: 6,
    score: 50,
    scoreLabel: "Médio",
    createdAt: new Date(agora - 60_000).toISOString(),
    updatedAt: new Date(agora - 60_000).toISOString(),
  };

  const gravou = await chamar("PUT", "/lottery/wallet", { token: ana.token, corpo: { games: [jogo], deleted: [] } });
  assert.equal(gravou.status, 200, JSON.stringify(gravou.json));
  const lida = await chamar("GET", "/lottery/wallet", { token: ana.token });
  assert.deepEqual(lida.json.games.map((g) => [g.id, g.numbers]), [[jogo.id, jogo.numbers]]);
  assert.deepEqual((await chamar("GET", "/lottery/wallet", { token: bia.token })).json.games, []);

  // Aparelho novo, com a carteira vazia, não pode apagar a da nuvem.
  await chamar("PUT", "/lottery/wallet", { token: ana.token, corpo: { games: [], deleted: [] } });
  assert.equal((await chamar("GET", "/lottery/wallet", { token: ana.token })).json.games.length, 1);

  // Outra conta não consegue apagar o jogo pelo id.
  const deleted = [{ id: jogo.id, deletedAt: new Date(agora).toISOString() }];
  await chamar("PUT", "/lottery/wallet", { token: bia.token, corpo: { games: [], deleted } });
  assert.equal((await chamar("GET", "/lottery/wallet", { token: ana.token })).json.games.length, 1);

  await chamar("PUT", "/lottery/wallet", { token: ana.token, corpo: { games: [], deleted } });
  assert.equal((await chamar("GET", "/lottery/wallet", { token: ana.token })).json.games.length, 0);
});

test("CORS só libera o site e aceita os métodos que ele usa", async () => {
  const preflight = (origin, metodo) =>
    chamar("OPTIONS", "/lottery/wallet", {
      headers: {
        origin,
        "access-control-request-method": metodo,
        "access-control-request-headers": "authorization,content-type",
      },
    });

  for (const metodo of ["GET", "POST", "PUT"]) {
    const site = await preflight(SITE, metodo);
    assert.equal(site.status, 204);
    assert.equal(site.headers.get("access-control-allow-origin"), SITE);
    const liberados = site.headers.get("access-control-allow-methods") ?? "";
    assert.ok(liberados.includes(metodo), `${metodo} fora de "${liberados}"`);
  }
  const estranho = await preflight("https://estranho.example", "PUT");
  assert.equal(estranho.headers.get("access-control-allow-origin"), null);
});

test("corpo inválido vira 4xx com mensagem, nunca 500", async () => {
  const quebrado = await chamar("POST", "/auth/login", { corpo: "{quebrado" });
  assert.equal(quebrado.status, 400);
  assert.equal(typeof quebrado.json.message, "string");

  const texto = await chamar("POST", "/auth/login", { corpo: "oi", headers: { "content-type": "text/csv" } });
  assert.equal(texto.status, 415);

  const vazio = await chamar("POST", "/auth/login", { corpo: {} });
  assert.equal(vazio.status, 400);

  // Só anuncia o tamanho, sem enviar: a API recusa antes de ler e, com o envio
  // em andamento, a conexão poderia cair antes de o 413 ser lido.
  const enorme = await new Promise((resolve, reject) => {
    const pedido = request(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": 3 * 1024 * 1024 },
    });
    pedido.once("response", (r) => {
      resolve(r.statusCode);
      pedido.destroy();
    });
    pedido.once("error", reject);
    pedido.flushHeaders();
  });
  assert.equal(enorme, 413);
});
