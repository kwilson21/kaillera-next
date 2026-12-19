# Pinned Node 24 + OpenOrange 1.0.9 runtime for kaillera-next-v2 (ADR v3.1 D2)
FROM node:24-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g open-orange@1.0.9

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY shared ./shared
COPY worker ./worker
COPY scripts ./scripts
COPY web ./web
COPY core ./core
COPY deploy/openorange/entrypoint.sh /usr/local/bin/openorange-entrypoint.sh
RUN chmod +x /usr/local/bin/openorange-entrypoint.sh && mkdir -p /app/worker/.open-orange && chown -R node:node /app

# Build static assets if web/dist is not pre-staged in build context.
USER node
RUN if [ ! -f web/dist/coi-sw.js ]; then npm run build; fi

EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/openorange-entrypoint.sh"]
