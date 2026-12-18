import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assert, defaultProfile } from '../contracts.mjs';
import { relativePath } from '../authority.mjs';
import { digest } from '../audit.mjs';
import { discussionBackend } from '../chat/responses.mjs';
import { confinedPath } from '../repository.mjs';
import { containsPath, defaultHome, existingOrFuturePath, independentHome } from '../workspace/location.mjs';
import { resolveExecutionPlan } from './execution-plan.mjs';
import { detectEnvironment } from './environment.mjs';

const defaults = {
  chatting_agent: { provider: 'openai-responses', model_env: 'CCCP_CHAT_MODEL', api_key_env: 'OPENAI_API_KEY' },
  execution: { provider: 'deepseek-responses', model_env: 'CCCP_CODING_MODEL', api_key_env: 'DEEPSEEK_API_KEY',
    review_model_env: 'CCCP_DEEPSEEK_MODEL' },
};
const protectedDefaults = ['.git', '.cccp', '.env', '.env.local'];
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const secretLike = /(?:\b(?:sk|api[_-]?key|token|password|secret)[-_=:][^\s]{6,}|Bearer\s+\S+|:\/\/[^/\s]+:[^/\s]+@)/i;

function object(value, allowed, label) {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_CONFIG', `${label} 必须为对象`);
  for (const key of Object.keys(value)) assert(allowed.includes(key), 'INVALID_CONFIG', `${label} 包含未知或不受信任的字段 ${key.replace(/[^a-zA-Z0-9_.-]/g, '?')}`);
  return value;
}
function string(value, label) {
  assert(typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value) && !secretLike.test(value),
    'INVALID_CONFIG', `${label} 必须为非空安全文本，不能嵌入凭据`);
  return value;
}
function path(value, label) {
  const input = string(value, label);
  assert(!input.includes('\\') && !/[\r\n,]/.test(input) && relativePath(input) === input, 'INVALID_CONFIG', `${label} 必须是规范的仓库相对路径`);
  return input;
}
function argv(value, label, trusted = false) {
  assert(Array.isArray(value) && value.length > 0 && value.length <= 64, 'INVALID_CONFIG', `${label} 应为参数数组`);
  return value.map((arg, i) => {
    const text = string(arg, `${label}[${i}]`);
    assert((trusted || !/[;&|<>]/.test(text)) && !/(?:^|[-_])(?:token|password|secret|api[-_]?key)(?:=|$)/i.test(text),
      'INVALID_CONFIG', `${label} 包含 Shell 运算符或凭据参数`);
    return text;
  });
}
export function verificationCandidates(value, label = 'verification') {
  assert(Array.isArray(value) && value.length <= 64, 'INVALID_CONFIG', `${label} 应为数组`);
  const ids = new Set();
  return value.map((item, i) => {
    const name = `${label}[${i}]`;
    object(item, ['id', 'cwd', 'argv'], name);
    const id = string(item.id, name + '.id');
    assert(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) && !ids.has(id), 'INVALID_CONFIG', `${name}.id 无效或重复`);
    ids.add(id);
    return { id, cwd: path(item.cwd, name + '.cwd'), argv: argv(item.argv, name + '.argv') };
  });
}

function preferences(value, label) {
  object(value, ['project', 'verification', 'protectedPaths'], label);
  const result = {};
  if (value.project !== undefined) result.project = string(value.project, label + '.project');
  if (value.verification !== undefined) result.verification = verificationCandidates(value.verification, label + '.verification');
  if (value.protectedPaths !== undefined) {
    assert(Array.isArray(value.protectedPaths), 'INVALID_CONFIG', `${label}.protectedPaths 应为数组`);
    result.protectedPaths = [...new Set(value.protectedPaths.map(p => path(p, label + '.protectedPaths')))];
  }
  return result;
}

