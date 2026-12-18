// Add independent clean and interrupted fixtures to an existing trial directory.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { safeGit } from '../../src/safe-git.mjs';

if (!process.argv[2]) throw new Error('Specify an existing portable trial directory');
const root = resolve(process.argv[2]);
const git = (cwd, args) => safeGit(cwd, args);
const config = JSON.parse(await readFile(join(root, 'node-clean-home/config.json'), 'utf8'));
for (const name of ['node-final', 'node-interrupt']) {
  const repo = join(root, name), home = join(root, name + '-home');
  await git(root, ['clone', '--', join(root, 'node-origin'), repo]);
  const trusted = structuredClone(config);
  if (name === 'node-interrupt') {
    await writeFile(join(repo, 'tests/slow.test.mjs'),
      "import test from 'node:test';\nimport { setTimeout } from 'node:timers/promises';\ntest('recovery window', async () => { await setTimeout(18000); });\n");
    await git(repo, ['add', 'tests/slow.test.mjs']);
    await git(repo, ['-c', 'user.name=CCCP Trial', '-c', 'user.email=trial@example.invalid', 'commit', '-m', 'Slow recovery probe']);
    trusted.defaults.verification[0].argv = ['node', '--test', 'tests'];
    trusted.bindings[0].argv = ['node', '--test', 'tests'];
    trusted.bindings[0].containerArgv = ['/usr/local/bin/node', '--test', 'tests'];
  }
  await mkdir(home);
  await writeFile(join(home, 'config.json'), JSON.stringify(trusted, null, 2) + '\n');
  await writeFile(join(repo, 'README.md'), 'unrelated staged change\n');
  await git(repo, ['add', 'README.md']);
  await writeFile(join(repo, 'README.md'), 'unrelated unstaged change\n');
  await writeFile(join(repo, 'notes.txt'), 'untracked trial content\n');
}
const pythonConfig = join(root, 'python-home/config.json');
const python = JSON.parse(await readFile(pythonConfig, 'utf8'));
delete python.defaults;
python.bindings[0].id = 'python-unit';
await writeFile(pythonConfig, JSON.stringify(python, null, 2) + '\n');
