# Lightweight Baileys worker image for Vercel Daemons (1 GiB / 1 vCPU) or any Docker host.
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runner

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=builder /app/dist ./dist

# Non-root runtime user
RUN groupadd -r openwa && useradd -r -g openwa openwa && chown -R openwa:openwa /app
USER openwa

EXPOSE 8080
CMD ["node", "dist/worker.js"]
