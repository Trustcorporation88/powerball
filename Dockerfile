# Frontend SPA (Vite) — Railway must use THIS file at repo root, not server/Dockerfile.
FROM node:20-bookworm-slim AS build

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.15.9 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

FROM node:20-bookworm-slim AS runner

WORKDIR /app

RUN npm install -g serve@14.2.8

COPY --from=build /app/dist ./dist

ENV NODE_ENV=production
ENV HOST=0.0.0.0
EXPOSE 8080

# Cabeçalhos de segurança e cache: o serve lê dist/serve.json (copiado de public/serve.json).
CMD ["sh", "-c", "serve -s dist -l tcp://0.0.0.0:${PORT:-8080}"]
