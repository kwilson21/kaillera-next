#!/usr/bin/env bash
set -euo pipefail
umask 077

DB_NAME="${KN_D1_DB_NAME:-kaillera-next-logs}"
BACKUP_DIR="${KN_BACKUP_DIR:-backups/d1}"
RETENTION_DAYS="${KN_BACKUP_RETENTION_DAYS:-30}"
ALLOW_UNENCRYPTED="${1:-}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

if ! [[ "$RETENTION_DAYS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: KN_BACKUP_RETENTION_DAYS must be a positive integer (got: ${RETENTION_DAYS})." >&2
  exit 1
fi

TMP_SQL="$(mktemp "${TMPDIR:-/tmp}/kn-d1-${STAMP}.XXXXXX.sql")"
OUT_FILE=""
OUT_TMP=""
trap 'rm -f "$TMP_SQL" ${OUT_TMP:+"$OUT_TMP"}' EXIT

mkdir -p "$BACKUP_DIR"

if [ -z "${KN_BACKUP_AGE_RECIPIENT:-}" ] && [ "$ALLOW_UNENCRYPTED" != "--allow-unencrypted-local" ]; then
  echo "ERROR: KN_BACKUP_AGE_RECIPIENT is required for encrypted D1 backups (pass --allow-unencrypted-local only for offline dry tests)." >&2
  exit 1
fi

if [ -n "${KN_BACKUP_AGE_RECIPIENT:-}" ] && ! command -v age >/dev/null 2>&1; then
  echo "ERROR: 'age' CLI is required when KN_BACKUP_AGE_RECIPIENT is set." >&2
  exit 1
fi

npx wrangler d1 export "$DB_NAME" --remote --output "$TMP_SQL"
if [ ! -s "$TMP_SQL" ]; then
  echo "ERROR: D1 export produced an empty file." >&2
  exit 1
fi

ENCRYPTED="false"
if [ -n "${KN_BACKUP_AGE_RECIPIENT:-}" ]; then
  OUT_FILE="${BACKUP_DIR}/d1-${STAMP}.sql.gz.age"
  OUT_TMP="$(mktemp "${BACKUP_DIR}/.d1-${STAMP}.XXXXXX.tmp")"
  gzip -9c "$TMP_SQL" | age -r "$KN_BACKUP_AGE_RECIPIENT" -o "$OUT_TMP"
  ENCRYPTED="true"
else
  OUT_FILE="${BACKUP_DIR}/d1-${STAMP}.sql.gz"
  OUT_TMP="$(mktemp "${BACKUP_DIR}/.d1-${STAMP}.XXXXXX.tmp")"
  gzip -9c "$TMP_SQL" > "$OUT_TMP"
fi
mv -f "$OUT_TMP" "$OUT_FILE"
OUT_TMP=""

SHA256="$(sha256sum "$OUT_FILE" | awk '{print $1}')"
OUT_BASENAME="$(basename "$OUT_FILE")"
printf '%s  %s\n' "$SHA256" "$OUT_BASENAME" > "${OUT_FILE}.sha256"

node -e '
const fs = require("node:fs");
const path = require("node:path");
const [out, database, file, sha256, encrypted, createdAt] = process.argv.slice(1);
const payload = { database, file, sha256, encrypted: encrypted === "true", createdAt };
const tmp = path.join(path.dirname(out), `.latest-${process.pid}-${Date.now()}.tmp`);
fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
fs.renameSync(tmp, out);
' "${BACKUP_DIR}/latest.json" "$DB_NAME" "$OUT_BASENAME" "$SHA256" "$ENCRYPTED" "$CREATED_AT"

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'd1-*.sql.gz.age' -o -name 'd1-*.sql.gz' -o -name 'd1-*.sha256' \) -mtime "+${RETENTION_DAYS}" -delete
echo "Backup written: ${OUT_FILE} (sha256=${SHA256})"
