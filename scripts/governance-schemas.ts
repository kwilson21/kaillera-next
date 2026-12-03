import { z } from 'zod';

export const PhaseIdSchema = z.enum(['0', '1A', '1B', '2', '3', 'complete']);
export type PhaseId = z.infer<typeof PhaseIdSchema>;

const PHASE_RANK: Record<PhaseId, number> = {
  '0': 0,
  '1A': 1,
  '1B': 1,
  '2': 2,
  '3': 3,
  complete: 4,
};

export function phaseAtOrBefore(target: PhaseId, active: PhaseId): boolean {
  if (target === active) return true;
  if ((target === '1A' && active === '1B') || (target === '1B' && active === '1A')) {
    return false;
  }
  return PHASE_RANK[target] <= PHASE_RANK[active];
}

export function phaseStrictlyBefore(target: PhaseId, active: PhaseId): boolean {
  return PHASE_RANK[target] < PHASE_RANK[active];
}

const SccTargetSchema = z
  .object({
    activeLargestSccMax: z.number().int().min(1),
    activeOffDiagonalMax: z.number().int().min(0),
    activeAccidentalMax: z.number().int().min(0),
    v2LargestSccMax: z.number().int().min(1).nullable(),
  })
  .strict();

const GateStatusSchema = z.enum(['pending', 'pass', 'fail']);

const JsonPrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type ThresholdValue = string | number | boolean | null | ThresholdValue[] | { [key: string]: ThresholdValue };

const ThresholdValueSchema: z.ZodType<ThresholdValue> = z.lazy(() =>
  z.union([JsonPrimitiveSchema, z.array(ThresholdValueSchema), z.record(z.string(), ThresholdValueSchema)]),
);

const GateEntrySchema = z
  .object({
    phase: PhaseIdSchema,
    title: z.string().min(1),
    kind: z.string().min(1),
    status: GateStatusSchema,
    thresholds: z.record(z.string(), ThresholdValueSchema),
    outcome: z.string().nullable(),
    evidence: z.array(z.string()),
    negativeControl: z.string().optional(),
    stopOnFailReturnToOwner: z.boolean().optional(),
    manualEntries: z.array(z.record(z.string(), ThresholdValueSchema)).optional(),
    chosenReplayModel: z.enum(['single-tick', 'amortized']).nullable().optional(),
    perBrowserResult: z.record(z.string(), ThresholdValueSchema).optional(),
    adaptiveRateControlEnabled: z.boolean().optional(),
    chosenCadenceFrames: z.number().int().nullable().optional(),
    measuredSharePct: z.number().min(0).max(100).nullable().optional(),
    measuredAt: z.string().nullable().optional(),
    ownerApprovedBy: z.string().nullable().optional(),
    chosenSafariCaptureMode: z.string().nullable().optional(),
  })
  .strict();

const ScheduledJobSchema = z
  .object({
    workflowFile: z.string().min(1),
    maxAgeHours: z.number().positive(),
    healthFile: z.string().min(1),
    activeFromPhase: PhaseIdSchema,
  })
  .strict();

