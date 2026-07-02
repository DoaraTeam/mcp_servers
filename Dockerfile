FROM node:20-alpine AS base
WORKDIR /app
COPY package*.json ./

# ─── Dependencies ─────────────────────────────────────────────────────────────
FROM base AS deps
RUN npm ci --omit=dev

FROM base AS devdeps
RUN npm ci

# ─── Build ────────────────────────────────────────────────────────────────────
FROM devdeps AS builder
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

# ─── Runtime ──────────────────────────────────────────────────────────────────
FROM node:20-alpine AS runner
WORKDIR /app

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY --from=deps    /app/node_modules ./node_modules
COPY --from=builder /app/dist         ./dist
COPY package.json ./

RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 3008

CMD ["node", "dist/index.js"]
