import {test, before, after, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditMarket, auditStatus} from '../src/release/audit.js';
import {readReport, verifyReport} from '../src/release/replay.js';
import {sampleKey, loadTask, scenarioFingerprint} from '../src/release/task.js';
import {launchBrowser, executeSample} from '../src/lab/browser.js';

let directory;
const scenarios = [
  {
    name: 'resume-detail',
    orderCount: 64,
    sector: 'culture',
    actions: ['filter', 'detail'],
    latencyMs: 10,
    bandwidthKbps: 10000,
    samples: 2,
  },
  {
    name: 'resume-mobile',
    orderCount: 160,
    sector: 'industry',
    actions: ['filter'],
    viewport: {width: 390, height: 844},
    latencyMs: 25,
    bandwidthKbps: 4000,
    cpuRate: 2,
    samples: 1,
  },
];
// Two scenarios x (1 + 2) samples x 2 variants = 6 required samples.
const totalSamples = scenarios.reduce((sum, item) => sum + item.samples, 0) * 2;

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-test-'));
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

let counter = 0;
function freshDir() {
  return path.join(directory, 'case-' + (++counter));
}

test('a windowed audit stops after complete samples without forming a report', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 2});
  assert.equal(first.complete, false);
  assert.equal(first.executed.length, 2);
  assert.equal(first.reused.length, 0);
  assert.equal(first.status.completed.length, 2);
  assert.equal(first.status.pending.length, totalSamples - 2);
  // No formal report and no verdict while the sample set is incomplete.
  await assert.rejects(fs.readdir(path.join(first.taskDir, 'reports')), /ENOENT/);
  const entries = await fs.readdir(path.join(first.taskDir, 'samples'));
  assert.ok(entries.every(name => /\.json$/.test(name) && !name.startsWith('.')));
  const status = await auditStatus(first.taskDir);
  assert.equal(status.status.total, totalSamples);
  assert.equal(status.status.completed.length, 2);
  assert.equal(status.status.byScenario[0].completed, 2);
  assert.equal(status.status.byScenario[1].completed, 0);
});

test('resuming reuses valid evidence and never reloads those pages', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 3});
  const calls = [];
  const countingRunner = async (browser, root, scenario, sample) => {
    calls.push(sampleKey(path.basename(root), scenario.name, sample));
    return executeSample(browser, root, scenario, sample);
  };
  const second = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir, runner: countingRunner,
  });
  assert.equal(second.complete, true);
  assert.equal(second.executed.length, totalSamples - 3);
  assert.equal(second.reused.length, 3);
  // The browser was only driven for the three still-missing samples.
  assert.deepEqual(calls.sort(), second.executed.slice().sort());
  assert.equal(calls.length, totalSamples - 3);
  assert.ok(!calls.some(key => second.reused.includes(key)));
  const report = await readReport(path.join(second.location, 'report.json'));
  assert.equal(report.evidence.length, 2);
  assert.equal(report.evidence[0].measurements.length, 3);
  assert.equal(report.evidence[1].measurements.length, 3);
  verifyReport(report);
  // Reused measurements are byte-identical to the originally stored evidence.
  const stored = new Map();
  for (const file of await fs.readdir(path.join(first.taskDir, 'samples'))) {
    if (!file.endsWith('.json')) continue;
    stored.set(file.slice(0, -5), JSON.parse(
      await fs.readFile(path.join(first.taskDir, 'samples', file), 'utf8'),
    ));
  }
  for (const evidence of report.evidence) {
    for (const measurement of evidence.measurements) {
      const key = sampleKey(measurement.variant, measurement.scenario, measurement.sample);
      assert.deepEqual(measurement, stored.get(key));
    }
  }
});

test('a second resume does not double count any sample and stays idempotent', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 2});
  await auditMarket({scenarios, output: out, taskDir: first.taskDir});
  const calls = [];
  const countingRunner = async (browser, root, scenario, sample) => {
    calls.push(sampleKey(path.basename(root), scenario.name, sample));
    return executeSample(browser, root, scenario, sample);
  };
  const third = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir, runner: countingRunner,
  });
  assert.equal(third.complete, true);
  assert.equal(calls.length, 0);
  assert.equal(third.reused.length, totalSamples);
  for (const evidence of third.report.evidence) {
    const samples = evidence.measurements.map(item => item.sample);
    assert.equal(new Set(samples.map((s, i) =>
      evidence.measurements[i].scenario + ':' + s)).size, samples.length);
  }
});

