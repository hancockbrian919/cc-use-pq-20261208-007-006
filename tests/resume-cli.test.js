import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
let directory;

const scenario = {
  name: 'subprocess-tiny',
  orderCount: 40,
  sector: 'commerce',
  actions: ['filter'],
  samples: 3,
};

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-cli-test-'));
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

function runCli(args) {
  const child = spawn(process.execPath, [cli, ...args], {cwd: directory});
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const done = new Promise(resolve => {
    child.on('exit', (code, signal) => resolve({code, signal, output}));
  });
  return {child, done, get output() { return output; }};
}

function waitFor(run, text, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (run.output.includes(text)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for: ' + text + '\noutput:\n' + run.output));
      }
    }, 100);
  });
}

test('real audit process can be terminated and resumed from the same task directory', async () => {
  const configPath = path.join(directory, 'tiny.json');
  await fs.writeFile(configPath, JSON.stringify({scenarios: [scenario]}));
  const output = path.join(directory, 'reports');

  // Window one finishes after a complete sample and exits 0 without a report.
  const first = runCli(['audit', '--config', configPath, '--output', output, '--limit', '1']);
  const windowOne = await first.done;
  assert.equal(windowOne.code, 0);
  assert.match(windowOne.output, /Audit incomplete/);
  const taskDir = windowOne.output.match(/Audit task: (.+)/)[1].trim();

  // Start a full continuation and terminate it with SIGTERM mid-run.
  const second = runCli(['audit', '--task', taskDir, '--config', configPath]);
  await waitFor(second, 'Running sample:');
  second.child.kill('SIGTERM');
  const killed = await second.done;
  assert.equal(killed.code, 130);
  assert.match(killed.output, /Interrupted while recording/);

  // The interrupted round left a claim but no committed sample.
  const sampleFiles = await fs.readdir(path.join(taskDir, 'samples'));
  assert.equal(sampleFiles.filter(name => name.endsWith('.json') && !name.startsWith('.')).length, 1);
  assert.ok(sampleFiles.some(name => name.startsWith('.claim.')));

  // A fresh process resumes, reuses the valid sample and finishes the task.
  const third = runCli(['audit', '--task', taskDir, '--config', configPath]);
  const completed = await third.done;
  assert.equal(completed.code, 0);
  assert.match(completed.output, /Reuse completed sample/);
  assert.match(completed.output, /Report saved to/);
  const reused = completed.output.match(/Reuse completed sample/g) ?? [];
  assert.ok(reused.length >= 1, 'valid evidence was not reloaded in the browser');

  const finalSamples = (await fs.readdir(path.join(taskDir, 'samples')))
    .filter(name => name.endsWith('.json') && !name.startsWith('.'));
  // Two variants x three samples.
  assert.equal(finalSamples.length, 6);
  const reports = await fs.readdir(path.join(taskDir, 'reports'));
  assert.equal(reports.length, 1);
  const report = JSON.parse(await fs.readFile(
    path.join(taskDir, 'reports', reports[0], 'report.json'), 'utf8'));
  assert.equal(report.evidence[0].measurements.length, 3);
  assert.equal(report.passed, true);

  // The status command reads the same durable task state.
  const status = runCli(['status', '--task', taskDir]);
  const statusResult = await status.done;
  assert.equal(statusResult.code, 0);
  assert.match(statusResult.output, /6\/6 sample rounds complete/);
});
