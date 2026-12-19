import { readFile, lstat } from 'node:fs/promises';
import { posix } from 'node:path';
import { safeGit } from '../safe-git.mjs';
import { digest } from '../audit.mjs';
import { pathWithin } from '../authority.mjs';
import { confinedPath } from '../repository.mjs';

const nodeManifest = path => posix.basename(path) === 'package.json';
const pythonManifest = path => /^(?:pyproject\.toml|setup\.cfg|setup\.py|requirements(?:[-_.][\w.-]+)?\.txt)$/.test(posix.basename(path));
const candidateId = (kind, cwd) => cwd === '.' ? `${kind}-unit` : `${kind}-unit-${digest(cwd).slice(0, 10)}`;
const ignored = path => path.split('/').some(part => ['.git', '.cccp', 'node_modules', '.venv', '__pycache__', 'coverage', 'vendor'].includes(part));

async function manifestText(repository, path, missing) {
  try {
    const absolute = await confinedPath(repository, path);
    const info = await lstat(absolute);
    if (!info.isFile() || info.size > 128 * 1024) throw new Error('unsupported manifest');
    return await readFile(absolute, 'utf8');
  } catch {
    missing.push(`无法安全读取清单 ${path}`);
    return '';
  }
}

export async function detectEnvironment(repository) {
  const raw = (await safeGit(repository, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { readOnly: true })).stdout;
  const files = [...new Set(raw.split('\0').filter(path => path && !ignored(path)))].sort();
  const modules = new Map();
  for (const path of files) {
    const kind = nodeManifest(path) ? 'node' : pythonManifest(path) ? 'python' : null;
    if (!kind) continue;
    const cwd = posix.dirname(path), key = `${kind}:${cwd}`;
    if (!modules.has(key)) modules.set(key, { kind, cwd, evidence: [], candidates: [], requirements: [], missing: [] });
    modules.get(key).evidence.push(path);
  }
  if (!modules.size) return { modules: [{ kind: 'generic', cwd: '.', evidence: [], candidates: [], requirements: [],
    missing: ['需要显式验证配置与可信 Host 绑定'] }], candidates: [], multipleModules: false };
  const list = [...modules.values()].sort((a, b) => a.cwd.localeCompare(b.cwd) || a.kind.localeCompare(b.kind));
  // A parent manifest cannot silently claim coverage of nested modules.
  const roots = [...new Set(list.map(module => module.cwd))];
  const owns = (module, file) => pathWithin(file, module.cwd) && !roots.some(root =>
    root !== module.cwd && pathWithin(root, module.cwd) && pathWithin(file, root));
  for (const module of list) {
    const { kind, cwd, evidence, requirements, missing } = module;
    const owned = files.filter(file => owns(module, file));
    let argv;
    if (kind === 'node') {
      const text = await manifestText(repository, evidence[0], missing);
      let manifest = {};
      if (text) {
        try { manifest = JSON.parse(text); if (!manifest || typeof manifest !== 'object') throw new Error('invalid manifest'); }
        catch { missing.push('package.json 不是可读 JSON'); manifest = {}; }
      }
      const locks = owned.filter(file => posix.dirname(file) === cwd && /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(posix.basename(file)));
      evidence.push(...locks);
      const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
      requirements.push('固定 Linux 镜像内的 Node.js 与所需测试依赖');
      if (dependencies.length) requirements.push(`预置 ${dependencies.length} 项声明的依赖；不会自动安装`);
      if (typeof manifest.scripts?.test === 'string' && manifest.scripts.test.trim() && !/no test specified/i.test(manifest.scripts.test)) {
        argv = ['npm', 'test'];
      } else if (owned.some(file => /(?:^|\/)(?:test|tests)\/.*\.(?:js|mjs|cjs)$|\.(?:test|spec)\.(?:js|mjs|cjs)$/.test(file))) {
        argv = ['node', '--test'];
      } else missing.push('未发现可用测试脚本或测试文件');
    } else {
      const texts = await Promise.all(evidence.map(path => manifestText(repository, path, missing)));
      const tests = owned.filter(file => /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(file));
      requirements.push('固定 Linux 镜像内的 Python 与测试依赖');
      if (texts.some(text => /\bpytest\b/i.test(text))) {
        argv = ['python', '-m', 'pytest', '-q'];
        requirements.push('预置 pytest 与项目依赖');
      } else if (tests.length) {
        const testDirectory = cwd === '.' ? 'tests/' : cwd + '/tests/';
        argv = ['python', '-m', 'unittest', 'discover', ...(tests.some(file => file.startsWith(testDirectory)) ? ['-s', 'tests'] : [])];
      } else missing.push('未发现 pytest 声明或 unittest 测试文件');
      evidence.push(...tests.slice(0, 12));
    }
    if (argv) module.candidates.push({ id: candidateId(kind, cwd), cwd, argv });
  }
  return { modules: list, candidates: list.flatMap(module => module.candidates), multipleModules: list.length > 1 };
}