function agent(value, label, fallback, execution = false) {
  object(value, execution ? ['provider', 'model', 'model_env', 'api_key_env', 'review_model', 'review_model_env', 'image', 'context', 'apply_runtime', 'apply_executable']
    : ['provider', 'model', 'model_env', 'api_key_env'], label);
  const result = { ...fallback };
  if (value.provider && value.provider !== fallback.provider && !Object.hasOwn(value, 'api_key_env')) {
    result.api_key_env = value.provider === 'deepseek-responses' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY';
  }
  for (const [key, val] of Object.entries(value)) {
    result[key] = string(val, label + '.' + key);
    if (key.endsWith('_env')) assert(envName.test(val), 'INVALID_CONFIG', `${label}.${key} 必须是环境变量名`);
  }
  discussionBackend(result.provider);
  if (execution) {
    assert(result.provider === 'deepseek-responses', 'INVALID_CONFIG', '当前通用执行仅装配 DeepSeek Responses 实施和独立审查');
    if (result.image) assert(/^[^\s]+@sha256:[a-f0-9]{64}$/.test(result.image), 'INVALID_CONFIG', 'execution.image 必须固定到 digest');
    if (result.apply_runtime) assert(['node', 'python'].includes(result.apply_runtime), 'INVALID_CONFIG', 'execution.apply_runtime 必须为 node 或 python');
    if (result.apply_executable) assert(/^\/(?:[a-zA-Z0-9_.-]+\/)*(?:node|python(?:3(?:\.\d+)?)?)$/.test(result.apply_executable)
      && !result.apply_executable.split('/').includes('..'), 'INVALID_CONFIG', 'execution.apply_executable 应为容器中的固定 Node 或 Python 路径');
    if (result.apply_executable) assert((result.apply_runtime ?? 'node') === 'node' ? result.apply_executable.endsWith('/node')
      : /\/python(?:3(?:\.\d+)?)?$/.test(result.apply_executable), 'INVALID_CONFIG', 'apply_executable 与 apply_runtime 不匹配');
  }
  return result;
}

function hostBindings(value) {
  assert(Array.isArray(value) && value.length <= 64, 'INVALID_CONFIG', 'bindings 应为数组');
  const candidates = verificationCandidates(value.map(({ id, cwd, argv }) => ({ id, cwd, argv })), 'bindings');
  return value.map((binding, i) => {
    object(binding, ['id', 'cwd', 'argv', 'containerArgv', 'paths'], `bindings[${i}]`);
    const containerArgv = argv(binding.containerArgv, 'bindings.containerArgv', true);
    assert(containerArgv[0].startsWith('/'), 'INVALID_CONFIG', '可信绑定必须使用容器内绝对可执行路径');
    assert(Array.isArray(binding.paths) && binding.paths.length > 0, 'INVALID_CONFIG', '可信绑定需要固定可见路径');
    const paths = [...new Set(binding.paths.map(p => path(p, 'bindings.paths')))];
    assert(!paths.includes('.'), 'INVALID_CONFIG', '绑定不能挂载整个仓库');
    return { ...candidates[i], containerArgv, paths };
  });
}

async function jsonFile(file) {
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try { return JSON.parse(raw); }
  catch { assert(false, 'INVALID_CONFIG', `JSON 配置格式无效：${file}`); }
}

export async function loadGlobalConfig(requested = defaultHome()) {
  const home = await independentHome(requested);
  const file = join(home, 'config.json');
  assert(await existingOrFuturePath(file) === file, 'INVALID_STORAGE_PATH', '全局配置路径被重定向');
  const raw = await jsonFile(file);
  if (raw === undefined) return { home, file, raw: {}, preferences: {}, chatting_agent: defaults.chatting_agent, execution: defaults.execution, bindings: [] };
  object(raw, ['configVersion', 'defaults', 'chatting_agent', 'execution', 'bindings'], '全局配置');
  assert(raw.configVersion === 1, 'INVALID_CONFIG', '不支持的全局 configVersion');
  return { home, file, raw, preferences: preferences(raw.defaults ?? {}, 'defaults'),
    chatting_agent: agent(raw.chatting_agent ?? {}, 'chatting_agent', defaults.chatting_agent),
    execution: agent(raw.execution ?? {}, 'execution', defaults.execution, true), bindings: hostBindings(raw.bindings ?? []) };
}

