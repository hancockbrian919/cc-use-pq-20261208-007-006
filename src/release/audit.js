import path from 'node:path';
import {promises as fs} from 'node:fs';
import {buildMarket, validateManifest} from '../build/artifacts.js';
import {launchBrowser, executeSample, chromiumPath} from '../lab/browser.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateBuild, compareReleases} from './budgets.js';
import {saveReport} from './report.js';
import {
  createTask, loadTask, resumeTask, persistTask, verifyBuildIdentity,
  invalidateForBrowser, writeClaim, commitSample, sweepInterrupted,
  collectSamples, buildPlan, planStatus, assertSampleIdentity,
  isAbortError, runWithSignal,
} from './task.js';

const allowedVariants = ['single', 'split'];

function normalizeVariants(variants = ['single', 'split']) {
  if (!variants.length || variants.length > 2 ||
      new Set(variants).size !== variants.length ||
      variants.some(variant => !allowedVariants.includes(variant))) {
    throw new Error('invalid audit variants');
  }
  return [...variants];
}

async function prepareBuilds(task) {
  const manifests = new Map();
  for (const variant of task.variants) {
    const root = path.join(task.dir, 'builds', variant);
    const manifest = await buildMarket(root, variant);
    verifyBuildIdentity(task, variant, manifest);
    manifests.set(variant, {root, manifest});
  }
  await persistTask(task);
  return manifests;
}

function emit(events, name, payload) {
  if (!events) return;
  const listeners = typeof events === 'function' ? [events] : events;
  for (const listener of listeners) {
    listener(name, payload);
  }
}

/**
 * Runs a resumable browser audit.
 *
 * Without `taskDir` a new task directory is created. Passing an existing
 * `taskDir` resumes: complete samples matching the release, browser and
 * scenario conditions are reused without launching another page load; only
 * samples lacking complete evidence are executed. A formal report is produced
 * only when every required sample exists.
 */
export async function auditMarket({
  scenarios,
  budgets,
  variants,
  output,
  taskDir,
  maxSamples,
  signal,
  runner = executeSample,
  events,
}) {
  variants = normalizeVariants(variants);
  scenarios = validateScenarios(scenarios);
  if (maxSamples !== undefined &&
      (!Number.isInteger(maxSamples) || maxSamples < 1)) {
    throw new Error('invalid sample window limit');
  }

  const browser = await launchBrowser();
  let task;
  let created = false;
  try {
    if (taskDir) {
      // Omit budgets when the caller did not pass any, so a resume keeps the
      // budgets recorded with the task; an explicit config rejudges evidence.
      task = await resumeTask(taskDir, {scenarios, variants, budgets});
      // A browser upgrade changes the actual operating condition: evidence
      // produced by the previous binary cannot silently count.
      await invalidateForBrowser(task, {
        version: browser.version(),
        executablePath: chromiumPath,
      });
      emit(events, 'resume', {taskDir: task.dir, task});
    } else {
      if (!output) throw new Error('output directory required for new tasks');
      task = await createTask({
        taskDir: path.join(output, 'task-' + new Date().toISOString().replace(/[:.]/g, '-') +
          '-' + Math.random().toString(36).slice(2, 8)),
        scenarios,
        variants,
        budgets: validateBudgets(budgets),
        browser: {
          version: browser.version(),
          executablePath: chromiumPath,
        },
      });
      created = true;
      emit(events, 'create', {taskDir: task.dir, task});
    }

    // Drop claims and partial staging writes left by any earlier interruption.
    const remnants = await sweepInterrupted(task);
    if (remnants.length) emit(events, 'sweep', {remnants});

    const manifests = await prepareBuilds(task);
    const plan = buildPlan(task.scenarios, task.variants);
    const {valid, quarantined} = await collectSamples(
      task, new Map([...manifests].map(([variant, item]) => [variant, item.manifest])),
    );
    if (quarantined.length) emit(events, 'quarantine', {quarantined});

    const executed = [];
    const reused = [];
    for (const item of plan) {
      if (valid.has(item.key)) {
        reused.push(item.key);
        emit(events, 'reuse', {sample: item.key});
        continue;
      }
      if (maxSamples !== undefined && executed.length >= maxSamples) continue;
      if (signal?.aborted) break;
      emit(events, 'sample-start', {sample: item.key, item});
      const claim = await writeClaim(task, item.key);
      let measurement;
      try {
        measurement = await runWithSignal(signal, () => runner(
          browser,
          manifests.get(item.variant).root,
          item.scenario,
          item.sample,
        ));
      } catch (error) {
        if (isAbortError(error)) {
          emit(events, 'abort', {sample: item.key});
          break;
        }
        await fs.rm(claim, {force: true});
        throw error;
      }
      assertSampleIdentity(measurement, item, task, manifests.get(item.variant).manifest);
      await commitSample(task, item.key, measurement);
      valid.set(item.key, measurement);
      executed.push(item.key);
      emit(events, 'sample-done', {sample: item.key});
    }

    const status = planStatus(task, plan, new Set(valid.keys()));
    const complete = status.pending.length === 0;
    if (!complete) {
      emit(events, 'incomplete', {status});
      return {
        complete: false,
        taskDir: task.dir,
        created,
        status,
        executed,
        reused,
      };
    }

    const results = task.variants.map(variant => {
      const manifest = manifests.get(variant).manifest;
      const measurements = plan
        .filter(item => item.variant === variant)
        .map(item => valid.get(item.key));
      return {manifest, measurements, result: evaluateBuild(
        manifest, task.scenarios, measurements, task.budgets,
      )};
    });
    const reportResults = results.map(item => item.result);
    const report = {
      schema: 1,
      createdAt: new Date().toISOString(),
      results: reportResults,
      evidence: results.map(item => ({
        manifest: item.manifest,
        measurements: item.measurements,
      })),
      comparison: reportResults.length === 2
        ? compareReleases(reportResults[0], reportResults[1])
        : null,
      passed: reportResults.every(result => result.passed),
    };
    const location = await saveReport(path.join(task.dir, 'reports'), report);
    emit(events, 'report', {location});
    return {
      complete: true,
      report,
      location,
      taskDir: task.dir,
      created,
      status,
      executed,
      reused,
    };
  } finally {
    await browser.close();
  }
}

export async function auditStatus(taskDir) {
  const task = await loadTask(taskDir);
  const plan = buildPlan(task.scenarios, task.variants);
  const manifests = new Map();
  for (const variant of task.variants) {
    const filename = path.join(task.dir, 'builds', variant, 'manifest.json');
    try {
      manifests.set(variant, validateManifest(
        JSON.parse(await fs.readFile(filename, 'utf8')),
      ));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const {valid, quarantined} = await collectSamples(task, manifests);
  return {
    task,
    status: planStatus(task, plan, new Set(valid.keys())),
    quarantined,
    hasAllBuilds: task.variants.every(variant => task.builds[variant] !== null),
  };
}
