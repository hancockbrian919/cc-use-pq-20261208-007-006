import path from 'node:path';
import {promises as fs} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {hash, validateManifest} from '../build/artifacts.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets} from './budgets.js';
import {validateMeasurementEvidence} from './replay.js';

export const TASK_FILE = 'task.json';

export function scenarioFingerprint(scenarios) {
  return hash(JSON.stringify(scenarios.map(scenario => ({...scenario}))));
}

export function sampleKey(variant, scenarioName, sample) {
  return variant + '--' + scenarioName + '--' + sample;
}

export function parseSampleKey(key) {
  const match = /^([a-z]+)--([a-z][a-z0-9-]{0,49})--(\d+)$/.exec(key);
  if (!match) throw new Error('invalid sample key ' + key);
  return {variant: match[1], scenario: match[2], sample: Number(match[3])};
}

async function writeJsonAtomic(filename, value) {
  const temp = filename + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
  await fs.rename(temp, filename);
}

async function uniqueDestination(directory, name) {
  let candidate = path.join(directory, name);
  let counter = 1;
  while (true) {
    try {
      await fs.access(candidate);
      candidate = path.join(directory, name + '.' + counter);
      counter++;
    } catch {
      return candidate;
    }
  }
}

export async function createTask({taskDir, scenarios, variants, budgets, browser}) {
  const normalized = validateScenarios(scenarios);
  const limits = validateBudgets(budgets);
  await fs.mkdir(path.join(taskDir, 'samples'), {recursive: true});
  await fs.mkdir(path.join(taskDir, 'interrupted'), {recursive: true});
  const task = {
    schema: 1,
    taskId: randomUUID(),
    createdAt: new Date().toISOString(),
    scenarioFingerprint: scenarioFingerprint(normalized),
    scenarios: normalized,
    variants: [...variants],
    budgets: limits,
    browser: {
      version: browser.version,
      executablePath: browser.executablePath,
    },
    builds: Object.fromEntries(variants.map(variant => [variant, null])),
  };
  task.dir = path.resolve(taskDir);
  await writeJsonAtomic(path.join(task.dir, TASK_FILE), task);
  return task;
}

export async function loadTask(taskDir) {
  const dir = path.resolve(taskDir);
  const task = JSON.parse(await fs.readFile(path.join(dir, TASK_FILE), 'utf8'));
  if (task.schema !== 1 || !Array.isArray(task.variants) ||
      !Array.isArray(task.scenarios) || typeof task.scenarioFingerprint !== 'string' ||
      !task.browser || typeof task.browser.version !== 'string' ||
      typeof task.builds !== 'object' || task.builds === null) {
    throw new Error('invalid audit task');
  }
  task.scenarios = validateScenarios(task.scenarios);
  task.budgets = validateBudgets(task.budgets);
  if (scenarioFingerprint(task.scenarios) !== task.scenarioFingerprint) {
    throw new Error('corrupt audit task: scenario fingerprint mismatch');
  }
  task.dir = dir;
  return task;
}

export async function resumeTask(taskDir, {scenarios, variants, budgets}) {
  const task = await loadTask(taskDir);
  const normalized = validateScenarios(scenarios);
  if (scenarioFingerprint(normalized) !== task.scenarioFingerprint) {
    throw new Error('audit task conditions (scenario workload) differ; start a new audit task instead');
  }
  if (JSON.stringify(variants) !== JSON.stringify(task.variants)) {
    throw new Error('audit task variants differ; start a new audit task instead');
  }
  if (budgets !== undefined) {
    task.budgets = validateBudgets(budgets);
    await persistTask(task);
  }
  return task;
}

export async function persistTask(task) {
  const {dir, ...stored} = task;
  await writeJsonAtomic(path.join(dir, TASK_FILE), stored);
}

export function verifyBuildIdentity(task, variant, manifest) {
  validateManifest(manifest);
  const stored = task.builds[variant];
  if (stored !== null && stored !== manifest.id) {
    throw new Error('release identity for variant ' + variant +
      ' changed since the task started (' + stored + ' -> ' + manifest.id +
      '); previous evidence cannot be reused, start a new audit task');
  }
  task.builds[variant] = manifest.id;
}

export async function invalidateForBrowser(task, browser) {
  if (task.browser.version === browser.version) return false;
  const samples = path.join(task.dir, 'samples');
  const quarantine = path.join(task.dir, 'interrupted', 'browser-' + task.browser.version);
  await fs.mkdir(quarantine, {recursive: true});
  const entries = await fs.readdir(samples);
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.')) continue;
    await fs.rename(path.join(samples, entry), await uniqueDestination(quarantine, entry));
  }
  task.browser = {version: browser.version, executablePath: browser.executablePath};
  await persistTask(task);
  return true;
}

