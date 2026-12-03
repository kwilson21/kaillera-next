import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SEAL_REPORT_DEADLINE_S, WIRE_VERSION } from '../../shared/constants.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { recordSealReport, startSealCollection, type SealCollection } from '../../worker/src/domain/seal-frame.ts';

const SIGN_SECRET = 'mutant-control-signing-secret-32-bytes-min!';

/**
 * Shared stale-close immunity oracle used against both real RoomDOController (must PASS)
 * and K4 mutated RoomDOController (must FAIL RED with AssertionError).
 */
async function assertStaleCloseImmunity(controller: RoomDOController): Promise<void> {
  await controller.allocateRoom({
    roomId: 'MUTRM1',
    roomName: 'Mutant Test',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });

  const join1 = await controller.handleWsMessage(
    'conn-old',
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    },
    1000,
  );
  assert.equal(join1.ok, true);
  const reconnectToken = typeof join1.reply.reconnectToken === 'string' ? join1.reply.reconnectToken : '';
  assert.ok(reconnectToken.length > 0);

  // Player reconnects on new socket BEFORE stale close from conn-old arrives
  const join2 = await controller.handleWsMessage(
    'conn-new',
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      reconnectToken,
      capabilities: [],
    },
    1500,
  );
  assert.equal(join2.ok, true);

  // Stale close from superseded conn-old MUST be ignored and MUST NOT disconnect seat 0
  const closeRes = await controller.handleSocketClose('conn-old', 1600);
  assert.equal(closeRes.ignoredStale, true, 'stale connection close must be ignored');
  assert.equal(controller.getDomain()?.seats[0]?.connected, true, 'reconnected seat must remain connected');
}

type SealRecorderFn = (
  col: SealCollection,
  reporterSlot: number,
  highestContiguousFrame: number,
  nowMs: number,
) => SealCollection;

/**
 * Shared seal-frame invariant oracle:
 * 1) Consensus MUST compute `max(reported) + 1`
 * 2) Late reports arriving at/after the 3s deadline MUST be excluded
 */
function assertSealFrameInvariants(recorder: SealRecorderFn): void {
  const t0 = 20_000;
  // Check 1: Consensus formula max(reported) + 1
  let c1 = startSealCollection(1, 2, [0, 1], t0);
  c1 = recorder(c1, 0, 240, t0 + 500);
  c1 = recorder(c1, 1, 255, t0 + 800);
  assert.equal(c1.finalizedSealFrame, 256, 'sealFrame must equal max(reported) + 1');

  // Check 2: Late report at 3s deadline must be excluded
  let c2 = startSealCollection(1, 2, [0, 1], t0);
  c2 = recorder(c2, 0, 100, t0 + 400);
  c2 = recorder(c2, 1, 999, t0 + SEAL_REPORT_DEADLINE_S * 1000);
  assert.equal(c2.finalizedSealFrame, 101, 'late report at/after 3s deadline must be excluded');
}

describe('K4 Negative-Control Mutants: RoomDO stale-close immunity & sealFrame', () => {
  it('real RoomDOController passes stale-close immunity and real seal-frame passes all invariants', async () => {
    const realController = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
    await assertStaleCloseImmunity(realController);
    assertSealFrameInvariants(recordSealReport);
  });

  it('mutated RoomDOController ignoring connectionId fails stale-close assertion RED', async () => {
    const mutantController = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      mutantIgnoreConnectionId: true,
    });
    await assert.rejects(() => assertStaleCloseImmunity(mutantController), assert.AssertionError);
  });

  it('mutated seal-frame recorder accepting late reports past 3s deadline fails assertion RED', () => {
    const mutantAcceptLateReport: SealRecorderFn = (col, reporterSlot, highestContiguousFrame) => {
      if (col.finalizedSealFrame !== null) return col;
      const next = new Map(col.reports);
      next.set(reporterSlot, highestContiguousFrame);
      if (col.expectedReporters.every((s) => next.has(s))) {
        let maxF = -1;
        for (const f of next.values()) {
          if (f > maxF) maxF = f;
        }
        return { ...col, reports: next, finalizedSealFrame: maxF + 1 };
      }
      return { ...col, reports: next };
    };

    assert.throws(() => assertSealFrameInvariants(mutantAcceptLateReport), assert.AssertionError);
  });

  it('mutated seal-frame recorder using max(reported) instead of max(reported)+1 fails assertion RED', () => {
    const mutantOffByOne: SealRecorderFn = (col, reporterSlot, highestContiguousFrame, nowMs) => {
      const real = recordSealReport(col, reporterSlot, highestContiguousFrame, nowMs);
      if (real.finalizedSealFrame !== null && real.finalizedSealFrame > 0) {
        return { ...real, finalizedSealFrame: real.finalizedSealFrame - 1 };
      }
      return real;
    };

    assert.throws(() => assertSealFrameInvariants(mutantOffByOne), assert.AssertionError);
  });
});
