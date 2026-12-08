import {promises as fs} from 'node:fs';
import {parseArgs} from 'node:util';
import {auditMarket, auditStatus} from './release/audit.js';
import {buildMarket, buildSummary} from './build/artifacts.js';
import {serveBuild} from './lab/server.js';
import {defaultScenarios, validateScenario} from './lab/scenarios.js';
import {formatReport} from './release/report.js';
import {readReport, reevaluateReport} from './release/replay.js';

const {positionals, values} = parseArgs({
  allowPositionals: true,
  options: {
    variant: {type: 'string'},
    output: {type: 'string'},
    config: {type: 'string'},
    build: {type: 'string'},
    report: {type: 'string'},
    task: {type: 'string'},
    limit: {type: 'string'},
  },
});

async function readConfig(configPath) {
  return configPath ? JSON.parse(await fs.readFile(configPath, 'utf8')) : {};
}

function printEvent(name, payload) {
  if (name === 'create' || name === 'resume') {
    console.log('Audit task: ' + payload.taskDir);
  } else if (name === 'sweep') {
    for (const remnant of payload.remnants) console.log('Discarded interrupted remnant: ' + remnant);
  } else if (name === 'quarantine') {
    for (const item of payload.quarantined) {
      console.log('Quarantined invalid sample ' + item.key + ': ' + item.reason);
    }
  } else if (name === 'reuse') {
    console.log('Reuse completed sample: ' + payload.sample);
  } else if (name === 'sample-start') {
    console.log('Running sample: ' + payload.sample);
  } else if (name === 'sample-done') {
    console.log('Completed sample: ' + payload.sample);
  } else if (name === 'abort') {
    console.log('Interrupted while recording sample: ' + payload.sample);
  }
}

function printStatus(result) {
  const {status} = result;
  for (const row of status.byScenario) {
    console.log('Scenario ' + row.scenario + ': ' + row.completed + '/' + row.required + ' sample rounds complete');
  }
  if (status.pending.length) {
    console.log('Pending samples: ' + status.pending.map(item => item.key).join(', '));
  }
}

async function run() {
  const [command] = positionals;
  if (positionals.length !== 1) throw new Error('expected build, serve, audit, status or review');
  if (command === 'build') {
    const variant = values.variant ?? 'split';
    const manifest = await buildMarket(values.output ?? 'dist/' + variant, variant);
    console.log(JSON.stringify(buildSummary(manifest), null, 2));
  } else if (command === 'serve') {
    const root = values.build ?? 'dist/split';
    const server = await serveBuild(root, validateScenario(defaultScenarios[0]));
    console.log(server.origin);
    const shutdown = async () => { await server.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } else if (command === 'audit') {
    const config = await readConfig(values.config);
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer');
    }
    const controller = new AbortController();
    let signaled = false;
    const onSignal = signal => {
      signaled = true;
      console.log('Received ' + signal + ', finishing the current sample handling and stopping...');
      controller.abort(signal);
    };
    process.once('SIGINT', () => onSignal('SIGINT'));
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    const result = await auditMarket({
      scenarios: config.scenarios ?? defaultScenarios,
      budgets: config.budgets,
      variants: values.variant ? [values.variant] : undefined,
      output: values.output ?? 'reports',
      taskDir: values.task,
      maxSamples: limit,
      signal: controller.signal,
      events: printEvent,
    });
    if (!result.complete) {
      printStatus(result);
      console.log('Audit incomplete. Resume with: node src/cli.js audit --task ' + result.taskDir +
        (values.config ? ' --config ' + values.config : '') +
        (values.variant ? ' --variant ' + values.variant : ''));
      if (signaled) process.exitCode = 130;
      return;
    }
    printStatus(result);
    console.log(formatReport(result.report));
    console.log('Report saved to ' + result.location);
    if (!result.report.passed) process.exitCode = 2;
  } else if (command === 'status') {
    if (!values.task) throw new Error('--task path required');
    const result = await auditStatus(values.task);
    console.log('Audit task: ' + result.task.dir);
    console.log('Chromium: ' + result.task.browser.version);
    console.log('Builds: ' + result.task.variants
      .map(variant => variant + '=' + (result.task.builds[variant] ?? 'pending')).join(', '));
    printStatus(result);
    for (const item of result.quarantined) {
      console.log('Quarantined sample ' + item.key + ': ' + item.reason);
    }
  } else if (command === 'review') {
    if (!values.report) throw new Error('report path required');
    const stored = await readReport(values.report);
    const config = values.config ? JSON.parse(await fs.readFile(values.config, 'utf8')) : null;
    const result = config ? reevaluateReport(stored, config.budgets) : stored;
    console.log(formatReport(result));
    if (!result.passed) process.exitCode = 2;
  } else {
    throw new Error('unknown command ' + command);
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
