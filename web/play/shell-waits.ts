import { LOBBY_OWNER_GRACE_S, LOCKSTEP_ABSENT_BOUND_S, SEAL_REPORT_DEADLINE_S } from '../../shared/constants.ts';
import { DEFAULT_SFU_ATTACH_TIMEOUT_MS } from '../transport/deferred-sfu-transport.ts';
import { DIRECT_CONNECT_DEADLINE_MS } from '../transport/dual-path.ts';
import { DEFAULT_TRANSFER_STALL_DEADLINE_MS } from '../transport/resumable-transfer.ts';
import { WS_CONNECT_DEADLINE_MS } from '../transport/room-ws-client.ts';
import { FREEZE_RECOVERY_MS } from '../workers/frame-clock.ts';
import { DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS } from './clipboard.ts';
import { DEFAULT_BOOT_READY_TIMEOUT_MS, DEFAULT_TEARDOWN_TIMEOUT_MS } from './core-host.ts';
import { DEFAULT_IDB_OP_TIMEOUT_MS } from './rom-library.ts';
import { DEFAULT_ROM_LOAD_TIMEOUT_MS } from './rom-loader.ts';
import { DEFAULT_SITE_META_FETCH_TIMEOUT_MS } from './site-meta-binder.ts';
import { SHELL_TRANSITIONS, type TransitionSpec } from './shell-machine.ts';

/** Screens where a bounded wait can be active and fire its recovery event. */
export type WaitActiveScreen = 'lobby' | 'loading' | 'playing';

export type ShellRecoveryEvent =
  | 'recovery:teardown-forced'
  | 'recovery:seal-timeout'
  | 'recovery:lockstep-absent-abort'
  | 'recovery:direct-fallback-sfu'
  | 'recovery:transfer-stall-cancel'
  | 'recovery:freeze-recover'
  | 'recovery:clipboard-toast'
  | 'recovery:ws-connect-timeout'
  | 'recovery:sfu-attach-timeout'
  | 'recovery:host-return-timeout';

export interface ShellWaitSpec {
  readonly id: string;
  readonly deadlineConst: string;
  readonly deadlineMs: number;
  readonly recoveryEvent: ShellRecoveryEvent;
  readonly activeScreens: readonly WaitActiveScreen[];
  readonly owner: string;
}

export interface ShellWaitGap {
  readonly id: string;
  readonly targetPhase: 'Slice 2B' | 'Stage 2';
  readonly file: string;
  readonly anchor: string;
  readonly reason: string;
}

/**
 * Closed-world table of bounded waits active during the play-page lifecycle (all normalized to ms).
 * TTLs (such as `MATCH_SAVE_TTL_MS`) are expiry windows, not active waits, and do not belong here.
 */