export const GatesLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    adrVersion: z.literal('3.1'),
    baselineCommit: z.string().regex(/^[a-f0-9]{40}$/),
    invariantSourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    activePhase: PhaseIdSchema,
    phaseOrder: z.array(PhaseIdSchema).min(1),
    parallelPhases: z.record(z.string(), z.array(PhaseIdSchema)),
    sccTargets: z.record(PhaseIdSchema, SccTargetSchema),
    browserFloor: z
      .object({
        chromeMin: z.number().int().min(140),
        edgeMin: z.number().int().min(140),
        firefoxMin: z.number().int().min(145),
        safariMin: z.string().min(1),
      })
      .strict(),
    dstContract: z
      .object({
        minMatches: z.number().int().min(10000),
        maxRuntimeMs: z.number().int().positive(),
        minFramesPerMatch: z.number().int().min(300),
        lossPctRange: z.tuple([z.number().min(0), z.number().max(100)]),
        jitterFramesRange: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
        requiredScenarios: z.array(z.string().min(1)).min(1),
        negativeControlMutantCmd: z.string().min(1),
      })
      .strict(),
    gates: z.record(z.string().regex(/^G([1-9]|1[0-2])$/), GateEntrySchema),
    manualHardwareGates: z
      .object({
        switch2ProWebUsb: z
          .object({
            phase: PhaseIdSchema,
            status: GateStatusSchema,
            attestedBy: z.string().nullable(),
            attestedAt: z.string().nullable(),
            evidence: z.array(z.string()),
          })
          .strict(),
      })
      .strict(),
    scheduledJobs: z.record(z.string(), ScheduledJobSchema),
    dependencyAllowlist: z
      .object({
        dependencies: z.array(z.string().min(1)),
        devDependencies: z.array(z.string().min(1)),
        phaseApprovedAdditions: z.record(z.string(), z.array(z.string().min(1))),
      })
      .strict(),
    loc500Allowlist: z
      .object({
        maxCount: z.number().int().min(0),
        scope: z.string().min(1),
        entries: z.array(z.string().min(1)),
      })
      .strict(),
    v1DrainStatus: z
      .object({
        activeV1Rooms: z.number().int().min(0).nullable(),
        zeroV1RoomsSince: z.string().nullable(),
        ownerDecommissionSignoff: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export type GatesLedger = z.infer<typeof GatesLedgerSchema>;

export const ContractsLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    contracts: z
      .array(
        z
          .object({
            id: z.string().regex(/^C-[A-Z0-9-]+$/),
            adrRef: z.string().min(1),
            description: z.string().min(1),
            duePhase: PhaseIdSchema,
            kind: z.enum([
              'native',
              'unit',
              'dst',
              'browser',
              'worker',
              'integration',
              'mac_runner',
              'unit_plus_manual',
              'static',
            ]),
            testFiles: z.array(z.string().min(1)).min(1),
            negativeControl: z.string().min(1).nullable(),
            status: GateStatusSchema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type ContractsLedger = z.infer<typeof ContractsLedgerSchema>;

export const RetireLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    paths: z.array(
      z
        .object({
          path: z.string().min(1),
          retirePhase: PhaseIdSchema,
          reason: z.string().min(1),
        })
        .strict(),
    ),
    workflows: z.array(
      z
        .object({
          file: z.string().min(1),
          action: z.string().min(1),
          duePhase: PhaseIdSchema,
          forbiddenPattern: z.string().min(1),
        })
        .strict(),
    ),
    symbols: z.array(
      z
        .object({
          id: z.string().regex(/^SYM-[A-Z0-9-]+$/),
          retirePhase: PhaseIdSchema,
          files: z.array(z.string().min(1)).min(1),
          extensions: z.array(z.string().min(1)).min(1),
          forbiddenRegex: z.string().min(1),
          reason: z.string().min(1),
        })
        .strict(),
    ),
  })
  .strict();

export type RetireLedger = z.infer<typeof RetireLedgerSchema>;

export const InvariantMapSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    summary: z
      .object({
        quintCount: z.number().int().min(82),
        dafnyCount: z.number().int().min(41),
        netplayInvariantCount: z.number().int().min(12),
        totalMapped: z.number().int().min(135),
      })
      .strict(),
    entries: z
      .array(
        z
          .object({
            source: z.string().min(1),
            sourceKind: z.enum(['quint', 'dafny', 'netplay-invariants']),
            disposition: z.enum([
              'ported_to_dst',
              'ported_to_native_test',
              'ported_to_browser_test',
              'ported_to_worker_test',
              'eliminated_by_construction',
            ]),
            adrRef: z.string().min(1),
            targetTest: z.string().min(1),
            duePhase: PhaseIdSchema,
            rationale: z.string().min(1),
          })
          .strict(),
      )
      .min(135),
  })
  .strict();

export const JobHealthSchema = z
  .object({
    job: z.string().min(1),
    workflowFile: z.string().min(1),
    lastConclusion: z.enum(['success', 'failure', 'cancelled', 'timed_out']),
    lastSuccessAt: z.string().datetime(),
    runId: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();
