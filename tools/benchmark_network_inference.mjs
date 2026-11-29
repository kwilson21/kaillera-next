import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium, webkit } from 'playwright';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    browser: { type: 'string', default: 'chromium' },
    cpu: { type: 'string', default: '1' },
  },
});
const cpuRate = Number(values.cpu);
if (
  positionals.length !== 2 ||
  !['chromium', 'webkit'].includes(values.browser) ||
  !Number.isFinite(cpuRate) ||
  cpuRate < 1 ||
  (values.browser !== 'chromium' && cpuRate !== 1)
) {
  throw new Error('Use models.json browser-cases.json [--browser chromium|webkit] [--cpu rate]');
}

const [artifactBytes, vectorBytes] = await Promise.all(positionals.map((file) => readFile(file)));
const artifact = JSON.parse(artifactBytes);
const vectors = JSON.parse(vectorBytes);
if (
  artifact.version !== 1 ||
  ![1, 2].includes(artifact.featureVersion) ||
  (vectors.featureVersion ?? 1) !== artifact.featureVersion ||
  vectors.version !== 1 ||
  vectors.datasetSha256 !== artifact.datasetSha256 ||
  !vectors.cases?.length
) {
  throw new Error('Expected matching version 1 model and browser-case artifacts');
}
const models = Object.fromEntries(['linear_int', 'neural_int'].map((name) => [name, artifact.models[name]]));
const browser = await (values.browser === 'chromium' ? chromium : webkit).launch();
try {
  const page = await browser.newPage();
  if (cpuRate > 1) {
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
  }
  const result = await page.evaluate(
    ({ models, cases, scale }) => {
      const dot = (weights, inputs) => {
        let score = 0;
        for (let column = 0; column < weights.length; column++) score += weights[column] * inputs[column];
        return score;
      };
      const denseScores = ({ hidden, outputs }, input) => {
        const biased = [...input, scale];
        const values = hidden.length
          ? [...hidden.map((row) => Math.max(0, Math.floor(dot(row, biased) / scale))), scale]
          : biased;
        return outputs.map((row) => dot(row, values));
      };
      const batches = 128;
      const iterations = 1024;
      const report = {};
      for (const [name, model] of Object.entries(models)) {
        const mismatches = cases.filter(({ input, scores }) => {
          const actual = denseScores(model, input);
          const expected = scores[name];
          return actual.length !== expected?.length || actual.some((value, index) => value !== expected[index]);
        }).length;
        let checksum = 0;
        const times = [];
        for (let batch = -16; batch < batches; batch++) {
          const start = performance.now();
          for (let index = 0; index < iterations; index++) {
            for (const score of denseScores(model, cases[index % cases.length].input)) checksum += score;
          }
          if (batch >= 0) times.push(((performance.now() - start) * 1000) / iterations);
        }
        times.sort((a, b) => a - b);
        report[name] = {
          mismatches,
          checksum,
          medianBatchMicrosPerInference: times[Math.ceil(batches * 0.5) - 1],
          p99BatchMicrosPerInference: times[Math.ceil(batches * 0.99) - 1],
        };
      }
      return { batches, iterationsPerBatch: iterations, models: report };
    },
    { models, cases: vectors.cases, scale: artifact.training.quantizationScale },
  );
  console.log(
    JSON.stringify(
      {
        version: 1,
        featureVersion: artifact.featureVersion,
        browser: values.browser,
        browserVersion: browser.version(),
        cpuRate,
        datasetSha256: artifact.datasetSha256,
        modelSha256: createHash('sha256').update(artifactBytes).digest('hex'),
        vectorsSha256: createHash('sha256').update(vectorBytes).digest('hex'),
        cases: vectors.cases.length,
        ...result,
      },
      null,
      2,
    ),
  );
  if (Object.values(result.models).some((model) => model.mismatches)) process.exitCode = 1;
} finally {
  await browser.close();
}
