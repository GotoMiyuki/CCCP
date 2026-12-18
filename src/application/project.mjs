import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assert } from '../contracts.mjs';
import { locateWorkspace, defaultHome, storageRoot } from '../workspace/location.mjs';
import { registerRepository, lookupRepository, knownLegacyData } from '../workspace/registry.mjs';
import { resolveProjectConfig } from '../project/config.mjs';
import { openSessionStore } from '../chat/session-store.mjs';
import { createTaskHandoff } from '../chat/task-handoff.mjs';
import { ProcessToolRunner } from '../runtime/index.mjs';

const exec = promisify(execFile);

export async function projectContext({ cwd = process.cwd(), home = defaultHome(), env = process.env, register = false, config = true } = {}) {
  const location = await locateWorkspace(cwd);
  home = await storageRoot(location, home);
  const effective = config ? await resolveProjectConfig(location, { home, env }) : undefined;
  const registration = register ? await registerRepository(location, { home, cwd }) : await lookupRepository(location, { home, allowConflict: !config });
  const legacy = await knownLegacyData(location, cwd);
  const result = { location, home, registration, legacy };
  if (config) result.config = effective;
  return result;
}

export function projectSession(context) {
  const { registration, location, config } = context;
  assert(registration?.mode === 'portable', 'LEGACY_DATA_FOUND', '请先核对旧任务并使用原入口收尾');
  return { ...config.project, repositoryId: registration.id, commonDirectory: location.commonDirectory,
    repositoryIdentity: location.identity, sourceIdentity: location.sourceIdentity };
}

export function publicLocation({ location, registration, legacy }) {
  return {
    repository: location.repository, repositoryId: registration?.id ?? null, commonDirectory: location.commonDirectory,
    branch: location.branch ?? '(detached HEAD)', commit: location.commit, changes: location.changes,
    sourceWorktrees: registration?.sources.map(source => source.path) ?? [], legacyData: legacy,
    storageMode: registration?.mode ?? '未登记', storage: registration?.layout?.directory ?? registration?.authority ?? null,
    ...(registration?.conflicts ? { identityConflicts: registration.conflicts } : {}),
  };
}

export function taskService(context) {
  const layout = context.registration?.layout;
  assert(layout, 'PROJECT_NOT_REGISTERED', '当前项目没有便携任务记录，请先进入会话');
  return createTaskHandoff(layout.chat, { runtimePath: layout.runtime, worktreeRoot: layout.worktrees });
}

export async function sessions(context) {
  const layout = context.registration?.layout;
  if (!layout) return [];
  try { await stat(layout.chat); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const db = await openSessionStore(layout.chat, { readOnly: true });
  try {
    return db.list().map(session => {
      assert(session.project.repositoryId === context.registration.id && session.project.repositoryIdentity === context.location.identity,
        'SESSION_SCOPE_MISMATCH', '会话与当前仓库身份不一致，请核对登记');
      return session;
    });
  } finally { db.close(); }
}

export function sessionSummary(session) {
  return { sessionId: session.id, source: session.project.repository, baseCommit: session.project.commit,
    messages: session.messages.length, draftVersion: session.drafts.at(-1)?.version ?? null,
    taskId: session.approval?.request.context.task_id ?? null };
}

export async function taskById(context, taskId) {
  const matches = (await sessions(context)).filter(session => session.approval?.request.context.task_id === taskId);
  assert(matches.length === 1, 'TASK_NOT_FOUND', '当前项目未找到该任务 ID');
  return matches[0];
}

export async function tasks(context) {
  const approved = (await sessions(context)).filter(session => session.approval);
  return Promise.all(approved.map(async session => ({
    ...sessionSummary(session), task: await taskService(context).inspect(session.approval),
  })));
}

export async function doctor(context) {
  const { config } = context;
  const result = {
    node: process.versions.node, git: (await exec('git', ['--version'], { windowsHide: true, timeout: 5000 })).stdout.trim(),
    workspace: publicLocation(context),
    discussion: { provider: config.chat.provider, model: config.chat.model ?? null, credential: config.chat.apiKey ? '已配置' : `缺少 ${config.chat.apiKeyEnv}` },
    implementation: { provider: config.project.executionPlan.provider, model: config.project.executionPlan.model,
      reviewModel: config.project.executionPlan.reviewModel, credential: process.env[config.project.executionPlan.apiKeyEnv] ? '已配置' : `缺少 ${config.project.executionPlan.apiKeyEnv}` },
    detected: config.discovery,
    docker: { available: false, image: config.execution.image ?? null },
    verification: config.project.verification.map(candidate => ({ id: candidate.id, cwd: candidate.cwd,
      binding: config.bindings.some(binding => binding.id === candidate.id && binding.cwd === candidate.cwd
        && JSON.stringify(binding.argv) === JSON.stringify(candidate.argv)) ? '配置匹配，待执行前核对' : '缺少可信绑定' })),
  };
  try {
    const version = await exec('docker', ['version', '--format', '{{.Client.Version}} {{.Server.Version}}'], { windowsHide: true, timeout: 10000 });
    result.docker.version = version.stdout.trim();
    if (!config.execution.image) result.docker.reason = '需设置本地固定 digest 镜像';
    else {
      await ProcessToolRunner.create({ context: config.execution.context, image: config.execution.image, bindings: {} });
      result.docker.available = true;
    }
  } catch (error) {
    result.docker.reason = error.code === 'ENOENT' ? '未安装 Docker CLI' : 'Docker Linux 引擎、固定镜像或隔离条件不可用。检查本地 context、seccomp 与固定 digest 镜像';
  }
  result.executionMissing = [...config.project.executionPlan.missing, ...(result.docker.available ? [] : [result.docker.reason])];
  result.coverage = config.discovery.modules.map(module => ({ kind: module.kind, cwd: module.cwd,
    configuredVerification: config.project.verification.filter(item => item.cwd === module.cwd).map(item => item.id),
    note: '仅列出候选和配置范围，真实覆盖需按当前任务及证据核对' }));
  return result;
}