test('an interruption while recording a sample leaves no partial evidence', async () => {
  const out = freshDir();
  const controller = new AbortController();
  let abortedKey = null;
  let started = 0;
  const abortingRunner = async (browser, root, scenario, sample) => {
    const key = sampleKey(path.basename(root), scenario.name, sample);
    started++;
    if (started === 5) {
      // Interrupt in the middle of recording the fifth sample; earlier ones
      // completed and were committed normally.
      abortedKey = key;
      controller.abort(new Error('simulated SIGTERM'));
      return new Promise(() => {});
    }
    return executeSample(browser, root, scenario, sample);
  };
  const first = await auditMarket({
    scenarios, output: out, maxSamples: 6, signal: controller.signal,
    runner: abortingRunner,
  });
  assert.equal(first.complete, false);
  assert.equal(first.executed.length, 4);
  assert.ok(abortedKey);
  const samplesDir = path.join(first.taskDir, 'samples');
  const files = await fs.readdir(samplesDir);
  assert.ok(!files.includes(abortedKey + '.json'), 'partial sample must not be committed');
  // The four completed samples are committed; the interrupted sample only
  // leaves an open claim, which is never a valid sample.
  const committed = files.filter(name => name.endsWith('.json') && !name.startsWith('.'));
  const claims = files.filter(name => name.startsWith('.claim.'));
  assert.equal(committed.length, 4);
  assert.ok(claims.length === 1 && claims[0].includes(abortedKey));
  // Resume with the real browser: remnants are swept and the missing round runs.
  const events = [];
  const second = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir,
    events: (name, payload) => events.push([name, payload]),
  });
  assert.equal(second.complete, true);
  assert.equal(second.executed.length, totalSamples - 4);
  assert.ok(events.some(([name]) => name === 'sweep'));
  assert.ok(events.some(([name, payload]) => name === 'sample-start' && payload.sample === abortedKey));
  const after = await fs.readdir(samplesDir);
  assert.equal(after.filter(name => name.endsWith('.json')).length, totalSamples);
  verifyReport(second.report);
  const interrupted = await fs.readdir(path.join(first.taskDir, 'interrupted'));
  assert.ok(interrupted.length >= 1, 'the abandoned claim is quarantined');
});

test('corrupted sample evidence is rejected on resume and recollected', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 2});
  const target = path.join(first.taskDir, 'samples', first.executed[0] + '.json');
  const measurement = JSON.parse(await fs.readFile(target, 'utf8'));
  measurement.grouped.startup.transferBytes += 1;
  await fs.writeFile(target, JSON.stringify(measurement));
  const events = [];
  const second = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir,
    events: (name, payload) => events.push([name, payload]),
  });
  assert.equal(second.complete, true);
  const quarantine = events.find(([name]) => name === 'quarantine');
  assert.ok(quarantine);
  assert.equal(quarantine[1].quarantined[0].key, first.executed[0]);
  assert.ok(second.executed.includes(first.executed[0]), 'invalid sample was recollected');
  verifyReport(second.report);
  const quarantineFiles = await fs.readdir(
    path.join(first.taskDir, 'interrupted', 'invalid'));
  assert.ok(quarantineFiles.some(name => name.startsWith(first.executed[0])));
});

test('only budgets changing rejudges completed evidence without new browser work', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out});
  assert.equal(first.complete, true);
  const calls = [];
  const countingRunner = async (browser, root, scenario, sample) => {
    calls.push(sampleKey(path.basename(root), scenario.name, sample));
    return executeSample(browser, root, scenario, sample);
  };
  const tightened = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir,
    budgets: {startupMs: 0, totalScriptBytes: 0}, runner: countingRunner,
  });
  assert.equal(calls.length, 0);
  assert.equal(tightened.reused.length, totalSamples);
  assert.equal(tightened.report.passed, false);
  assert.ok(tightened.report.results.every(result => !result.passed));
  // The stored task budgets now reflect the new judgement basis.
  const task = await loadTask(first.taskDir);
  assert.equal(task.budgets.startupMs, 0);
});

