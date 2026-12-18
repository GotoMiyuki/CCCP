// Captures source Git state and untracked file hashes for the disposable M5 trials.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { locateWorkspace } from '../../src/workspace/location.mjs';
import { safeGit } from '../../src/safe-git.mjs';

const repo = process.argv[2];
if (!repo) throw new Error('Specify a trial Git repository');
const location = await locateWorkspace(repo);
const git = async args => (await safeGit(location.repository, args, { readOnly: true })).stdout;
const hash = value => createHash('sha256').update(value).digest('hex');
const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
console.log(JSON.stringify({
  repository: location.repository, branch: location.branch, commit: location.commit, changes: location.changes,
  status: await git(['status', '--porcelain=v1', '--untracked-files=all']),
  indexSha256: hash(await readFile(join(location.gitDirectory, 'index'))),
  stagedDiffSha256: hash(await git(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv'])),
  unstagedDiffSha256: hash(await git(['diff', '--binary', '--no-ext-diff', '--no-textconv'])),
  untracked: Object.fromEntries(await Promise.all(untracked.map(async path => [path, hash(await readFile(join(location.repository, path)))]))),
}, null, 2));
