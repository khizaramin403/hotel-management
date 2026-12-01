FROM node:22-alpine AS base
RUN npm install -g pnpm@12.18.0
WORKDIR /app

FROM base AS deps
RUN apk add --no-cache python3 make g++
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/service-kit/package.json ./packages/service-kit/
COPY apps/web/package.json ./apps/web/
COPY infra/dev-gateway/package.json ./infra/dev-gateway/
COPY services/auth-service/package.json ./services/auth-service/
COPY services/room-service/package.json ./services/room-service/
COPY services/booking-service/package.json ./services/booking-service/
COPY services/chat-service/package.json ./services/chat-service/
COPY services/notification-service/package.json ./services/notification-service/
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY packages/shared ./packages/shared
COPY packages/service-kit ./packages/service-kit
COPY services/notification-service ./services/notification-service
RUN pnpm --filter @hotel/shared build \
 && pnpm --filter @hotel/service-kit build \
 && pnpm --filter @hotel/notification-service build \
 && pnpm --filter @hotel/notification-service --prod deploy /app/deploy \
 && rm -rf /app/deploy/src /app/deploy/coverage /app/deploy/jest.config.cjs /app/deploy/tsconfig.json /app/deploy/tsup.config.ts

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -g 1001 -S nodejs && adduser -S appuser -u 1001 -G nodejs
COPY --from=builder --chown=appuser:nodejs /app/deploy ./
USER appuser
EXPOSE 3005
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || process.env.NOTIFICATION_SERVICE_PORT || 3005) + '/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
