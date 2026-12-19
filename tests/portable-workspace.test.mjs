import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existingOrFuturePath, locateWorkspace } from '../src/workspace/location.mjs';
import { registerRepository, lookupRepository, knownLegacyData, reassociateRepository } from '../src/workspace/registry.mjs';
import { GitWorkspaceManager, SqliteDatabase } from '../src/runtime/index.mjs';
import { safeGit } from '../src/safe-git.mjs';

const exec = promisify(execFile);
const raises = code => error => error.code === code;
const git = async (cwd, args) => (await safeGit(cwd, args, { readOnly: true })).stdout;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cccp-portable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, '项目 空格');
  const sub = join(repository, 'src');
  await mkdir(sub, { recursive: true });
  await git(repository, ['init']);
  await writeFile(join(sub, 'file.txt'), 'base');
  await git(repository, ['add', '.']);
  await git(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);
  return { root, repository, sub, home: join(root, 'local data') };
}

test('portable lookup unifies aliases and linked worktrees, isolates clones and preserves source index', async t => {
  const { root, repository, sub, home } = await fixture(t);
  const clone = join(root, 'other', '项目 空格');
  await mkdir(join(root, 'other'));
  await git(repository, ['clone', '--', repository, clone]);
  const linked = join(root, 'linked');
  await git(repository, ['worktree', 'add', '--detach', linked]);
  const alias = join(root, 'alias');
  await symlink(sub, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(sub, 'file.txt'), 'staged');
  await git(repository, ['add', '.']);
  await writeFile(join(sub, 'file.txt'), 'unstaged');
  await writeFile(join(sub, 'new.txt'), 'untracked');
  const index = await readFile(join(repository, '.git', 'index'));
  const location = await locateWorkspace(alias);
  assert.deepEqual(location.changes, { staged: 1, unstaged: 1, untracked: 1 });
  assert.deepEqual(await locateWorkspace(sub), location);
  assert.equal(await lookupRepository(location, { home }), null);
  const registration = await registerRepository(location, { home });
  const fromLinked = await registerRepository(await locateWorkspace(linked), { home });
  assert.equal(fromLinked.id, registration.id);
  assert.equal(fromLinked.sources.length, 2);
  assert.deepEqual(fromLinked.layout, registration.layout);
  assert.notEqual((await registerRepository(await locateWorkspace(clone), { home })).id, registration.id);
  assert.deepEqual(await readFile(join(repository, '.git', 'index')), index);
  assert.equal(await readFile(join(sub, 'file.txt'), 'utf8'), 'unstaged');
  assert.equal(await readFile(join(sub, 'new.txt'), 'utf8'), 'untracked');
  const database = await SqliteDatabase.open({ path: registration.layout.runtime });
  const other = await SqliteDatabase.open({ path: join(root, 'alternate.sqlite') });
  try {
    const manager = await GitWorkspaceManager.create({ database, root: registration.layout.worktrees });
    const a = await manager.register({ workspace_ref: 'a', repository });
    const b = await manager.register({ workspace_ref: 'b', repository: linked });
    const lease = await manager.acquireLease(a.repository_identity, 'a');
    await assert.rejects(manager.acquireLease(b.repository_identity, 'b'), raises('LEASE_CONFLICT'));
    const independent = await GitWorkspaceManager.create({ database: other, root: join(root, 'alternate-worktrees') });
    await assert.rejects(independent.register({ workspace_ref: 'alternate', repository: linked }), raises('REPOSITORY_AUTHORITY_CONFLICT'));
    await manager.releaseLease(lease.lease_id);
    assert.equal(await readFile(join(a.repository_identity, 'src', 'file.txt'), 'utf8'), 'base');
    assert.deepEqual(await readFile(join(repository, '.git', 'index')), index);
  } finally { other.close(); database.close(); }
});

