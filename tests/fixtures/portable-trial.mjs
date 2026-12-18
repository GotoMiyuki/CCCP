// Creates disposable external repositories and trusted local settings for M5 real trials.
// It performs no model or container calls. Run with a new, independent directory.
import { mkdir, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { safeGit } from '../../src/safe-git.mjs';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node tests/fixtures/portable-trial.mjs NEW_DIRECTORY [PYTHON_IMAGE_DIGEST]');
await mkdir(root);
const nodeImage = 'node@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81';
const pythonImage = process.argv[3] ?? null;
const git = (cwd, args) => safeGit(cwd, args);
async function repo(directory, files) {
  await mkdir(directory);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(resolve(directory, path, '..'), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  await git(directory, ['init']);
  await git(directory, ['add', '.']);
  await git(directory, ['-c', 'user.name=CCCP Trial', '-c', 'user.email=trial@example.invalid', 'commit', '-m', 'Initial fixture']);
}
async function dirty(directory) {
  await writeFile(join(directory, 'README.md'), 'unrelated staged change\n');
  await git(directory, ['add', 'README.md']);
  await writeFile(join(directory, 'README.md'), 'unrelated unstaged change\n');
  await writeFile(join(directory, 'notes.txt'), 'untracked trial content\n');
}
async function config(directory, image, runtime, candidate, containerArgv) {
  await mkdir(directory);
  await writeFile(join(directory, 'config.json'), JSON.stringify({ configVersion: 1,
    chatting_agent: { provider: 'deepseek-responses', model: 'deepseek-flash', model_env: 'CCCP_CHAT_MODEL', api_key_env: 'DEEPSEEK_API_KEY' },
    defaults: { verification: [candidate] },
    execution: { provider: 'deepseek-responses', image, context: 'desktop-linux', apply_runtime: runtime,
      model: 'deepseek-flash', review_model: 'deepseek-flash' },
    bindings: [{ ...candidate, containerArgv, paths: ['src', 'tests'] }],
  }, null, 2) + '\n');
}

const origin = join(root, 'node-origin');
await repo(origin, {
  'README.md': 'Duration formatter trial\n',
  'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test tests/format.test.mjs' } }),
  'src/pad.mjs': 'export const pad = value => String(value).padStart(2, "0");\n',
  'src/format.mjs': "import { pad } from './pad.mjs';\nexport function formatDuration(seconds) {\n  if (seconds < 0) throw new RangeError('negative duration');\n  return Math.floor(seconds / 60) + ':' + seconds % 60;\n}\n",
  'tests/format.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { formatDuration } from '../src/format.mjs';\ntest('negative duration throws', () => assert.throws(() => formatDuration(-1), RangeError));\n",
});
for (const name of ['node-clean', 'node-drift']) {
  const directory = join(root, name);
  await git(root, ['clone', '--', origin, directory]);
  await dirty(directory);
  await config(join(root, name + '-home'), nodeImage, 'node',
    { id: 'unit', cwd: '.', argv: ['node', '--test', 'tests/format.test.mjs'] },
    ['/usr/local/bin/node', '--test', '/workspace/tests/format.test.mjs']);
}
if (pythonImage) {
  const directory = join(root, 'python');
  await repo(directory, {
    'README.md': 'Python duration formatter trial\n',
    'pyproject.toml': '[project]\nname = "duration-trial"\nversion = "0.1.0"\n',
    'src/__init__.py': '',
    'src/pad.py': 'def pad(value):\n    return str(value).zfill(2)\n',
    'src/format.py': 'from .pad import pad\n\ndef format_duration(seconds):\n    if seconds < 0:\n        raise ValueError("negative duration")\n    return f"{seconds // 60}:{seconds % 60}"\n',
    'tests/test_format.py': 'import unittest\nfrom src.format import format_duration\n\nclass FormatTest(unittest.TestCase):\n    def test_negative(self):\n        with self.assertRaises(ValueError):\n            format_duration(-1)\n',
  });
  await dirty(directory);
  await config(join(root, 'python-home'), pythonImage, 'python',
    { id: 'unit', cwd: '.', argv: ['python', '-m', 'unittest', 'discover', '-s', 'tests'] },
    ['/usr/bin/python3', '-B', '-m', 'unittest', 'discover', '-s', 'tests']);
}
console.log(await realpath(root));
