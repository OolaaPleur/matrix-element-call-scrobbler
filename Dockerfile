FROM docker.io/library/node:24-slim

ENV DEBIAN_FRONTEND=noninteractive

# procps: the healthcheck uses pgrep; ca-certificates: TLS to the homeserver and Last.fm
RUN apt-get update && apt-get install -y --no-install-recommends \
    procps \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Exact versions from package-lock.json. The install script of @matrix-org/matrix-sdk-crypto-nodejs
# downloads the native crypto library for the image's platform (amd64 / arm64).
COPY package.json package-lock.json /app/
RUN npm ci --omit=dev --ignore-scripts=false \
    && node -e "require('@matrix-org/matrix-sdk-crypto-nodejs')" \
    && npm cache clean --force

COPY src /app/src
COPY config /app/config

# Same uid as the Python image, so the existing scrobbler_data / scrobbler_logs volumes stay writable
RUN useradd -m -u 10001 scrobbler \
    && mkdir -p /app/logs /app/data \
    && chown -R scrobbler:scrobbler /app

USER scrobbler

# Tells the setup how to say "start the bot".
ENV BOT_IN_DOCKER=1
ENV NODE_ENV=production

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD pgrep -f "node src/main.ts" > /dev/null || exit 1

CMD ["node", "src/main.ts"]
