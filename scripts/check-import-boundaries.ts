import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export const IMPORT_BOUNDARY_RULES = {
  'boundary:shared-no-browser-or-provider':
    'shared/ must import zero browser/DOM/provider packages (hono, cloudflare:, livekit-client, web/, worker/)',
  'boundary:netcode-no-dom':
    'web/netcode/ must import zero DOM, UI, or browser WebRTC APIs (window, document, RTCPeerConnection, web/ui/, web/play/)',
  'boundary:worker-domain-no-cf-or-hono':
    'worker/src/domain/ must import zero Hono or Cloudflare Workers/DO bindings (hono, cloudflare:, @cloudflare/)',
  'boundary:transport-isolated-from-netcode':
    'web/transport/ must not import rollback-session, core rollback hooks, or tick loop internals',
  'boundary:no-resync-in-tick':
    'web/netcode/rollback-session.ts and tick loop must not import mid-match auto-resync or recovery clocks',
  'boundary:admission-pre-step-only':
    'web/netcode/admission.ts runs strictly pre-step and must not import tick loop or replay internals',
  'boundary:no-client-roster-authority':
    'web/netcode/ and web/transport/ must not mutate authoritative seat/roster ownership (owned exclusively by RoomDO)',
  'boundary:no-window-globals-v2': 'v2 directories must contain zero window.* global accesses or assignments',
  'boundary:no-explicit-any-v2': 'v2 directories must contain zero explicit TypeScript any annotations or assertions',
  'boundary:ui-no-play': 'web/ui/ must not import web/play/',
  'boundary:streaming-no-play': 'web/streaming/ must not import web/play/',
  'boundary:v2-acyclic-scc': 'V2 module import graph must remain acyclic (Tarjan largest SCC <= 1)',
} as const;

export type ImportBoundaryRuleId = keyof typeof IMPORT_BOUNDARY_RULES;

export const V2_DIRS = [
  'shared',
  'worker/src',
  'web/netcode',
  'web/transport',
  'web/workers',
  'web/audio',
  'web/input',
  'web/demo',
  'web/play',
  'web/lobby',
  'web/streaming',
  'web/ui',
  'web/admin',
  'web/landing',
  'web/join',
  'web/site',
];

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.mts']);
const IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const WINDOW_GLOBAL_RE = /\bwindow\.[A-Za-z_$][\w$]*/g;
const EXPLICIT_ANY_RE = /(?::\s*any\b|\bas\s+any\b|<any>)/g;

export function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (CODE_EXTS.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

export function extractImportSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2];
    if (spec) out.push(spec);
  }
  return out;
}

interface Violation {
  rule: ImportBoundaryRuleId;
  file: string;
  detail: string;
}

export function findV2ImportCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  let seq = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const on = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const dfs = (v: string): void => {
    idx.set(v, seq);
    low.set(v, seq++);
    stack.push(v);
    on.add(v);
    for (const w of graph.get(v) ?? []) {
      const wi = idx.get(w);
      if (wi === undefined) {
        dfs(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v) ?? 0, wi));
    }
    if (low.get(v) !== idx.get(v)) return;
    const comp: string[] = [];
    for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
      on.delete(w);
      comp.push(w);
      if (w === v) break;
    }
    if (comp.length > 1) cycles.push(comp.sort());
  };
  for (const v of [...graph.keys()].sort()) if (!idx.has(v)) dfs(v);
  return cycles;
}

