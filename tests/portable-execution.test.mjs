import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { safeGit } from '../src/safe-git.mjs';
import { projectContext, projectSession, taskService } from '../src/application/project.mjs';
import { openSessionStore } from '../src/chat/session-store.mjs';
import { requirements } from '../src/decision.mjs';

const image = process.env.CCCP_DOCKER_IMAGE || 'node@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81';
const oldSource = "import { pad } from './pad.mjs';\nexport function format(n) { if (n < 0) throw new Error('negative'); return Math.floor(n / 60) + ':' + n % 60; }\n";
const newSource = "import { pad } from './pad.mjs';\nexport function format(n) { if (n < 0) throw new Error('negative'); return pad(Math.floor(n / 60)) + ':' + pad(n % 60); }\n";
const tests = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { format } from '../src/format.mjs';\n"
  + "test('format boundaries', () => { for (const [n, expected] of [[0,'00:00'],[59,'00:59'],[60,'01:00'],[65,'01:05']]) assert.equal(format(n), expected); assert.throws(() => format(-1), /negative/); });\n"
  + "console.log('Authorization: Bearer sk-fake-export-secret');\n";
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/cccp.mjs', import.meta.url));

test('portable non-demo workflow uses actual Docker evidence and rejects drift (model responses are fixtures)',
  { skip: process.env.CCCP_DOCKER_TESTS !== '1', timeout: 120000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cccp-external-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repository = join(root, 'repo'), home = join(root, 'local');
    await mkdir(join(repository, 'src'), { recursive: true });
    await mkdir(join(repository, 'tests'));
    await mkdir(join(home));
    await writeFile(join(repository, 'src/format.mjs'), oldSource);
    await writeFile(join(repository, 'src/pad.mjs'), 'export const pad = n => String(n).padStart(2, "0");\n');
    await writeFile(join(repository, 'package.json'), '{"type":"module"}\n');
    await writeFile(join(repository, 'tests/format.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { format } from '../src/format.mjs';\ntest('negative', () => assert.throws(() => format(-1)));\n");
    const candidate = { id: 'node-unit', cwd: '.', argv: ['node', '--test'] };
    await writeFile(join(home, 'config.json'), JSON.stringify({ configVersion: 1,
      execution: { image },
      bindings: [{ ...candidate, containerArgv: ['/usr/local/bin/node', '--test'], paths: ['src', 'tests'] }],
    }));
    await safeGit(repository, ['init']);
    await safeGit(repository, ['add', '.']);
    await safeGit(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base']);
    await writeFile(join(repository, 'src/pad.mjs'), 'unrelated staged');
    await safeGit(repository, ['add', 'src/pad.mjs']);
    await writeFile(join(repository, 'src/pad.mjs'), 'unrelated unstaged');
    await writeFile(join(repository, 'scratch.txt'), 'untracked');
    const priorIndex = await readFile(join(repository, '.git/index'));
    const gitStatus = async () => (await safeGit(repository, ['status', '--porcelain=v1', '-z'], { readOnly: true })).stdout;
    const priorStatus = await gitStatus();
    const env = { DEEPSEEK_API_KEY: 'sk-fake-test-key' };
    const context = await projectContext({ cwd: repository, home, env, register: true });
    assert.deepEqual(context.config.project.verification, [candidate]);
    const project = projectSession(context), service = taskService(context);
    const db = await openSessionStore(context.registration.layout.chat);
    const taskIds = [];
    const calls = [];
    const fetchImpl = async (_url, request) => {
      const body = JSON.parse(request.body), input = JSON.parse(body.input);
      calls.push(body.text.format.name);
      let result;
      if (body.text.format.name === 'cccp_implementation') {
        assert.ok(input.source_files.some(file => file.path === 'src/pad.mjs' && file.content.includes('padStart')));
        result = { summary: 'Pad duration', file_changes: [
          { path: 'src/format.mjs', content: newSource }, { path: 'tests/format.test.mjs', content: tests },
        ] };
      } else {
        const level = body.instructions.includes('independent R3') ? 'R3' : 'R2';
        const refs = input.artifacts.map(artifact => artifact.artifact_ref);
        result = { id: randomUUID(), report_id: input.report.id, review_level: level,
          reviewer: { id: 'fixture-reviewer', role: 'chatgpt' }, decision: 'APPROVE', confidence: 1,
          findings: [], evidence: refs, failed_requirements: [], requirements: requirements(input.specification).map(item => ({
            requirement_id: item.id, status: 'pass', evidence: refs,
          })), implementation_status: 'pass', specification_compliance: 'pass', architecture_compliance: 'pass',
          boundary_violation: false, reason: 'Fixture review of real tool evidence' };
      }
      return Response.json({ id: randomUUID(), status: 'completed', model: 'fixture-model',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    };
    try {
      for (const drift of [true, false]) {
        let session = db.create(project);
        session = db.save(session, { messages: [{ role: 'user', content: '65 seconds -> 01:05' }], drafts: [{
          version: 1, messageCount: 1, taskId: randomUUID(), model: 'fixture-model', baseCommit: project.commit,
          configFingerprint: project.configFingerprint, content: { goal: 'Pad duration', approach: 'Use pad helper',
            constraints: ['Keep negative error'], non_goals: [], acceptance_criteria: ['Verify 0,59,60,65 and negative'],
            suggested_paths: ['src/format.mjs', 'tests/format.test.mjs'] },
        }] });
        const approval = await service.prepare(session, 1);
        db.save(session, { approval });
        const submitted = await service.submit(approval);
        taskIds.push(submitted.id);
        assert.equal(submitted.state, 'DISCOVERY');
        assert.equal((await service.submit(approval)).id, submitted.id);
        const result = await service.run(approval, { env, fetchImpl });
        assert.equal(result.state, 'HUMAN_ACCEPTANCE');
        assert.equal(result.tests[0].result.exit_code, 0);
        assert.ok(result.diff.some(file => file.path === 'src/format.mjs'));
        const previousCalls = calls.length;
        assert.equal((await service.run(approval, { env: {}, fetchImpl })).state, 'HUMAN_ACCEPTANCE');
        assert.equal(calls.length, previousCalls);
        if (drift) {
          await writeFile(join(result.workspace, 'src/pad.mjs'), 'post-review drift');
          assert.ok((await service.inspect(approval)).drift.length);
          await assert.rejects(service.accept(approval, 'fixture'), /The tested files have changed since verification/);
        } else {
          assert.equal((await service.defer(approval, 'fixture defer')).state, 'HUMAN_ACCEPTANCE');
          assert.equal((await service.recover(approval, { env: {} })).state, 'HUMAN_ACCEPTANCE');
          const accepted = await service.accept(approval, 'fixture acceptance');
          assert.equal(accepted.state, 'DONE');
          assert.equal((await service.accept(approval, 'duplicate')).acceptance.id, accepted.acceptance.id);
          const options = { cwd: repository, env: { ...process.env, CCCP_HOME: home }, windowsHide: true };
          const shown = await exec(process.execPath, [cli, 'task', 'show', result.id], options);
          assert.doesNotMatch(shown.stdout, /sk-fake-export-secret/);
          assert.match(shown.stdout, /REDACTED/);
          const file = join(root, 'export.json');
          await exec(process.execPath, [cli, 'export', result.id, '--output', file], options);
          const exported = await readFile(file, 'utf8');
          assert.doesNotMatch(exported, /sk-fake-export-secret|stdout|source_files/);
          assert.equal(JSON.parse(exported).state, 'DONE');
          await assert.rejects(exec(process.execPath, [cli, 'export', result.id, '--output', file], options));
          assert.equal(await readFile(file, 'utf8'), exported);
          const otherClone = join(root, 'other-clone');
          await safeGit(root, ['clone', '--', repository, otherClone]);
          await assert.rejects(exec(process.execPath, [cli, 'task', 'show', result.id], { ...options, cwd: otherClone }),
            error => /TASK_NOT_FOUND/.test(error.stderr));
        }
      }
      assert.notEqual(taskIds[0], taskIds[1]);
      assert.equal(await gitStatus(), priorStatus);
      assert.deepEqual(await readFile(join(repository, '.git/index')), priorIndex);
      assert.equal(await readFile(join(repository, 'src/pad.mjs'), 'utf8'), 'unrelated unstaged');
      assert.equal(await readFile(join(repository, 'scratch.txt'), 'utf8'), 'untracked');
    } finally { db.close(); }
  });
