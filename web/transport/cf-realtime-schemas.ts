import { z } from '../../shared/zod-jitless.ts';
import { ControlMessageSchema } from '../../shared/protocol/control-schemas.ts';

export const CfSessionDescriptionSchema = z
  .object({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1) })
  .strict();

export const CfNewSessionResponseSchema = z
  .object({ sessionId: z.string().min(1), sessionDescription: CfSessionDescriptionSchema.optional() })
  .strict();

export const CfDataChannelAllocationSchema = z
  .object({
    location: z.enum(['local', 'remote']),
    dataChannelName: z.string().min(1),
    id: z.number().int().min(0).max(65_534),
    sessionId: z.string().min(1).optional(),
  })
  .strict();

export type CfDataChannelAllocation = z.infer<typeof CfDataChannelAllocationSchema>;

export const CfDataChannelErrorSchema = z
  .object({
    location: z.enum(['local', 'remote']).optional(),
    dataChannelName: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    errorCode: z.union([z.string().min(1), z.number().int()]),
    errorDescription: z.string().optional(),
  })
  .strict();

export const CfTopLevelErrorSchema = z
  .object({
    errorCode: z.union([z.string().min(1), z.number().int()]),
    errorDescription: z.string().optional(),
  })
  .strict();

export const CfNewDataChannelsResponseSchema = z
  .object({ dataChannels: z.array(z.union([CfDataChannelAllocationSchema, CfDataChannelErrorSchema])).min(1) })
  .strict();

export const CfDataChannelBatchSchema = z.union([CfNewDataChannelsResponseSchema, CfTopLevelErrorSchema]);
export type CfDataChannelBatch = z.infer<typeof CfDataChannelBatchSchema>;

export const CfEstablishResponseSchema = z.object({ sessionDescription: CfSessionDescriptionSchema }).strict();

export const ControlEnvelopeSchema = z
  .object({ fromSlot: z.number().int().min(0).max(3), message: ControlMessageSchema })
  .strict();

export class CfDataChannelApiError extends Error {
  readonly errorCode: string;
  readonly errorDescription: string | undefined;

  constructor(errorCode: string, errorDescription?: string) {
    super(`Cloudflare Realtime DataChannel error (${errorCode})${errorDescription ? `: ${errorDescription}` : ''}`);
    this.name = 'CfDataChannelApiError';
    this.errorCode = errorCode;
    this.errorDescription = errorDescription;
  }
}

export interface ParsedDataChannelBatch {
  readonly inputs: CfDataChannelAllocation | undefined;
  readonly control: CfDataChannelAllocation | undefined;
  readonly firstError: { readonly errorCode: string; readonly errorDescription?: string | undefined } | null;
}

export function extractAllocatedDataChannels(batch: CfDataChannelBatch): ParsedDataChannelBatch {
  if ('errorCode' in batch) {
    return {
      inputs: undefined,
      control: undefined,
      firstError: { errorCode: String(batch.errorCode), errorDescription: batch.errorDescription },
    };
  }
  let inputs: CfDataChannelAllocation | undefined;
  let control: CfDataChannelAllocation | undefined;
  let firstError: { readonly errorCode: string; readonly errorDescription?: string | undefined } | null = null;
  for (const ch of batch.dataChannels) {
    if ('id' in ch) {
      if (ch.dataChannelName === 'inputs') inputs = ch;
      else if (ch.dataChannelName === 'control') control = ch;
    } else if (!firstError) {
      firstError = { errorCode: String(ch.errorCode), errorDescription: ch.errorDescription };
    }
  }
  return { inputs, control, firstError };
}
