// Exercise an actual installed portable run killed while its own verification
// container is running. The SQLite access here is read-only trial observation.
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { projectContext } from '../../src/application/project.mjs';
import { SqliteDatabase, SqliteStateStore } from '../../src/runtime/index.mjs';

const [entry, cwd, home, taskId, credentialFile, records] = process.argv.slice(2);
if (!records) throw new Error('Specify entry, source directory, local data directory, task ID, credentials file and record directory');
const env = { ...process.env, CCCP_HOME: home };
const prefix = [`--env-file=${credentialFile}`, entry];
const exec = promisify(execFile);
const context = await projectContext({ cwd, home, config: false });
const path = context.registration.layout.runtime;
async function snapshot() {
  const db = await SqliteDatabase.open({ path, readOnly: true });
  try { return (await new SqliteStateStore({ database: db }).recover(taskId)).data; }
  finally { db.close(); }
}
async function inspectContainer(identity) {
  try {
    const { stdout } = await exec('docker', ['--context', 'desktop-linux', 'container', 'inspect', `cccp-${identity}`], { windowsHide: true, timeout: 7000 });
    const [container] = JSON.parse(stdout);
    if (container.Config.Labels?.['org.cccp.execution'] !== identity) throw new Error('Container identity mismatch');
    return { running: container.State.Running, id: container.Id };
  } catch (error) {
    if (/No such (container|object)/i.test(error.stderr ?? '')) return null;
    throw error;
  }
}
const child = spawn(process.execPath, [...prefix, 'run', taskId], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '', err = '';
child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
const closed = once(child, 'close');
let active, before, container;
try {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
    if (out.includes('在只读容器中执行')) {
      before = await snapshot();
      active = before.operations.find(operation => operation.phase === 'RUNNING' && operation.operation_id === 'verify-1');
      if (active?.execution_binding?.identity) {
        container = await inspectContainer(active.execution_binding.identity);
        if (container?.running) break;
      }
    }
    await delay(350);
  }
  if (!active || !container?.running) throw new Error('Did not observe the task verification container running');
  child.kill('SIGKILL');
  await closed;
  await writeFile(join(records, 'node-interrupt-killed-run.txt'), out + '\n' + err);
  const orphan = await inspectContainer(active.execution_binding.identity);
  console.log(JSON.stringify({ taskId, activeAttempt: active.attempt_id, containerId: container.id, runningAfterHostExit: orphan?.running ?? false }));
  const recovered = await exec(process.execPath, [...prefix, 'recover', taskId], { cwd, env, windowsHide: true, timeout: 90000 });
  await writeFile(join(records, 'node-interrupt-recover.txt'), recovered.stdout + '\n' + recovered.stderr);
  const after = await snapshot();
  const stopped = await inspectContainer(active.execution_binding.identity);
  const attempt = after.operations.find(operation => operation.attempt_id === active.attempt_id);
  const result = { taskId, state: after.snapshot.state, activeAttempt: active.attempt_id, outcome: attempt.outcome,
    reconciliation: attempt.reconciliation, priorModelRuns: before.agent_runs.length, finalModelRuns: after.agent_runs.length,
    priorAttempts: before.operations.length, finalAttempts: after.operations.length, oldContainerStopped: !stopped?.running };
  await writeFile(join(records, 'node-interrupt-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  if (after.snapshot.state !== 'BLOCKED' || attempt.outcome !== 'EFFECT_UNKNOWN' || !attempt.reconciliation?.stopped
      || stopped?.running || before.agent_runs.length !== after.agent_runs.length || before.operations.length !== after.operations.length) {
    throw new Error('Recovery did not meet the expected no-replay conditions');
  }
} finally {
  if (child.exitCode === null && !child.signalCode) {
    child.kill('SIGKILL');
    await closed;
  }
}
