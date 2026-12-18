import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assert } from '../contracts.mjs';
import { safeGit } from '../safe-git.mjs';
import { containsPath, defaultHome, existingOrFuturePath, storageRoot } from './location.mjs';

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

export async function knownLegacyData(location, cwd = location.repository) {
  const list = (await safeGit(location.repository, ['worktree', 'list', '--porcelain', '-z'], { readOnly: true })).stdout;
  const roots = new Set([location.repository, ...list.split('\0').filter(part => part.startsWith('worktree ')).map(part => part.slice(9))]);
  for (let current = resolve(cwd); containsPath(location.repository, current); current = dirname(current)) {
    roots.add(current);
    if (current === location.repository) break;
  }
  const databases = new Set();
  for (const root of roots) for (const file of ['chat.sqlite', 'chat-runtime.sqlite', 'chat-runtime.sqlite-wal']) {
    const path = join(root, '.cccp', file);
    if (await exists(path)) databases.add(await existingOrFuturePath(path));
  }
  return [...databases];
}

export function workspaceLayout(home, id) {
  assert(/^[a-f0-9-]{36}$/.test(id), 'INVALID_REPOSITORY_ID', 'Invalid local repository ID');
  const directory = join(home, 'workspaces', id);
  return {
    directory, project: join(directory, 'project.json'), chat: join(directory, 'chat.sqlite'),
    runtime: join(directory, 'runtime.sqlite'), worktrees: join(directory, 'worktrees'),
    artifacts: join(directory, 'artifacts'), logs: join(directory, 'logs'),
  };
}

async function checkLayout(home, layout) {
  for (const path of Object.values(layout)) {
    assert(await existingOrFuturePath(path) === path && containsPath(home, path),
      'INVALID_STORAGE_PATH', 'Registered data path is redirected by a symbolic link');
  }
}

async function openRegistry(home, { create = false } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert(major > 24 || major === 24 && minor >= 14, 'UNSUPPORTED_CAPABILITY', '本机登记需要 Node.js 24.14+');
  const path = join(home, 'registry.sqlite');
  if (!create && !await exists(path)) return null;
  if (create) await mkdir(home, { recursive: true, mode: 0o700 });
  assert(await existingOrFuturePath(path) === path, 'INVALID_STORAGE_PATH', 'Registry path is redirected');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path, { readOnly: !create, timeout: 10000, enableForeignKeyConstraints: true, allowExtension: false });
  try {
    if (create) {
      db.exec('BEGIN IMMEDIATE');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      assert(version <= 2, 'UNSUPPORTED_STORAGE_VERSION', 'Unknown local registry version');
      if (!version) db.exec(`
        CREATE TABLE repositories(id TEXT PRIMARY KEY, common TEXT NOT NULL UNIQUE,
          physical TEXT NOT NULL UNIQUE, mode TEXT NOT NULL, authority TEXT);
        CREATE TABLE sources(repository_id TEXT NOT NULL REFERENCES repositories(id),
          path TEXT NOT NULL, git_directory TEXT NOT NULL, physical TEXT NOT NULL, PRIMARY KEY(repository_id, path));
      `);
      if (version < 2) db.exec(`
        CREATE TABLE archived_repositories(id TEXT PRIMARY KEY, data TEXT NOT NULL, archived_at TEXT NOT NULL, replacement_id TEXT NOT NULL);
        PRAGMA user_version=2;
      `);
      db.exec('COMMIT');
    }
    assert([1, 2].includes(db.prepare('PRAGMA user_version').get().user_version), 'UNSUPPORTED_STORAGE_VERSION', 'Unknown local registry version');
    return db;
  } catch (error) { db.close(); throw error; }
}

function matchingRows(db, location) {
  return db.prepare('SELECT * FROM repositories WHERE common=? OR physical=?').all(location.commonDirectory, location.identity);
}
function find(db, location) {
  const rows = matchingRows(db, location);
  if (!rows.length) return null;
  const row = rows[0];
  assert(rows.length === 1 && row.common === location.commonDirectory && row.physical === location.identity,
    'REPOSITORY_IDENTITY_CHANGED', `仓库已移动或原路径被复用。使用 cccp status 核对旧登记 ${rows.map(item => item.id).join(', ')}`);
  return row;
}

async function describe(db, row, home) {
  if (!row) return null;
  const sources = db.prepare('SELECT path,git_directory,physical FROM sources WHERE repository_id=? ORDER BY path').all(row.id);
  const layout = row.mode === 'portable' ? workspaceLayout(home, row.id) : null;
  if (layout) await checkLayout(home, layout);
  return { id: row.id, commonDirectory: row.common, mode: row.mode, authority: row.authority, sources, layout };
}

export async function lookupRepository(location, { home: requested = defaultHome(), allowConflict = false } = {}) {
  const home = await storageRoot(location, requested);
  const db = await openRegistry(home);
  if (!db) return null;
  try { return await describe(db, find(db, location), home); }
  catch (error) {
    if (!allowConflict || error.code !== 'REPOSITORY_IDENTITY_CHANGED') throw error;
    return { mode: 'identity_conflict', id: null, sources: [], layout: null,
      conflicts: await Promise.all(matchingRows(db, location).map(row => describe(db, row, home))) };
  }
  finally { db.close(); }
}

