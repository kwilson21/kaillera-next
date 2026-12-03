import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { KrecHeaderSchema, TrainingChunkManifestSchema } from '../../shared/protocol/krec-schemas.ts';

const HERE = fileURLToPath(new URL('./', import.meta.url));
const OUT_DIR = resolve(HERE, 'schemas');

/**
 * D15: Export Zod v4 JSON Schemas (`z.toJSONSchema()`) consumed by the isolated
 * offline Python training environment (`tools/training/`).
 */
export function exportTrainingSchemas(outDir: string = OUT_DIR): readonly string[] {
  mkdirSync(outDir, { recursive: true });
  const krecPath = resolve(outDir, 'krec-header.schema.json');
  const chunkPath = resolve(outDir, 'training-chunk-manifest.schema.json');

  writeFileSync(krecPath, JSON.stringify(z.toJSONSchema(KrecHeaderSchema), null, 2) + '\n');
  writeFileSync(chunkPath, JSON.stringify(z.toJSONSchema(TrainingChunkManifestSchema), null, 2) + '\n');
  return [krecPath, chunkPath];
}

if (import.meta.main) {
  const files = exportTrainingSchemas();
  console.log(`Exported ${files.length} Zod v4 JSON Schemas for tools/training/.`);
}
