import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { GatesLedgerSchema } from './governance-schemas.ts';

const D1ResponseSchema = z.object({
  result: z
    .array(
      z.object({
        results: z
          .array(
            z.object({
              user_agent: z.string(),
              sessions: z.number(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

const ROOT = fileURLToPath(new URL('../', import.meta.url));

interface BrowserCheck {
  family: 'chrome' | 'edge' | 'firefox' | 'safari' | 'other';
  version: string | null;
  meetsFloor: boolean;
}

export function evaluateUserAgent(
  ua: string,
  floor: { chromeMin: number; edgeMin: number; firefoxMin: number; safariMin: string },
): BrowserCheck {
  const [safariMajorMin, safariMinorMin] = floor.safariMin.split('.').map(Number);

  const edge = ua.match(/Edg(?:A|iOS)?\/(\d+)/);
  if (edge) {
    const v = Number(edge[1]);
    return { family: 'edge', version: String(v), meetsFloor: v >= floor.edgeMin };
  }

  const ff = ua.match(/(?:Firefox|FxiOS)\/(\d+)/);
  if (ff) {
    const v = Number(ff[1]);
    return { family: 'firefox', version: String(v), meetsFloor: v >= floor.firefoxMin };
  }

  const chrome = ua.match(/(?:Chrome|CriOS)\/(\d+)/);
  if (chrome) {
    const v = Number(chrome[1]);
    return { family: 'chrome', version: String(v), meetsFloor: v >= floor.chromeMin };
  }

  const safari = ua.match(/Version\/(\d+)\.(\d+)(?:\.\d+)?.*Safari\//);
  if (safari) {
    const maj = Number(safari[1]);
    const min = Number(safari[2]);
    const meets = maj > (safariMajorMin ?? 18) || (maj === (safariMajorMin ?? 18) && min >= (safariMinorMin ?? 4));
    return { family: 'safari', version: `${maj}.${min}`, meetsFloor: meets };
  }

  return { family: 'other', version: null, meetsFloor: false };
}

interface SessionRow {
  user_agent: string;
  sessions: number;
}

async function queryD1(lookbackDays: number): Promise<SessionRow[]> {
  const accountId = process.env.CF_ACCOUNT_ID;
  const dbId = process.env.D1_DATABASE_ID;
  const token = process.env.D1_API_TOKEN;
  if (!accountId || !dbId || !token) {
    throw new Error('Set CF_ACCOUNT_ID, D1_DATABASE_ID, and D1_API_TOKEN to query production D1 for G10.');
  }
  const sql = `
    SELECT user_agent, COUNT(DISTINCT COALESCE(ip_hash, '') || ':' || COALESCE(room, '')) AS sessions
    FROM client_events
    WHERE user_agent IS NOT NULL AND user_agent != '' AND user_agent != 'server'
      AND created_at >= datetime('now', '-${lookbackDays} days')
    GROUP BY user_agent
  `;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
  });
  if (!res.ok) {
    throw new Error(`D1 API returned HTTP ${res.status}: ${await res.text()}`);
  }
  const parsed = D1ResponseSchema.parse(await res.json());
  return parsed.result?.[0]?.results ?? [];
}

async function main() {
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(ROOT, 'governance/gates.json'), 'utf8')));
  const lookbackDays = Number(gates.gates.G10?.thresholds.lookbackDays ?? 30);
  const cutoffPct = Number(gates.gates.G10?.thresholds.maxBelowFloorSessionSharePct ?? 2.0);
  const rows = await queryD1(lookbackDays);

  let total = 0;
  let below = 0;
  const byFamily: Record<string, { total: number; below: number }> = {};

  for (const row of rows) {
    const check = evaluateUserAgent(row.user_agent, gates.browserFloor);
    const count = Number(row.sessions);
    total += count;
    if (!check.meetsFloor) below += count;
    const bucket = (byFamily[check.family] ??= { total: 0, below: 0 });
    bucket.total += count;
    if (!check.meetsFloor) bucket.below += count;
  }

  const sharePct = total === 0 ? 0 : Number(((below / total) * 100).toFixed(3));
  console.log(
    JSON.stringify(
      {
        lookbackDays,
        totalSessions: total,
        belowFloorSessions: below,
        belowFloorSharePct: sharePct,
        cutoffPct,
        passesCutoff: sharePct <= cutoffPct,
        byFamily,
        measuredAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if (sharePct > cutoffPct) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
