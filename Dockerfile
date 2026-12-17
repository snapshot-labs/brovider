FROM oven/bun:1.4.4-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src src

USER bun
EXPOSE 8080
CMD ["bun", "src/index.ts"]