test('changed workload, variant set or browser identity cannot reuse old evidence', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 1});
  const changedWorkload = scenarios.map(item => ({...item, orderCount: item.orderCount + 40}));
  await assert.rejects(
    auditMarket({scenarios: changedWorkload, output: out, taskDir: first.taskDir}),
    /conditions .* differ/,
  );
  await assert.rejects(
    auditMarket({scenarios, output: out, taskDir: first.taskDir, variants: ['split']}),
    /variants differ/,
  );
  // Fingerprint truly follows the scenario definition, not just its name.
  assert.notEqual(
    scenarioFingerprint(scenarios),
    scenarioFingerprint(changedWorkload),
  );

  // Simulate a browser upgrade: recorded version changes invalidate samples.
  const task = await loadTask(first.taskDir);
  const previous = task.browser.version;
  task.browser = {version: previous + '-different', executablePath: task.browser.executablePath};
  await fs.writeFile(path.join(first.taskDir, 'task.json'), JSON.stringify(task, null, 2) + '\n');
  const events = [];
  const resumed = await auditMarket({
    scenarios, output: out, taskDir: first.taskDir,
    events: (name, payload) => events.push([name, payload]),
  });
  assert.equal(resumed.executed.length, totalSamples);
  assert.equal(resumed.reused.length, 0);
  const moved = await fs.readdir(path.join(first.taskDir, 'interrupted'));
  assert.ok(moved.some(name => name.startsWith('browser-')));
});

test('a changed release identity blocks silent reuse of earlier evidence', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 1});
  const manifestPath = path.join(first.taskDir, 'builds', 'single', 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  // A new release would carry a different content-addressed identity.
  const tampered = structuredClone(manifest);
  tampered.id = 'a'.repeat(64);
  await fs.writeFile(manifestPath, JSON.stringify(tampered, null, 2) + '\n');
  await assert.rejects(
    auditMarket({scenarios, output: out, taskDir: first.taskDir}),
    /manifest identity mismatch|release identity/,
  );
});

test('real Chromium history shows each reused sample carried full resource evidence', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 2});
  const second = await auditMarket({scenarios, output: out, taskDir: first.taskDir});
  const report = second.report;
  for (const evidence of report.evidence) {
    for (const measurement of evidence.measurements) {
      assert.ok(measurement.history.some(request =>
        request.path === '/api/orders' && request.status === 200));
      assert.ok(measurement.resources.length > 0);
      assert.equal(measurement.grouped.startup.cacheHits, 0);
      assert.ok(measurement.navigation.transferBytes > 0);
      assert.equal(measurement.browserVersion, report.results[0].scenarios[0].browserVersion);
    }
  }
  const result = verifyReport(report);
  assert.equal(result.length, 2);
  assert.ok(report.comparison);
});

test('single-variant resume still completes a formal verdict for one release', async () => {
  const out = freshDir();
  const first = await auditMarket({
    scenarios: scenarios.slice(0, 1), variants: ['split'], output: out, maxSamples: 1,
  });
  assert.equal(first.complete, false);
  const second = await auditMarket({
    scenarios: scenarios.slice(0, 1), variants: ['split'], output: out, taskDir: first.taskDir,
  });
  assert.equal(second.complete, true);
  assert.equal(second.report.evidence.length, 1);
  assert.equal(second.report.comparison, null);
  assert.equal(second.report.evidence[0].manifest.variant, 'split');
  verifyReport(second.report);
});

test('task store rejects unknown sample files and duplicate keys are impossible', async () => {
  const out = freshDir();
  const first = await auditMarket({scenarios, output: out, maxSamples: 1});
  const samplesDir = path.join(first.taskDir, 'samples');
  await fs.writeFile(path.join(samplesDir, 'split--nope--9.json'), '{}');
  const status = await auditStatus(first.taskDir);
  assert.equal(status.quarantined.length, 1);
  assert.equal(status.quarantined[0].key, 'split--nope--9');
  const remaining = await fs.readdir(samplesDir);
  assert.ok(!remaining.includes('split--nope--9.json'));
});

// Ensure the module loads a real browser for these tests rather than a stub.
test('launcher reaches the configured Chromium build', async () => {
  const browser = await launchBrowser();
  try {
    assert.match(browser.version(), /^\d+\.\d+\.\d+\.\d+$/);
  } finally {
    await browser.close();
  }
});
