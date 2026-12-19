# The TypeScript bundles (web/static/dist), built from web/src at the versions
# in package-lock.json. Only production dependencies are installed: the three
# libraries the bundle contains and esbuild.
FROM node:24.22.3-bookworm-slim AS web
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev
COPY tsconfig.json ./
COPY scripts/build-web.mjs scripts/build-web.mjs
COPY shared shared
COPY web/src web/src
COPY web/audio web/audio
COPY web/demo web/demo
COPY web/admin web/admin
COPY web/input web/input
COPY web/join web/join
COPY web/landing web/landing
COPY web/lobby web/lobby
COPY web/netcode web/netcode
COPY web/play web/play
COPY web/site web/site
COPY web/streaming web/streaming
COPY web/transport web/transport
COPY web/ui web/ui
COPY web/workers web/workers
RUN node scripts/build-web.mjs

FROM python:3.13.18-slim-bookworm

# Prevent .pyc files and enable unbuffered output for logging
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Install dependencies first (layer caching), at the exact versions in
# server/uv.lock: the versions the tests ran against (--locked fails the
# build if the lock is out of date with pyproject.toml). Resolving from
# pyproject.toml alone picked up whatever was newest on build day.
COPY server/pyproject.toml server/uv.lock server/
RUN pip install --no-cache-dir uv==0.13.13 \
    && uv export --quiet --project server --locked --no-dev --no-emit-project --no-hashes -o /tmp/requirements.txt \
    && pip install --no-cache-dir -r /tmp/requirements.txt \
    && pip uninstall -y uv && rm /tmp/requirements.txt

# Copy application code (explicit subdirectories only — never leak local .env/certs/data/.venv)
COPY server/src server/src
COPY server/migrations server/migrations
COPY server/config server/config
COPY web/ web/
COPY --from=web /build/web/static/dist web/static/dist

# Create non-root user and writable data/logs directories only (keep app code read-only)
RUN groupadd -r appuser && useradd -r -g appuser -s /usr/sbin/nologin appuser \
    && mkdir -p /app/server/logs/sync /app/server/data \
    && chown -R appuser:appuser /app/server/logs /app/server/data
USER appuser

# Default env — override in production
# ALLOWED_ORIGIN: empty defaults to "*" at runtime; set "REQUIRED" to force explicit config
# ADMIN_KEY: required — server refuses to start if unset (no open admin by default)
# Mount /app/server/logs as a volume to persist logs across restarts
ENV ALLOWED_ORIGIN="" \
    PORT=27888 \
    MAX_ROOMS=100 \
    MAX_SPECTATORS=20 \
    ADMIN_KEY="" \
    REDIS_URL=""

EXPOSE 27888

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import os,urllib.request;urllib.request.urlopen('http://localhost:'+os.environ.get('PORT','27888')+'/health')"

WORKDIR /app/server
CMD ["python", "-c", "from src.main import run; run()"]
