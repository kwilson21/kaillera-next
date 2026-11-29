import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { transform } from 'esbuild';
import { chromium, webkit } from 'playwright';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    browser: { type: 'string', default: 'chromium' },
    cpu: { type: 'string', default: '1' },
    heap: { type: 'boolean', default: false },
  },
});
const cpuRate = Number(values.cpu);
if (
  positionals.length !== 2 ||
  !['chromium', 'webkit'].includes(values.browser) ||
  !Number.isFinite(cpuRate) ||
  cpuRate < 1 ||
  (values.browser !== 'chromium' && (cpuRate !== 1 || values.heap))
) {
  throw new Error('Use models.json browser-cases.json [--browser chromium|webkit] [--cpu rate] [--heap]');
}

async function retainedModelHeap(browser, model) {
  const copies = 4096;
  const repeats = 5;
  const encoded = JSON.stringify(model);
  const samples = [];
  for (let trial = 0; trial < repeats; trial++) {
    const page = await browser.newPage();
    try {
      const cdp = await page.context().newCDPSession(page);
      const heapBytes = async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        return (await cdp.send('Runtime.getHeapUsage')).usedSize;
      };
      await page.evaluate(
        ({ copies, encoded }) => {
          // Allocate the holder and warm up parsing before measuring the baseline.
          globalThis.modelCopies = Array.from({ length: copies }, () => null);
          for (let count = 0; count < 64; count++) JSON.parse(encoded);
        },
        { copies, encoded },
      );
      const first = await heapBytes();
      const baseline = await heapBytes();
      await page.evaluate((encoded) => {
        const models = globalThis.modelCopies;
        for (let index = 0; index < models.length; index++) models[index] = JSON.parse(encoded);
      }, encoded);
      const loaded = await heapBytes();
      await page.evaluate(() => globalThis.modelCopies.fill(null).length);
      const released = await heapBytes();
      samples.push({
        baselineDriftBytesPerCopy: (baseline - first) / copies,
        retainedBytesPerCopy: (loaded - released) / copies,
        releaseDriftBytesPerCopy: (released - baseline) / copies,
      });
    } finally {
      await page.close();
    }
  }
  return { copiesPerTrial: copies, samples };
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
  if (vectors.statistical) {
    const { version, cases, minCompleteCadence } = vectors.statistical;
    if (
      version !== 1 ||
      !cases?.length ||
      !Number.isFinite(minCompleteCadence) ||
      minCompleteCadence <= 0 ||
      minCompleteCadence > 60
    ) {
      throw new Error('Expected version 1 statistical browser cases');
    }
    const source = await readFile(new URL('../web/src/play/network-quality.ts', import.meta.url), 'utf8');
    const { code } = await transform(source, { loader: 'ts', format: 'iife', globalName: 'networkQuality' });
    await page.addScriptTag({ content: code });
    result.statistical = await page.evaluate(
      ({ cases, minCompleteCadence, batches, iterations }) => {
        const classify = window.networkQuality.classifyNetworkQuality;
        const measurement = {};
        for (const policy of ['deadline', 'pacing']) {
          const mismatches = cases.filter(
            ({ observation, expected }) => classify(observation, policy, minCompleteCadence) !== expected[policy],
          ).length;
          const times = [];
          let graded = 0;
          for (let batch = -16; batch < batches; batch++) {
            const start = performance.now();
            for (let index = 0; index < iterations; index++) {
              const { observation } = cases[index % cases.length];
              graded += Number(classify(observation, policy, minCompleteCadence) !== null);
            }
            if (batch >= 0) times.push(((performance.now() - start) * 1000) / iterations);
          }
          times.sort((a, b) => a - b);
          measurement[policy] = {
            mismatches,
            graded,
            p99BatchMicrosPerInference: times[Math.ceil(times.length * 0.99) - 1],
          };
        }
        return measurement;
      },
      { cases, minCompleteCadence, batches: result.batches, iterations: result.iterationsPerBatch },
    );
    result.statisticalCases = vectors.statistical.cases.length;
    result.statisticalSourceSha256 = createHash('sha256').update(source).digest('hex');
  }
  if (values.heap) {
    await page.close();
    result.retainedModelHeap = {};
    for (const [name, model] of Object.entries(artifact.models)) {
      if (Object.keys(model).length) result.retainedModelHeap[name] = await retainedModelHeap(browser, model);
    }
  }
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
  if ([...Object.values(result.models), ...Object.values(result.statistical ?? {})].some((model) => model.mismatches)) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
