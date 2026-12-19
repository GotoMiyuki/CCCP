import { realpath, stat, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { safeGit } from '../safe-git.mjs';
import { assert } from '../contracts.mjs';

export const defaultHome = () => resolve(process.env.CCCP_HOME || resolve(homedir(), '.cccp'));
const installationDirectory = fileURLToPath(new URL('../../', import.meta.url));

export function containsPath(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export async function existingOrFuturePath(path) {
  const absolute = resolve(path);
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await realpath(absolute); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const entry = await lstat(absolute).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (entry) {
      // Another registration can create a directory between realpath and lstat.
      // Resolve again while continuing to reject unresolved symbolic links.
      try { return await realpath(absolute); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        assert(!entry.isSymbolicLink(), 'INVALID_PATH', 'Storage contains a dangling link');
        continue;
      }
    }
    const parent = dirname(absolute);
    assert(parent !== absolute, 'INVALID_PATH', 'No existing storage ancestor');
    return resolve(await existingOrFuturePath(parent), relative(parent, absolute));
  }
  assert(false, 'INVALID_PATH', 'Storage path changed repeatedly during resolution');
}

// File-system identity detects directory replacement and same-volume moves.
export async function physicalIdentity(path) {
  const info = await stat(path, { bigint: true });
  assert(info.ino !== 0n && info.birthtimeNs > 0n, 'IDENTITY_UNAVAILABLE', 'Cannot establish local file identity');
  return [info.dev, info.ino, info.birthtimeNs].map(String).join(':');
}

export async function locateWorkspace(cwd = process.cwd()) {
  const path = await realpath(cwd);
  const git = async args => (await safeGit(path, args, { readOnly: true })).stdout.replace(/\r?\n$/, '');
  let root, common, gitDir;
  try {
    [root, common, gitDir] = (await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])).split(/\r?\n/);
  } catch (error) {
    if (String(error.stderr).includes('not a git repository') || String(error.stderr).includes('must be run in a work tree')) {
      assert(false, 'NOT_GIT_WORKSPACE', '请进入已有 Git 工作区的目录');
    }
    throw error;
  }
  const repository = await realpath(root);
  const commonDirectory = await realpath(resolve(path, common));
  const gitDirectory = await realpath(resolve(path, gitDir));
  assert(containsPath(repository, path), 'INVALID_WORKSPACE', 'Git working directory is outside its root');
  let branch = null, commit = null;
  try { branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']); }
  catch (error) { if (error.code !== 1) throw error; }
  try { commit = await git(['rev-parse', '--verify', 'HEAD']); }
  catch (error) { if (!branch || !String(error.stderr).includes('Needed a single revision')) throw error; }
  const raw = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const changes = { staged: 0, unstaged: 0, untracked: 0 };
  const records = raw.split('\0');
  for (let i = 0; i < records.length; i++) {
    const entry = records[i];
    if (!entry) continue;
    if (entry.startsWith('??')) changes.untracked++;
    else {
      if (entry[0] !== ' ') changes.staged++;
      if (entry[1] !== ' ') changes.unstaged++;
      if (/[RC]/.test(entry.slice(0, 2))) i++;
    }
  }
  return { repository, commonDirectory, gitDirectory, identity: await physicalIdentity(commonDirectory),
    sourceIdentity: await physicalIdentity(gitDirectory), branch, commit, changes };
}

export async function storageRoot(location, requested = defaultHome()) {
  const home = await independentHome(requested);
  assert(![location.repository, location.commonDirectory, location.gitDirectory].some(path =>
    containsPath(path, home) || containsPath(home, path)),
  'STORAGE_OVERLAP', 'CCCP 数据目录与来源仓库重叠。请设置 CCCP_HOME 为独立目录');
  return home;
}

export async function independentHome(requested = defaultHome()) {
  const home = await existingOrFuturePath(requested);
  const installation = await realpath(installationDirectory);
  assert(!containsPath(installation, home) && !containsPath(home, installation), 'STORAGE_OVERLAP',
    'CCCP 数据目录与程序安装目录重叠，请选择独立的 CCCP_HOME');
  return home;
}