export const SHELL_WAITS = [
  {
    id: 'worker-teardown',
    deadlineConst: 'DEFAULT_TEARDOWN_TIMEOUT_MS',
    deadlineMs: DEFAULT_TEARDOWN_TIMEOUT_MS,
    recoveryEvent: 'recovery:teardown-forced',
    activeScreens: ['loading', 'playing'],
    owner: 'web/play/core-host.ts',
  },
  {
    id: 'seal-report',
    deadlineConst: 'SEAL_REPORT_DEADLINE_S * 1000',
    deadlineMs: SEAL_REPORT_DEADLINE_S * 1000,
    recoveryEvent: 'recovery:seal-timeout',
    activeScreens: ['playing'],
    owner: 'shared/constants.ts',
  },
  {
    id: 'lockstep-absent-bound',
    deadlineConst: 'LOCKSTEP_ABSENT_BOUND_S * 1000',
    deadlineMs: LOCKSTEP_ABSENT_BOUND_S * 1000,
    recoveryEvent: 'recovery:lockstep-absent-abort',
    activeScreens: ['playing'],
    owner: 'shared/constants.ts',
  },
  {
    id: 'direct-connect-probe',
    deadlineConst: 'DIRECT_CONNECT_DEADLINE_MS',
    deadlineMs: DIRECT_CONNECT_DEADLINE_MS,
    recoveryEvent: 'recovery:direct-fallback-sfu',
    activeScreens: ['loading', 'playing'],
    owner: 'web/transport/dual-path.ts',
  },
  {
    id: 'transfer-stall',
    deadlineConst: 'DEFAULT_TRANSFER_STALL_DEADLINE_MS',
    deadlineMs: DEFAULT_TRANSFER_STALL_DEADLINE_MS,
    recoveryEvent: 'recovery:transfer-stall-cancel',
    activeScreens: ['lobby', 'loading'],
    owner: 'web/transport/resumable-transfer.ts',
  },
  {
    id: 'frame-clock-freeze',
    deadlineConst: 'FREEZE_RECOVERY_MS',
    deadlineMs: FREEZE_RECOVERY_MS,
    recoveryEvent: 'recovery:freeze-recover',
    activeScreens: ['playing'],
    owner: 'web/workers/frame-clock.ts',
  },
  {
    id: 'core-worker-boot-ready',
    deadlineConst: 'DEFAULT_BOOT_READY_TIMEOUT_MS',
    deadlineMs: DEFAULT_BOOT_READY_TIMEOUT_MS,
    recoveryEvent: 'recovery:teardown-forced',
    activeScreens: ['loading'],
    owner: 'web/play/core-host.ts',
  },
  {
    id: 'rom-hash-load',
    deadlineConst: 'DEFAULT_ROM_LOAD_TIMEOUT_MS',
    deadlineMs: DEFAULT_ROM_LOAD_TIMEOUT_MS,
    recoveryEvent: 'recovery:transfer-stall-cancel',
    activeScreens: ['lobby', 'loading'],
    owner: 'web/play/rom-loader.ts',
  },
  {
    id: 'site-meta-fetch',
    deadlineConst: 'DEFAULT_SITE_META_FETCH_TIMEOUT_MS',
    deadlineMs: DEFAULT_SITE_META_FETCH_TIMEOUT_MS,
    recoveryEvent: 'recovery:transfer-stall-cancel',
    activeScreens: ['lobby'],
    owner: 'web/play/site-meta-binder.ts',
  },
  {
    id: 'clipboard-copy',
    deadlineConst: 'DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS',
    deadlineMs: DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS,
    recoveryEvent: 'recovery:clipboard-toast',
    activeScreens: ['lobby', 'playing'],
    owner: 'web/play/clipboard.ts',
  },
  {
    id: 'idb-rom-library',
    deadlineConst: 'DEFAULT_IDB_OP_TIMEOUT_MS',
    deadlineMs: DEFAULT_IDB_OP_TIMEOUT_MS,
    recoveryEvent: 'recovery:transfer-stall-cancel',
    activeScreens: ['lobby'],
    owner: 'web/play/rom-library.ts',
  },
  {
    id: 'ws-room-connect',
    deadlineConst: 'WS_CONNECT_DEADLINE_MS',
    deadlineMs: WS_CONNECT_DEADLINE_MS,
    recoveryEvent: 'recovery:ws-connect-timeout',
    activeScreens: ['lobby', 'loading', 'playing'],
    owner: 'web/transport/room-ws-client.ts',
  },
  {
    id: 'sfu-attach-connect',
    deadlineConst: 'DEFAULT_SFU_ATTACH_TIMEOUT_MS',
    deadlineMs: DEFAULT_SFU_ATTACH_TIMEOUT_MS,
    recoveryEvent: 'recovery:sfu-attach-timeout',
    activeScreens: ['lobby', 'loading'],
    owner: 'web/transport/deferred-sfu-transport.ts',
  },
  {
    id: 'host-return-wait',
    deadlineConst: 'LOBBY_OWNER_GRACE_S * 1000',
    deadlineMs: LOBBY_OWNER_GRACE_S * 1000,
    recoveryEvent: 'recovery:host-return-timeout',
    activeScreens: ['lobby'],
    owner: 'web/play/room-connect-guards.ts',
  },
] as const satisfies readonly ShellWaitSpec[];