test('concurrent first registration uses one identifier and rejects legacy alternate store', async t => {
  const { repository, home } = await fixture(t);
  const script = `
    import { locateWorkspace } from ${JSON.stringify(new URL('../src/workspace/location.mjs', import.meta.url).href)};
    import { registerRepository } from ${JSON.stringify(new URL('../src/workspace/registry.mjs', import.meta.url).href)};
    const [repo, home] = process.argv.slice(1);
    console.log((await registerRepository(await locateWorkspace(repo), { home })).id);
  `;
  const runs = await Promise.all(Array.from({ length: 5 }, () =>
    exec(process.execPath, ['--input-type=module', '-e', script, repository, home], { windowsHide: true })));
  assert.equal(new Set(runs.map(run => run.stdout.trim())).size, 1);
  const location = await locateWorkspace(repository);
  await assert.rejects(registerRepository(location, { home, mode: 'legacy', legacyDatabase: join(repository, '.cccp/chat.sqlite') }),
    raises('REPOSITORY_AUTHORITY_CONFLICT'));
});

test('future storage paths tolerate concurrent directory creation and still reject dangling links', async t => {
  const { root } = await fixture(t);
  const canonicalRoot = await realpath(root);
  await Promise.all(Array.from({ length: 64 }, async (_, index) => {
    const path = join(canonicalRoot, `concurrent-${index}`);
    const [actual] = await Promise.all([existingOrFuturePath(path), mkdir(path)]);
    assert.equal(actual, path);
  }));
  const dangling = join(canonicalRoot, 'dangling-storage');
  await symlink(join(canonicalRoot, 'missing'), dangling, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(existingOrFuturePath(dangling), raises('INVALID_PATH'));
  await assert.rejects(existingOrFuturePath(join(dangling, 'nested')), raises('INVALID_PATH'));
});

test('unborn workspaces are discoverable, legacy data and identity replacement fail closed', async t => {
  const { root, repository, home } = await fixture(t);
  const empty = join(root, 'empty');
  await mkdir(empty);
  await git(empty, ['init']);
  const unborn = await locateWorkspace(empty);
  assert.equal(unborn.commit, null);
  assert.ok(unborn.branch);
  await assert.rejects(locateWorkspace(root), raises('NOT_GIT_WORKSPACE'));
  const location = await locateWorkspace(repository);
  await assert.rejects(registerRepository(location, { home: join(repository, '.cccp-data') }), raises('STORAGE_OVERLAP'));
  await mkdir(join(repository, '.cccp'));
  const legacy = join(repository, '.cccp', 'chat.sqlite');
  await writeFile(legacy, 'legacy sentinel');
  assert.deepEqual(await knownLegacyData(location), [legacy]);
  await assert.rejects(registerRepository(location, { home }), raises('LEGACY_DATA_FOUND'));
  const oldRegistration = await registerRepository(location, { home, mode: 'legacy', legacyDatabase: legacy });
  assert.equal(oldRegistration.mode, 'legacy');
  assert.equal(await readFile(legacy, 'utf8'), 'legacy sentinel');
  const moved = join(root, 'moved');
  await rename(repository, moved);
  await assert.rejects(registerRepository(await locateWorkspace(moved), { home }), raises('REPOSITORY_IDENTITY_CHANGED'));
  await mkdir(repository);
  await git(repository, ['init']);
  await assert.rejects(registerRepository(await locateWorkspace(repository), { home }), raises('REPOSITORY_IDENTITY_CHANGED'));
});

test('identity conflicts are readable and only an explicit empty-registration reassociation creates a new identity', async t => {
  const { root, repository, home } = await fixture(t);
  const old = await registerRepository(await locateWorkspace(repository), { home });
  const moved = join(root, 'moved');
  await rename(repository, moved);
  const current = await locateWorkspace(moved);
  const conflict = await lookupRepository(current, { home, allowConflict: true });
  assert.equal(conflict.mode, 'identity_conflict');
  assert.equal(conflict.conflicts[0].id, old.id);
  await assert.rejects(registerRepository(current, { home }), raises('REPOSITORY_IDENTITY_CHANGED'));
  const replacement = await reassociateRepository(current, old.id, { home });
  assert.equal(replacement.archivedRepositoryId, old.id);
  assert.notEqual(replacement.id, old.id);
  assert.equal((await registerRepository(current, { home })).id, replacement.id);
});
