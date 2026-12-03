/**
 * OpenOrange + LiveKit + MinIO local/CI self-host smoke test (ADR v3.1 D4, D16).
 * Verifies the `deploy/openorange/compose.yml` stack health endpoints without relying on
 * Cloudflare services. Intended for `.github/workflows/orange-smoke.yml`.
 */

const LIVEKIT_URL = process.env.ORANGE_LIVEKIT_URL ?? 'http://127.0.0.1:7880';
const MINIO_HEALTH_URL = process.env.ORANGE_MINIO_URL ?? 'http://127.0.0.1:9000/minio/health/live';
const WORKER_URL = process.env.ORANGE_WORKER_URL ?? '';
const TIMEOUT_MS = Number(process.env.ORANGE_SMOKE_TIMEOUT_MS ?? '15000');

async function checkEndpoint(name, url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`${name} (${url}) returned HTTP ${res.status}`);
    }
    console.log(`[orange-smoke] OK ${name}: HTTP ${res.status}`);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  await checkEndpoint('livekit', LIVEKIT_URL);
  await checkEndpoint('minio', MINIO_HEALTH_URL);
  if (WORKER_URL) {
    await checkEndpoint('worker-health', `${WORKER_URL.replace(/\/$/, '')}/health`);
    await checkEndpoint('worker-list', `${WORKER_URL.replace(/\/$/, '')}/list`);
  }
  console.log('[orange-smoke] All OpenOrange stack endpoints healthy.');
}

main().catch((err) => {
  console.error('[orange-smoke] FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
