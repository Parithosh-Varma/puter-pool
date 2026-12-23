FROM node:26-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts

COPY src/ ./src/
RUN npm run build

FROM node:26-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts

COPY --from=builder /app/dist ./dist
COPY public/ ./public/

RUN mkdir -p /app/data /app/logs && chown -R 1000:1000 /app

USER 1000:1000

EXPOSE 3000
CMD ["node", "dist/index.js"]