export async function saveSetup(selected, requested = defaultHome()) {
  const global = await loadGlobalConfig(requested);
  const chatting_agent = agent(selected, 'chatting_agent', defaults.chatting_agent);
  await mkdir(global.home, { recursive: true, mode: 0o700 });
  const temporary = join(global.home, `config-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify({ ...global.raw, configVersion: 1, chatting_agent }, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, global.file);
  } finally { await rm(temporary, { force: true }); }
  return global.file;
}

export async function resolveProjectConfig(location, { home = defaultHome(), env = process.env } = {}) {
  const global = await loadGlobalConfig(home);
  const file = join(location.repository, '.cccp', 'config.json');
  assert(containsPath(location.repository, await existingOrFuturePath(file)), 'INVALID_CONFIG', '项目配置链接越出仓库');
  const raw = await jsonFile(file);
  let shared = {};
  if (raw !== undefined) {
    object(raw, ['configVersion', 'project', 'verification', 'protectedPaths'], '项目配置');
    assert(raw.configVersion === 1, 'INVALID_CONFIG', '不支持的项目 configVersion');
    const { configVersion: _version, ...fields } = raw;
    shared = preferences(fields, '项目配置');
  }
  const preferred = { ...global.preferences, ...shared };
  const protectedPaths = [...new Set([...protectedDefaults, ...(global.preferences.protectedPaths ?? []), ...(shared.protectedPaths ?? [])])];
  const discovery = await detectEnvironment(location.repository);
  const verification = preferred.verification ?? discovery.candidates;
  for (const path of [...protectedPaths, ...verification.map(item => item.cwd)]) {
    await confinedPath(location.repository, path);
  }
  const profile = defaultProfile(location.repository);
  const project = {
    repository: location.repository, commit: location.commit,
    description: preferred.project ?? 'Git 项目（尚未读取源码）', allowedPaths: ['.'], protectedPaths,
    verificationCommands: verification.map(item => item.argv), verification,
    forbiddenOperations: profile.delegation.forbidden,
  };
  const sources = Object.fromEntries(['project', 'verification', 'protectedPaths'].map(key => [key,
    key === 'protectedPaths' ? ['内置限制', ...(global.preferences[key] ? [global.file] : []), ...(shared[key] ? [file] : [])] :
      Object.hasOwn(shared, key) ? file : Object.hasOwn(global.preferences, key) ? global.file : key === 'verification' ? '只读环境识别' : '内置默认值']));
  const chat = global.chatting_agent;
  const execution = { ...global.execution, image: env.CCCP_DOCKER_IMAGE || global.execution.image,
    context: env.CCCP_DOCKER_CONTEXT || global.execution.context };
  // Persist this fingerprint locally with a draft so config changes force a new confirmation.
  project.executionPlan = resolveExecutionPlan({ project, execution, bindings: global.bindings }, env);
  sources.discussion = {
    provider: global.raw.chatting_agent?.provider ? global.file : '内置默认值',
    model: env[chat.model_env]?.trim() ? `环境变量 ${chat.model_env}` : chat.model ? global.file : 'Provider 默认或待配置',
    credential: `环境变量 ${chat.api_key_env}`,
  };
  sources.execution = {
    provider: global.raw.execution?.provider ? global.file : '内置默认值',
    image: env.CCCP_DOCKER_IMAGE ? '环境变量 CCCP_DOCKER_IMAGE' : global.raw.execution?.image ? global.file : '待配置',
    context: env.CCCP_DOCKER_CONTEXT ? '环境变量 CCCP_DOCKER_CONTEXT' : global.raw.execution?.context ? global.file : '本地 Docker context',
    model: env[execution.model_env]?.trim() ? `环境变量 ${execution.model_env}` : execution.model ? global.file : '内置默认值',
    reviewModel: env[execution.review_model_env]?.trim() ? `环境变量 ${execution.review_model_env}` : execution.review_model ? global.file : '内置默认值',
    credential: `环境变量 ${execution.api_key_env}`, bindings: global.raw.bindings ? global.file : '未登记',
  };
  project.configFingerprint = digest({ description: project.description, verification, protectedPaths, execution, plan: project.executionPlan, bindings: global.bindings });
  return { project, sources, discovery, globalFile: global.file, sharedFile: file, execution, bindings: global.bindings,
    chat: { provider: chat.provider, model: env[chat.model_env]?.trim() || chat.model || (chat.provider === 'deepseek-responses' ? 'deepseek-flash' : undefined),
      apiKey: env[chat.api_key_env]?.trim(), modelEnv: chat.model_env, apiKeyEnv: chat.api_key_env } };
}

export async function writeSharedConfig(location, config, print) {
  const file = join(location.repository, '.cccp', 'config.json');
  const proposed = { configVersion: 1, project: config.project.description, verification: config.project.verification, protectedPaths: [] };
  const text = JSON.stringify(proposed, null, 2) + '\n';
  assert(await existingOrFuturePath(file) === file, 'INVALID_CONFIG', '项目配置路径被重定向');
  print(file + '\n' + text);
  await mkdir(resolve(file, '..'), { recursive: true });
  await writeFile(file, text, { flag: 'wx' });
  return file;
}
