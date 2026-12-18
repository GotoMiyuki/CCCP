import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeGit } from '../src/safe-git.mjs';
import { projectContext, projectSession, taskService } from '../src/application/project.mjs';
import { requirements } from '../src/decision.mjs';

const image = process.env.CCCP_PYTHON_DOCKER_IMAGE;
test('Python discovery drives actual isolated unittest; missing interpreter dependency produces no passing test evidence',
  { skip: process.env.CCCP_DOCKER_TESTS !== '1' || !image, timeout: 90000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cccp-python-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repository = join(root, 'repo'), home = join(root, 'local');
    await mkdir(join(repository, 'src'), { recursive: true });
    await mkdir(join(repository, 'tests'));
    await mkdir(home);
    await writeFile(join(repository, 'pyproject.toml'), '[project]\nname="trial"\nversion="0.1.0"\n');
    await writeFile(join(repository, 'src/__init__.py'), '');
    await writeFile(join(repository, 'src/value.py'), 'def value():\n    return 1\n');
    const oldTest = 'import unittest\nfrom src.value import value\n\nclass ValueTest(unittest.TestCase):\n    def test_int(self):\n        self.assertIsInstance(value(), int)\n';
    await writeFile(join(repository, 'tests/test_value.py'), oldTest);
    await safeGit(repository, ['init']);
    await safeGit(repository, ['add', '.']);
    await safeGit(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base']);
    const env = { DEEPSEEK_API_KEY: 'sk-test-fixture' };
    const fetchImpl = async (_url, request) => {
      const body = JSON.parse(request.body), input = JSON.parse(body.input);
      let result;
      if (body.text.format.name === 'cccp_implementation') {
        result = { summary: 'Return two', file_changes: [
          { path: 'src/value.py', content: 'def value():\n    return 2\n' },
          { path: 'tests/test_value.py', content: oldTest + '    def test_value(self):\n        self.assertEqual(value(), 2)\n' },
        ] };
      } else {
        const level = body.instructions.includes('independent R3') ? 'R3' : 'R2';
        const refs = input.artifacts.map(artifact => artifact.artifact_ref);
        result = { id: randomUUID(), report_id: input.report.id, review_level: level, reviewer: { id: 'fixture-reviewer', role: 'chatgpt' },
          decision: 'APPROVE', confidence: 1, findings: [], evidence: refs, failed_requirements: [],
          requirements: requirements(input.specification).map(item => ({ requirement_id: item.id, status: 'pass', evidence: refs })),
          implementation_status: 'pass', specification_compliance: 'pass', architecture_compliance: 'pass', boundary_violation: false, reason: 'Fixture judgment' };
      }
      return Response.json({ id: randomUUID(), status: 'completed', model: 'fixture-model',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    };
    for (const missing of [false, true]) {
      const candidate = missing ? { id: 'missing', cwd: '.', argv: ['python', '-m', 'cccp_missing_dependency_fixture'] }
        : { id: 'python-unit', cwd: '.', argv: ['python', '-m', 'unittest', 'discover', '-s', 'tests'] };
      await writeFile(join(home, 'config.json'), JSON.stringify({ configVersion: 1,
        ...(missing ? { defaults: { verification: [candidate] } } : {}),
        execution: { image, apply_runtime: 'python', apply_executable: '/usr/bin/python3' },
        bindings: [{ ...candidate, containerArgv: ['/usr/bin/python3', '-B', ...candidate.argv.slice(1)], paths: ['src', 'tests'] }],
      }));
      const context = await projectContext({ cwd: repository, home, env, register: true });
      assert.deepEqual(context.config.project.verification, [candidate]);
      const project = projectSession(context), service = taskService(context);
      const approval = await service.prepare({ id: randomUUID(), project, messages: [{ role: 'user', content: 'Return two' }], drafts: [{
        version: 1, taskId: randomUUID(), messageCount: 1, baseCommit: project.commit, configFingerprint: project.configFingerprint,
        content: { goal: 'Return two', approach: 'Update implementation and test', constraints: [], non_goals: [],
          acceptance_criteria: ['value returns two'], suggested_paths: ['src/value.py', 'tests/test_value.py'] },
      }] }, 1);
      await service.submit(approval);
      if (missing) {
        await assert.rejects(service.run(approval, { env, fetchImpl }), error => error.code === 'FAILED_CLEAN');
        const task = await service.inspect(approval);
        assert.equal(task.state, 'BLOCKED');
        assert.match(task.tests[0].result.stderr, /No module named cccp_missing_dependency_fixture/);
        assert.ok(!task.evidenceIndex.some(item => item.type === 'TEST_RUN'));
      } else {
        const task = await service.run(approval, { env, fetchImpl });
        assert.equal(task.state, 'HUMAN_ACCEPTANCE');
        assert.equal(task.tests[0].result.exit_code, 0);
        assert.match(task.tests[0].result.stderr, /Ran 2 tests/);
        assert.equal((await service.accept(approval, 'fixture acceptance')).state, 'DONE');
      }
    }
  });