// A replaced/moved empty registration may be explicitly archived and associated
// with a new identity. Historical data with sessions or Runtime state stays
// attached to its original authority and requires separate reconciliation.
export async function reassociateRepository(location, id, { home: requested = defaultHome(), cwd = location.repository } = {}) {
  const home = await storageRoot(location, requested);
  const legacy = await knownLegacyData(location, cwd);
  assert(!legacy.length && !await exists(join(location.commonDirectory, 'cccp-lease-authority.json')),
    'RECONCILIATION_REQUIRED', '已有旧数据或租约权威记录，请先按原入口对账');
  const db = await openRegistry(home, { create: true });
  try {
    db.exec('BEGIN IMMEDIATE');
    const rows = matchingRows(db, location), old = rows[0];
    assert(rows.length === 1 && old.id === id && old.mode === 'portable'
      && (old.common !== location.commonDirectory || old.physical !== location.identity),
      'REPOSITORY_IDENTITY_CHANGED', '指定 ID 不是当前唯一的旧便携登记');
    const layout = workspaceLayout(home, old.id);
    assert(!existsSync(layout.chat) && !existsSync(layout.runtime) && !existsSync(layout.worktrees),
      'RECONCILIATION_REQUIRED', '旧登记已有会话、任务或隔离工作区；保留数据并先对账');
    const sourceRows = db.prepare('SELECT path,git_directory,physical FROM sources WHERE repository_id=?').all(old.id);
    const replacement = randomUUID();
    db.prepare('INSERT INTO archived_repositories VALUES(?,?,?,?)').run(old.id, JSON.stringify({ ...old, sources: sourceRows, layout }), new Date().toISOString(), replacement);
    db.prepare('DELETE FROM sources WHERE repository_id=?').run(old.id);
    db.prepare('DELETE FROM repositories WHERE id=?').run(old.id);
    db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?)').run(replacement, location.commonDirectory, location.identity, 'portable', null);
    db.prepare('INSERT INTO sources VALUES(?,?,?,?)').run(replacement, location.repository, location.gitDirectory, location.sourceIdentity);
    db.exec('COMMIT');
    const row = find(db, location);
    const result = await describe(db, row, home);
    await mkdir(result.layout.directory, { recursive: true, mode: 0o700 });
    return { ...result, archivedRepositoryId: old.id };
  } finally { db.close(); }
}

// The registry stores identity and location only. Runtime owns leases and task state.
export async function registerRepository(location, { home: requested = defaultHome(), cwd = location.repository,
  mode = 'portable', legacyDatabase } = {}) {
  const home = await storageRoot(location, requested);
  assert(['portable', 'legacy'].includes(mode), 'INVALID_REGISTRY_MODE', 'Invalid registry mode');
  const legacy = await knownLegacyData(location, cwd);
  const authority = mode === 'legacy' ? await existingOrFuturePath(legacyDatabase) : null;
  if (mode === 'portable' && legacy.length) {
    await lookupRepository(location, { home });
    assert(false, 'LEGACY_DATA_FOUND', `发现旧版数据，请先使用旧入口核对和收尾：${legacy.join(', ')}`);
  }
  const db = await openRegistry(home, { create: true });
  try {
    db.exec('BEGIN IMMEDIATE');
    let row = find(db, location);
    if (row) {
      assert(row.mode === mode && row.authority === authority, 'REPOSITORY_AUTHORITY_CONFLICT',
        '此仓库已登记在另一个任务存储中。请用原入口查询和对账');
    } else {
      row = { id: randomUUID(), common: location.commonDirectory, physical: location.identity, mode, authority };
      db.prepare('INSERT INTO repositories VALUES(?,?,?,?,?)').run(row.id, row.common, row.physical, mode, authority);
    }
    const oldSource = db.prepare('SELECT git_directory,physical FROM sources WHERE repository_id=? AND path=?').get(row.id, location.repository);
    assert(!oldSource || oldSource.git_directory === location.gitDirectory && oldSource.physical === location.sourceIdentity,
      'REPOSITORY_IDENTITY_CHANGED', '来源 worktree 身份已变化');
    const movedSource = db.prepare('SELECT path FROM sources WHERE repository_id=? AND physical=?').get(row.id, location.sourceIdentity);
    assert(!movedSource || movedSource.path === location.repository, 'REPOSITORY_IDENTITY_CHANGED', '来源 worktree 已移动');
    db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?,?)').run(row.id, location.repository, location.gitDirectory, location.sourceIdentity);
    db.exec('COMMIT');
    const result = await describe(db, row, home);
    if (result.layout) {
      await mkdir(result.layout.directory, { recursive: true, mode: 0o700 });
      assert(await realpath(result.layout.directory) === result.layout.directory, 'INVALID_STORAGE_PATH', 'Registered data directory is redirected');
    }
    return result;
  } finally { db.close(); }
}