export function checkImportBoundaries(rootDir: string = ROOT): Violation[] {
  const violations: Violation[] = [];
  const moduleSpecs = new Map<string, string[]>();

  for (const relDir of V2_DIRS) {
    const files = walkSourceFiles(resolve(rootDir, relDir));
    for (const file of files) {
      const relPath = relative(rootDir, file).replaceAll('\\', '/');
      const content = readFileSync(file, 'utf8');
      const specifiers = extractImportSpecifiers(content);
      moduleSpecs.set(relPath, specifiers);

      // Zero window.* globals in v2 code
      if (WINDOW_GLOBAL_RE.test(content)) {
        violations.push({
          rule: 'boundary:no-window-globals-v2',
          file: relPath,
          detail: 'Found forbidden window.* global access in v2 module',
        });
      }
      WINDOW_GLOBAL_RE.lastIndex = 0;

      // Zero explicit `any` in v2 code
      if (EXPLICIT_ANY_RE.test(content)) {
        violations.push({
          rule: 'boundary:no-explicit-any-v2',
          file: relPath,
          detail: 'Found explicit `any` type in v2 module',
        });
      }
      EXPLICIT_ANY_RE.lastIndex = 0;

      if (relPath.startsWith('shared/')) {
        for (const spec of specifiers) {
          if (
            /^(hono|cloudflare:|@cloudflare\/|livekit-client|playwright)/.test(spec) ||
            /(^|\/)(web|worker)\//.test(spec)
          ) {
            violations.push({
              rule: 'boundary:shared-no-browser-or-provider',
              file: relPath,
              detail: `Forbidden import "${spec}" from shared/`,
            });
          }
        }
        if (/\b(document|navigator|HTMLElement|RTCPeerConnection)\b/.test(content)) {
          violations.push({
            rule: 'boundary:shared-no-browser-or-provider',
            file: relPath,
            detail: 'Browser DOM/WebRTC global referenced in shared/',
          });
        }
      }

      if (relPath.startsWith('web/netcode/')) {
        for (const spec of specifiers) {
          if (
            /(^|\/)(ui|play|demo|admin|landing|join|transport\/cf-realtime|transport\/livekit|livekit-client)/.test(
              spec,
            )
          ) {
            violations.push({
              rule: 'boundary:netcode-no-dom',
              file: relPath,
              detail: `Forbidden UI/provider import "${spec}" from web/netcode/`,
            });
          }
        }
        if (/\b(document|HTMLElement|CanvasRenderingContext2D|RTCPeerConnection)\b/.test(content)) {
          violations.push({
            rule: 'boundary:netcode-no-dom',
            file: relPath,
            detail: 'DOM/WebRTC global referenced in DOM-free web/netcode/',
          });
        }
      }

      if (relPath.startsWith('worker/src/domain/')) {
        for (const spec of specifiers) {
          if (/^(hono|cloudflare:|@cloudflare\/)/.test(spec) || /(^|\/)(do|routes|http|r2|sfu)\//.test(spec)) {
            violations.push({
              rule: 'boundary:worker-domain-no-cf-or-hono',
              file: relPath,
              detail: `Forbidden Hono/CF/adapter import "${spec}" from worker/src/domain/`,
            });
          }
        }
      }

      if (relPath.startsWith('web/transport/')) {
        for (const spec of specifiers) {
          if (/rollback-session|kn_rollback|core-worker/.test(spec)) {
            violations.push({
              rule: 'boundary:transport-isolated-from-netcode',
              file: relPath,
              detail: `Transport layer must not import netcode/core module "${spec}"`,
            });
          }
        }
      }

      if (relPath === 'web/netcode/admission.ts') {
        for (const spec of specifiers) {
          if (/rollback-session|tick/.test(spec)) {
            violations.push({
              rule: 'boundary:admission-pre-step-only',
              file: relPath,
              detail: `Admission primitive must remain pre-step only; forbidden import "${spec}"`,
            });
          }
        }
      }

      const has = (re: RegExp) => specifiers.some((s) => re.test(s));
      const add = (rule: ImportBoundaryRuleId, detail: string) => violations.push({ rule, file: relPath, detail });
      const inTick =
        relPath === 'web/netcode/rollback-session.ts' || (relPath.startsWith('web/netcode/') && /tick/.test(relPath));
      if (inTick && (has(/(auto[-_]?resync|resync[-_]?clock|recovery[-_]?clock)/i) || /\bautoResync\b/.test(content)))
        add('boundary:no-resync-in-tick', 'Forbidden auto-resync/recovery in tick loop');
      const inCli = relPath.startsWith('web/netcode/') || relPath.startsWith('web/transport/');
      if (
        inCli &&
        (has(/(?:^|\/)(room-do|room-state)(?:\.\w+)?$/) ||
          /\b(assignSeat|evictSeat|claimSeat|grantHost|transferHost|mutateRoster|setSeatOwner)\b/.test(content))
      )
        add('boundary:no-client-roster-authority', 'Client must not import/mutate roster');
      if (relPath.startsWith('web/ui/') && has(/(?:^|\/)play(?:\/|$)/))
        add('boundary:ui-no-play', 'web/ui/ must not import web/play/');
      if (relPath.startsWith('web/streaming/') && has(/(?:^|\/)play(?:\/|$)/))
        add('boundary:streaming-no-play', 'web/streaming/ must not import web/play/');
    }
  }
  const known = new Set(moduleSpecs.keys());
  const graph = new Map<string, string[]>();
  for (const [f, specs] of moduleSpecs) {
    const edges: string[] = [];
    for (const s of specs) {
      if (!s.startsWith('.')) continue;
      const b = posix.normalize(posix.join(posix.dirname(f), s));
      if (known.has(b)) edges.push(b);
      else for (const ext of CODE_EXTS) if (known.has(b + ext)) edges.push(b + ext);
    }
    graph.set(f, edges);
  }
  for (const c of findV2ImportCycles(graph))
    violations.push({
      rule: 'boundary:v2-acyclic-scc',
      file: c[0] ?? 'v2',
      detail: `SCC(${c.length}): ${c.join('->')}`,
    });
  return violations;
}

if (import.meta.main) {
  const violations = checkImportBoundaries();
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Import boundaries check passed (${Object.keys(IMPORT_BOUNDARY_RULES).length} rules enforced).`);
  }
}