// Claims and staging files are written with unique names; only a fully
// validated sample renamed into its final key can ever be counted.
export function sampleFile(task, key) {
  return path.join(task.dir, 'samples', key + '.json');
}

export async function writeClaim(task, key) {
  const claim = path.join(task.dir, 'samples', '.claim.' + key + '.' + randomUUID() + '.json');
  await fs.writeFile(claim, JSON.stringify({
    key,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }) + '\n', {flag: 'wx'});
  return claim;
}

export async function commitSample(task, key, measurement) {
  const samples = path.join(task.dir, 'samples');
  const stage = path.join(samples, '.stage.' + key + '.' + randomUUID() + '.tmp');
  await fs.writeFile(stage, JSON.stringify(measurement, null, 2) + '\n', {flag: 'wx'});
  await fs.rename(stage, await sampleFile(task, key));
  const entries = await fs.readdir(samples);
  await Promise.all(entries
    .filter(entry => entry.startsWith('.claim.' + key + '.'))
    .map(entry => fs.rm(path.join(samples, entry), {force: true})));
}

// Remnants of an interrupted run (open claims, partial staging writes) are
// moved aside, never treated as legitimate samples.
export async function sweepInterrupted(task) {
  const samples = path.join(task.dir, 'samples');
  const quarantine = path.join(task.dir, 'interrupted');
  await fs.mkdir(quarantine, {recursive: true});
  const entries = await fs.readdir(samples);
  const moved = [];
  for (const entry of entries) {
    if (!entry.startsWith('.')) continue;
    const destination = await uniqueDestination(quarantine, entry);
    await fs.rename(path.join(samples, entry), destination);
    moved.push(destination);
  }
  return moved;
}

export function assertSampleIdentity(measurement, item, task, manifest) {
  if (measurement.variant !== item.variant ||
      measurement.scenario !== item.scenario.name ||
      measurement.sample !== item.sample ||
      measurement.buildId !== manifest.id ||
      measurement.browserVersion !== task.browser.version) {
    throw new Error('runner produced a sample with mismatched identity');
  }
}

export async function collectSamples(task, manifests) {
  const samples = path.join(task.dir, 'samples');
  const quarantine = path.join(task.dir, 'interrupted', 'invalid');
  const valid = new Map();
  const quarantined = [];
  let entries;
  try {
    entries = await fs.readdir(samples);
  } catch {
    return {valid, quarantined};
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.')) continue;
    const key = entry.slice(0, -'.json'.length);
    const filename = path.join(samples, entry);
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(filename, 'utf8'));
      const identity = parseSampleKey(key);
      const scenario = task.scenarios.find(item => item.name === identity.scenario);
      if (!scenario || identity.sample < 1 || identity.sample > scenario.samples ||
          !task.variants.includes(identity.variant)) {
        throw new Error('sample outside task scope');
      }
      const manifest = manifests.get(identity.variant);
      if (!manifest) throw new Error('build manifest unavailable for variant ' + identity.variant);
      if (parsed.variant !== identity.variant || parsed.scenario !== identity.scenario ||
          parsed.sample !== identity.sample || parsed.buildId !== manifest.id ||
          parsed.browserVersion !== task.browser.version) {
        throw new Error('sample identity does not match current task conditions');
      }
      validateMeasurementEvidence(parsed, scenario, manifest);
      valid.set(key, parsed);
    } catch (error) {
      await fs.mkdir(quarantine, {recursive: true});
      const destination = await uniqueDestination(quarantine, entry);
      await fs.rename(filename, destination);
      quarantined.push({key, destination, reason: error.message});
    }
  }
  return {valid, quarantined};
}

export function buildPlan(scenarios, variants) {
  const plan = [];
  for (const scenario of scenarios) {
    for (let sample = 1; sample <= scenario.samples; sample++) {
      for (const variant of variants) {
        plan.push({
          key: sampleKey(variant, scenario.name, sample),
          variant,
          scenario,
          sample,
        });
      }
    }
  }
  return plan;
}

export function planStatus(task, plan, validKeys) {
  const completed = [];
  const pending = [];
  for (const item of plan) {
    if (validKeys.has(item.key)) completed.push(item);
    else pending.push(item);
  }
  const byScenario = task.scenarios.map(scenario => {
    const keys = plan.filter(item => item.scenario.name === scenario.name);
    return {
      scenario: scenario.name,
      required: keys.length,
      completed: keys.filter(item => validKeys.has(item.key)).length,
    };
  });
  return {total: plan.length, completed, pending, byScenario};
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

export function abortReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    reason.name = 'AbortError';
    return reason;
  }
  const error = new Error('audit aborted');
  error.name = 'AbortError';
  return error;
}

export async function runWithSignal(signal, work) {
  if (!signal) return work();
  if (signal.aborted) throw abortReason(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, {once: true});
    work().then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