export type ShellWaitId = (typeof SHELL_WAITS)[number]['id'];

/** All Stage 1 & Stage 2 wait gaps are retired; remaining unbounded waits fail tests. */
export const SHELL_WAIT_GAPS = [] as const satisfies readonly ShellWaitGap[];

const WAIT_BY_ID: ReadonlyMap<string, ShellWaitSpec> = new Map(SHELL_WAITS.map((w) => [w.id, w]));

/** Looks up a wait in the closed-world `SHELL_WAITS` table; throws on unknown wait IDs. */
export function getShellWait(id: string): ShellWaitSpec {
  const spec = WAIT_BY_ID.get(id);
  if (!spec) throw new Error(`Unknown shell wait id: "${id}"`);
  if (!Number.isFinite(spec.deadlineMs) || spec.deadlineMs <= 0) {
    throw new Error(`Invalid deadlineMs for wait "${id}": ${spec.deadlineMs}`);
  }
  return spec;
}

export interface ShellWaitHandle {
  readonly id: ShellWaitId;
  readonly deadlineMs: number;
  readonly done: () => void;
  readonly cancel: () => void;
}

/**
 * Arms a bounded wait strictly from the closed-world `SHELL_WAITS` table (never ad-hoc durations).
 * Unknown wait IDs throw synchronously before any timer is scheduled.
 */
export function startShellWait(
  id: ShellWaitId,
  onDeadline: (recoveryEvent: ShellRecoveryEvent) => void,
  maxWaitMs?: number,
): ShellWaitHandle {
  const spec = getShellWait(id);
  const effectiveMs =
    maxWaitMs !== undefined && Number.isFinite(maxWaitMs) && maxWaitMs > 0
      ? Math.min(spec.deadlineMs, maxWaitMs)
      : spec.deadlineMs;
  let settled = false;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = globalThis.setTimeout(() => {
    if (settled) return;
    settled = true;
    timer = null;
    onDeadline(spec.recoveryEvent);
  }, effectiveMs);

  const clear = (): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  };

  return {
    id,
    deadlineMs: effectiveMs,
    done: clear,
    cancel: clear,
  };
}

/** Deterministic Mermaid `stateDiagram-v2` + waits table generated strictly from code. */
export function renderShellMachineDoc(): string {
  const seen = new Set<string>();
  const lines = [
    '# v2 Play Shell State Machine',
    '',
    'Generated directly from `web/play/shell-machine.ts` and `web/play/shell-waits.ts`.',
    'Do not edit by hand (`tests/ts/v2-play-shell-machine.test.ts` enforces byte equality).',
    '',
    '```mermaid',
    'stateDiagram-v2',
    '  [*] --> lobby',
    '  [*] --> loading: "?solo=1"',
    '  [*] --> unsupported: "compat fail"',
  ];
  for (const t of SHELL_TRANSITIONS) {
    const spec: TransitionSpec = t;
    const label = spec.guardLabel ? `${spec.event} (${spec.guardLabel})` : spec.event;
    const edge = `  ${spec.from} --> ${spec.to}: "${label}"`;
    if (!seen.has(edge)) {
      seen.add(edge);
      lines.push(edge);
    }
  }
  lines.push('```', '', '## Bounded Waits (`SHELL_WAITS`)', '');
  lines.push('| ID | Constant | Deadline (ms) | Recovery Event | Active Screens | Owner |');
  lines.push('|---|---|---:|---|---|---|');
  for (const w of SHELL_WAITS) {
    lines.push(
      `| \`${w.id}\` | \`${w.deadlineConst}\` | ${w.deadlineMs} | \`${w.recoveryEvent}\` | ${w.activeScreens.join(', ')} | \`${w.owner}\` |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
