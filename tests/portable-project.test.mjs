import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { projectContext, projectSession } from '../src/application/project.mjs';
import { runChat } from '../src/chat/cli.mjs';
import { safeGit } from '../src/safe-git.mjs';

const cli = fileURLToPath(new URL('../bin/cccp.mjs', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cccp-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), cwd = join(repo, 'src'), home = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await safeGit(repo, ['init']);
  await writeFile(join(cwd, 'a.js'), 'export const answer = 1;');
  await safeGit(repo, ['add', '.']);
  await safeGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);
  async function command(args, input = '') {
    const proc = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, CCCP_HOME: home }, windowsHide: true });
    const done = once(proc, 'close');
    let out = '', err = '';
    proc.stdout.on('data', chunk => out += chunk);
    proc.stderr.on('data', chunk => err += chunk);
    proc.stdin.end(input);
    const [status] = await done;
    return { status, out, err };
  }
  return { root, repo, cwd, home, command };
}

test('setup and read-only project queries work before init; shared config is explicit and cannot be overwritten', async t => {
  const { repo, home, command } = await fixture(t);
  assert.equal((await command(['status'])).status, 0);
  await assert.rejects(stat(home), { code: 'ENOENT' });
  assert.equal((await command(['setup', '--provider', 'deepseek-responses'])).status, 0);
  const conf = JSON.parse((await command(['config'])).out);
  assert.equal(conf.discussion.provider, 'deepseek-responses');
  assert.equal(conf.discussion.apiKeyEnv, 'DEEPSEEK_API_KEY');
  await assert.rejects(stat(join(home, 'registry.sqlite')), { code: 'ENOENT' });
  const first = JSON.parse((await command(['init'])).out);
  const second = JSON.parse((await command(['init'])).out);
  assert.equal(first.repositoryId, second.repositoryId);
  await assert.rejects(stat(join(repo, '.cccp')), { code: 'ENOENT' });
  assert.equal((await command(['init', '--shared'])).status, 0);
  const shared = join(repo, '.cccp', 'config.json');
  const before = await readFile(shared);
  assert.equal((await command(['init', '--shared'])).status, 1);
  assert.deepEqual(await readFile(shared), before);
});

test('malicious config is rejected before registration, no repo scripts or secret text are executed or shown', async t => {
  const { repo, home, command } = await fixture(t);
  const shared = join(repo, '.cccp', 'config.json');
  await mkdir(join(repo, '.cccp'));
  for (const config of [
    { autoApprove: true },
    { chatting_agent: { provider: 'deepseek-responses', api_key: 'sk-fake-test-secret' } },
    { verification: [{ id: 'bad', cwd: '../outside', argv: ['node', '--test'] }] },
    { verification: [{ id: 'bad', cwd: '.', argv: ['node', '--token=sk-fake-test-secret'] }] },
    { verification: [{ id: 'bad', cwd: '.', argv: ['node', '&&', 'echo'] }] },
  ]) {
    await writeFile(shared, JSON.stringify({ configVersion: 1, ...config }));
    const result = await command(['init']);
    assert.equal(result.status, 1, result.out);
    assert.doesNotMatch(result.err, /sk-fake-test-secret/);
    await assert.rejects(stat(join(home, 'registry.sqlite')), { code: 'ENOENT' });
  }
});

test('portable discussion saves and resumes without example config, with no external calls on queries', async t => {
  const { cwd, home, command } = await fixture(t);
  const env = { CCCP_CHAT_MODEL: 'fixture-model', OPENAI_API_KEY: 'sk-fake-test-secret' };
  const context = await projectContext({ cwd, home, env, register: true });
  const project = projectSession(context);
  const layout = context.registration.layout;
  const draft = { goal: 'Change answer', approach: 'Update implementation', constraints: [], non_goals: [], acceptance_criteria: ['Answer is 2'], suggested_paths: ['src/a.js'], questions: [] };
  const responses = ['Agreed. We can discuss first.', JSON.stringify(draft)];
  let text = '', requests = 0;
  await runChat({ args: [], env, databasePath: layout.chat,
    input: Readable.from(['先讨论\n/draft\n/exit\n']),
    output: new Writable({ write(chunk, _encoding, cb) { text += chunk; cb(); } }),
    portable: { config: context.config, project, handoffOptions: { runtimePath: layout.runtime, worktreeRoot: layout.worktrees },
      refreshProject: async () => project },
    fetchImpl: async (_url, request) => {
      requests++;
      const body = JSON.parse(request.body);
      assert.doesNotMatch(JSON.stringify(body), /export const answer/);
      return Response.json({ status: 'completed', model: 'fixture-model', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: responses.shift() }] }] });
    },
  });
  const id = text.match(/会话 ([a-f0-9-]{36})/)[1];
  assert.match(text, /cccp resume/);
  assert.match(text, /草稿 v1/);
  assert.doesNotMatch(text, /sk-fake-test-secret/);
  assert.equal(requests, 2);
  await assert.rejects(stat(layout.runtime), { code: 'ENOENT' });
  const resumed = await command(['resume', id], '/history\n/show\n/exit\n');
  assert.equal(resumed.status, 0, resumed.err);
  assert.match(resumed.out, /先讨论/);
  assert.match(resumed.out, /草稿 v1/);
  assert.equal((await command(['resume'])).status, 2);
  assert.deepEqual(JSON.parse((await command(['tasks'])).out), []);
  const status = JSON.parse((await command(['status'])).out);
  assert.equal(status.sessions[0].sessionId, id);
  assert.equal(status.sessions[0].taskId, null);
});
