import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeGit } from '../src/safe-git.mjs';
import { detectEnvironment } from '../src/project/environment.mjs';
import { resolveProjectConfig } from '../src/project/config.mjs';
import { locateWorkspace } from '../src/workspace/location.mjs';

test('read-only multi-module discovery finds actual Node and Python candidates without executing scripts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cccp-environment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repo'), home = join(root, 'local');
  for (const path of ['web/tests', 'backend/tests', 'empty']) await mkdir(join(repository, path), { recursive: true });
  await safeGit(repository, ['init']);
  await writeFile(join(repository, 'web/package.json'), JSON.stringify({ scripts: { test: 'node --test' }, devDependencies: { fixture: '1.0.0' } }));
  await writeFile(join(repository, 'web/tests/example.test.mjs'), 'not run');
  await writeFile(join(repository, 'backend/pyproject.toml'), '[tool.pytest.ini_options]\naddopts = "-q"\n');
  await writeFile(join(repository, 'backend/tests/test_thing.py'), 'not run');
  await writeFile(join(repository, 'empty/package.json'), JSON.stringify({ scripts: {} }));
  await safeGit(repository, ['add', '.']);
  const location = await locateWorkspace(repository);
  const result = await detectEnvironment(location.repository);
  assert.equal(result.modules.length, 3);
  assert.equal(result.multipleModules, true);
  assert.deepEqual(result.candidates.map(candidate => [candidate.cwd, candidate.argv]).sort(), [
    ['backend', ['python', '-m', 'pytest', '-q']], ['web', ['npm', 'test']],
  ]);
  assert.ok(result.modules.find(module => module.cwd === 'empty').missing.length);
  const effective = await resolveProjectConfig(location, { home, env: {} });
  assert.equal(effective.project.verification.length, 2);
  assert.equal(effective.project.executionPlan.verification.length, 0);
  assert.ok(effective.project.executionPlan.missing.some(item => item.includes('可信验证绑定')));
});
