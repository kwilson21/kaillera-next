# OpenOrange + LiveKit Home-Box Standby (`deploy/openorange/`)

\$0/month Cloudflare-independent standby for `kaillera-next-v2` (ADR v3.1 D2, D4, D7).

## Topology A Overview

- **Normal:** `kaillera-next.thesuperhuman.us` → Cloudflare Worker (`kaillera-next-v2`).
- **Always-warm standby:** `backup.kaillera-next.thesuperhuman.us` → GitHub Pages (TLS always valid, COI Service Worker enables `SharedArrayBuffer`).
- **Failover:** `api.kaillera-next.thesuperhuman.us` → Home-Box Caddy → OpenOrange (`open-orange@1.0.9`), plus LiveKit + coturn.
- **DNS:** Host `thesuperhuman.us` authoritative DNS off Cloudflare (e.g. **deSEC** or **Hurricane Electric `dns.he.net`**) with registrar kept separate from Cloudflare.

## Required Home Router Port Forwards

| Port / Proto | Service | Purpose |
|---|---|---|
| `80/tcp`, `443/tcp` | `caddy` | Automatic Let's Encrypt TLS + HTTP/WS proxy |
| `7881/tcp` | `livekit` | WebRTC TCP ICE fallback |
| `50000-50100/udp` | `livekit` | WebRTC media / DataChannel UDP |
| `3478/udp`, `3478/tcp` | `coturn` | TURN relay (symmetric NAT / CGNAT peers) |
| `49152-49251/udp` | `coturn` | Bounded TURN relay media UDP port range |

> **TURNS/TLS (`5349/tcp`):** Not enabled by default in `compose.yml` because TLS certs are not mounted into `coturn`. To enable it once Caddy or certbot certs are mounted read-only into `coturn`, add `--tls-listening-port=5349 --cert=... --pkey=...`, expose `'5349:5349/tcp'`, and forward `5349/tcp` on your router.
> **Reverse proxy boundary:** `open-orange dev` host port mapping binds strictly to `127.0.0.1:8787` behind Caddy (`80`/`443`). Never expose `8787`, `7880`, or `9000` directly to the internet.

> **ISP CGNAT check:** Confirm your router WAN IP is a real public IPv4. If behind CGNAT, place a \$0 Oracle Cloud Always Free ARM VM running WireGuard + Caddy in front of this home box (never rely on Cloudflare Tunnel for a Cloudflare-outage plan).

## Local Dev / CI Smoke (No TLS or coturn needed)

```bash
docker compose -f deploy/openorange/compose.yml up -d livekit minio
npm run build
npx --yes open-orange@1.0.9 dev -c worker/wrangler.jsonc --ip 127.0.0.1 --port 8787 --json
ORANGE_WORKER_URL=http://127.0.0.1:8787 \
ORANGE_TEST_ORIGIN=https://backup.kaillera-next.thesuperhuman.us \
  node tests/integration/orange-smoke.mjs --require-worker
```

## Production Home-Box Bring-Up

1. Download the latest attested Core WASM artifacts from GitHub Actions into `core/dist/` and run `KN_REQUIRE_CORE=1 npm run build`.
2. Copy `.env.example` to `.env` (or decrypt `.env.age` with `age -d -i ~/.config/age/key.txt .env.age > .env`) and fill all secrets.
3. Boot the full stack:
   ```bash
   docker compose -f deploy/openorange/compose.yml --env-file deploy/openorange/.env --profile prod up -d --build
   ```
4. *(Optional)* Restore latest encrypted D1 backup:
   ```bash
   (
     umask 077
     TMP="$(mktemp "${TMPDIR:-/tmp}/kn-restore.XXXXXX.sql")"
     trap 'rm -f "$TMP"' EXIT
     age -d -i ~/.config/age/key.txt backups/d1-latest.sql.gz.age | gunzip > "$TMP"
     npx --yes open-orange@1.0.9 d1 execute DB -c worker/wrangler.jsonc --file "$TMP"
   )
   ```
5. Run preflight + cutover + live verification via the agent skill `.agents/skills/failover-cutover/SKILL.md` (`scripts/failover.ts`).
