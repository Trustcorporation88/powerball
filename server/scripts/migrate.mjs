/**
 * Aplica as migrations versionadas antes de a API subir.
 *
 * Antes o boot rodava `prisma db push --accept-data-loss`, que sincroniza o
 * banco com o schema "na marra": uma coluna renomeada ou removida no
 * schema.prisma virava DROP em produção, sem revisão. Agora só roda o SQL que
 * está em prisma/migrations, revisado e versionado no git.
 *
 * O banco de produção foi criado pelo db push e não tem a tabela
 * `_prisma_migrations`. Nesse caso a migration 0_init (que descreve exatamente
 * o schema daquela época) é marcada como já aplicada, sem executar nada, e só
 * as seguintes rodam de verdade. Em banco vazio, tudo roda normalmente.
 *
 * Se o DATABASE_URL apontar para um pooler em modo transação (pgbouncer), use
 * MIGRATE_DATABASE_URL com a conexão direta: o migrate precisa de advisory lock.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { PrismaClient } from "@prisma/client";

const require = createRequire(import.meta.url);
const prismaCli = require.resolve("prisma/build/index.js");

const urlMigracao = process.env.MIGRATE_DATABASE_URL?.trim() || process.env.DATABASE_URL;
if (!urlMigracao) {
  console.error("[migrate] DATABASE_URL não definido");
  process.exit(1);
}

/**
 * Pelo pgbouncer em modo transação o advisory lock do migrate não se sustenta
 * entre comandos. Só há uma instância da API, então é seguro dispensá-lo
 * nesse caso; o ideal continua sendo MIGRATE_DATABASE_URL com conexão direta.
 */
const viaPgbouncer = /[?&]pgbouncer=true/i.test(urlMigracao);
if (viaPgbouncer) {
  console.warn(
    "[migrate] DATABASE_URL com pgbouncer=true; defina MIGRATE_DATABASE_URL com a conexão direta (porta 5432)",
  );
}

function prisma(...args) {
  const resultado = spawnSync(process.execPath, [prismaCli, ...args], {
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: urlMigracao,
      ...(viaPgbouncer ? { PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK: "1" } : {}),
    },
  });
  if (resultado.status !== 0) {
    console.error(`[migrate] "prisma ${args.join(" ")}" falhou (código ${resultado.status})`);
    process.exit(resultado.status ?? 1);
  }
}

async function estadoDoBanco() {
  const cliente = new PrismaClient({ datasources: { db: { url: urlMigracao } } });
  try {
    // current_schema() respeita o ?schema= da URL; to_regclass devolve NULL
    // quando a tabela não existe, sem lançar erro.
    const [linha] = await cliente.$queryRaw`
      SELECT
        to_regclass(format('%I.%I', current_schema(), 'User')) IS NOT NULL AS "temUser",
        to_regclass(format('%I.%I', current_schema(), '_prisma_migrations')) IS NOT NULL AS "temMigrations"
    `;
    return { temUser: Boolean(linha?.temUser), temMigrations: Boolean(linha?.temMigrations) };
  } finally {
    await cliente.$disconnect();
  }
}

const { temUser, temMigrations } = await estadoDoBanco();

if (temUser && !temMigrations) {
  console.log("[migrate] banco criado por db push: marcando 0_init como já aplicada");
  prisma("migrate", "resolve", "--applied", "0_init");
}

prisma("migrate", "deploy");
console.log("[migrate] banco em dia");
