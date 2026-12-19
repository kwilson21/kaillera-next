---
name: failover-cutover
description: >-
  Deterministic Topology A failover and rollback runbook for kaillera-next-v2 (Cloudflare Worker
  <-> GitHub Pages standby + home-box OpenOrange + LiveKit + coturn). Use when diagnosing a
  Cloudflare outage/suspension, checking standby readiness, executing a cutover, or failing back.
---

# Failover & Rollback (`kaillera-next-v2` — Topology A)

> **Owner Gate:** Confirm explicit approval from `@kwilson21` before running `cutover` or `rollback`
> unless pre-authorized for the active incident. Always run `diagnose` and `preflight` first.

## Deterministic 5-Step Sequence

1. **Diagnose (read-only):**
   ```bash
   node scripts/failover.ts diagnose \
     --cloudflare-url https://kaillera-next-v2.cloudflare-rxi8d.workers.dev \
     --pages-url https://backup.kaillera-next.thesuperhuman.us \
     --home-url https://api.kaillera-next.thesuperhuman.us \
     --json
   ```
   Confirm Cloudflare is actually down before acting.

2. **Preflight gate (fail-closed):**
   ```bash
   node scripts/failover.ts preflight \
     --target home-box \
     --api-url https://api.kaillera-next.thesuperhuman.us \
     --pages-url https://backup.kaillera-next.thesuperhuman.us \
     --origin https://backup.kaillera-next.thesuperhuman.us \
     --backup-dir backups/d1 \
     --json
   ```
   **Stop immediately** if exit code is non-zero. Do not cut over to an unhealthy standby.

3. **Cutover (after owner OK):**
   ```bash
   node scripts/failover.ts cutover \
     --target home-box \
     --api-origin https://api.kaillera-next.thesuperhuman.us \
     --pages-url https://backup.kaillera-next.thesuperhuman.us \
     --origin https://backup.kaillera-next.thesuperhuman.us \
     --backup-dir backups/d1 \
     --json
   ```
   Pass `--backup-dir backups/d1` when checking local backup freshness during cutover (or omit to skip backup check on stateless cutover). Add `--dry-run` first to inspect exact actions. To also update deSEC DNS (requires `DESEC_TOKEN`):
   pass `--dns-domain thesuperhuman.us --dns-subname api.kaillera-next --dns-type A --dns-value <HOME_IP>`.

4. **Verify live standby:**
   ```bash
   node scripts/failover.ts verify \
     --target home-box \
     --pages-url https://backup.kaillera-next.thesuperhuman.us \
     --api-origin https://api.kaillera-next.thesuperhuman.us \
     --json
   ```
   Also run `ORANGE_WORKER_URL=https://api.kaillera-next.thesuperhuman.us ORANGE_TEST_ORIGIN=https://backup.kaillera-next.thesuperhuman.us node tests/integration/orange-smoke.mjs --require-worker --skip-infra` to confirm WS + LiveKit + zero ghost rooms.

5. **Rollback to Cloudflare once recovered:**
   ```bash
   node scripts/failover.ts rollback --json
   ```
   Then verify `node scripts/failover.ts verify --target cloudflare --pages-url https://kaillera-next.thesuperhuman.us --api-origin "" --json`.

## Backup Restore (Optional on Home Box)

```bash
(
  umask 077
  TMP="$(mktemp "${TMPDIR:-/tmp}/kn-restore.XXXXXX.sql")"
  trap 'rm -f "$TMP"' EXIT
  age -d -i ~/.config/age/key.txt backups/d1/d1-YYYYMMDDTHHMMSSZ.sql.gz.age | gunzip > "$TMP"
  npx --yes open-orange@1.0.9 d1 execute DB -c worker/wrangler.jsonc --file "$TMP"
)
```
