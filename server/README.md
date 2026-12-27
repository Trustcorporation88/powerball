# Powerball — API

Backend do site de palpites das Loterias Caixa. **Fastify + Prisma + PostgreSQL**,
para deploy no **Railway** (serviço separado do frontend).

Quando o frontend tem `VITE_API_URL` apontando para esta API, login, aceite do
termo e carteira ficam no Postgres (Supabase). Sem `VITE_API_URL`, o site usa
só o armazenamento local do navegador.

Esta API **não** é o DataFin / Análise Planilha. Não há rotas de DRE, projetos
ou planilhas (as tabelas antigas continuam no banco só para não perder dados).

## Variáveis

| Variável        | Descrição |
| --------------- | --------- |
| `DATABASE_URL`  | Connection string do Supabase |
| `JWT_SECRET`    | Segredo para assinar os tokens. No Railway: `${{ secret(44, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") }}` |
| `PORT`          | Injetada pelo Railway |
| `CORS_ORIGIN`   | `https://play.xbrex.com.br,https://powerballbr.com.br,https://www.powerballbr.com.br` |
| `APP_URL`       | Endereço do site para o link de nova senha quando o pedido não vem de um endereço do `CORS_ORIGIN`. Padrão `https://powerballbr.com.br` |
| `RESEND_API_KEY`| Chave da [Resend](https://resend.com). Sem ela, "Esqueci minha senha" avisa que não está configurado |
| `MAIL_FROM`     | Remetente, num domínio verificado na Resend. Padrão `Powerball <nao-responda@powerballbr.com.br>` |
| `ALERT_WEBHOOK_URL` | Opcional. Webhook do Discord ou do Slack avisado quando os resultados param de chegar |
| `SYNC_INTERVAL_MINUTES` | Intervalo da sincronização automática. Padrão `60`; `0` desliga |
| `MIGRATE_DATABASE_URL` | Opcional. Conexão **direta** (porta 5432, sem `pgbouncer=true`) usada só para aplicar as migrations no boot. Sem ela vale o `DATABASE_URL` |

Em produção (`NODE_ENV=production`, o padrão do Dockerfile), `CORS_ORIGIN` vazio
ou `*` cai para `https://www.powerballbr.com.br,https://powerballbr.com.br`.

## Banco e migrations

O schema muda só por migrations versionadas em `prisma/migrations`. No boot,
`scripts/migrate.mjs` roda `prisma migrate deploy`; nunca mais `db push`.

- Banco criado antes das migrations (pelo antigo `db push`, sem a tabela
  `_prisma_migrations`): o script marca `0_init` como aplicada sem executar
  nada e roda só as seguintes.
- Nova mudança: edite `schema.prisma`, rode `pnpm prisma migrate dev --name
  descricao` contra um banco local e revise o SQL gerado antes do commit.

## Testes

`pnpm test` compila a API, sobe o servidor de verdade e testa login, sessões,
limite de tentativas, carteira e CORS. Precisa de um Postgres **local e
descartável** (o teste recusa qualquer outro endereço):

```bash
TEST_DATABASE_URL="postgresql://usuario:senha@127.0.0.1:5432/teste" pnpm test
```

## Sincronização e alerta

A API busca as seis modalidades a cada `SYNC_INTERVAL_MINUTES`, primeiro na
Caixa e depois no espelho público, e registra cada tentativa em
`LotterySyncLog` (30 dias). Se nenhuma fonte responder por 24 h, ou se a data
do próximo sorteio passar sem resultado, a modalidade entra em alerta: aparece
em `/transparencia`, num aviso na página de palpites e no `ALERT_WEBHOOK_URL`.

## Deploy no Railway

1. Serviço próprio, **Root Directory** = `server`.
2. Preencha as variáveis acima. `DATABASE_URL` é a URI real do Supabase, não o placeholder.
3. **Networking → Generate Domain**, depois **Custom Domain** `api.powerballbr.com.br`.
4. No serviço do **frontend** (`powerball`), `VITE_API_URL` = a URL pública desta API.

Healthcheck: `GET /health`.

## Endpoints

- `POST /auth/register`, `POST /auth/login`, `GET /auth/me`, `PUT /auth/profile`
- `POST /auth/forgot-password`, `POST /auth/reset-password`
- `GET /lottery/:modalidade/history?limit=&offset=`, `GET /lottery/:modalidade/latest`, `GET /lottery/:modalidade/:concurso`
- `GET /lottery/status` — situação das fontes por modalidade
- `GET /lottery/transparencia/:modalidade` — placar real das estratégias
- `GET/PUT /lottery/wallet` — carteira (com login). `PUT` com `deleted` = sincronização incremental; sem `deleted` = substituição completa (clientes antigos)
- `GET /terms/acceptances`, `POST /terms/accept`
- `GET /health`
