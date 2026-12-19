import { canonical } from '../audit.mjs';
import { assert } from '../contracts.mjs';
import { pathWithin } from '../authority.mjs';
import { protectedPath } from './path-policy.mjs';

export function matchingBindings(verification, bindings) {
  return verification.map(candidate => ({ candidate, binding: bindings.find(binding =>
    binding.id === candidate.id && binding.cwd === candidate.cwd && canonical(binding.argv) === canonical(candidate.argv)) ?? null }));
}

export function resolveExecutionPlan(config, env = process.env) {
  const { execution, project, bindings } = config;
  const missing = [];
  const matched = matchingBindings(project.verification, bindings);
  if (!matched.length) missing.push('没有候选验证命令');
  for (const { candidate, binding } of matched) {
    if (!binding) missing.push(`缺少可信验证绑定 ${candidate.id}`);
    else if (binding.paths.some(path => protectedPath(path, project.protectedPaths))) missing.push(`验证绑定 ${candidate.id} 涉及受保护路径`);
  }
  if (!execution.image || !/^[^\s]+@sha256:[a-f0-9]{64}$/.test(execution.image)) missing.push('未指定固定 digest 的本地镜像');
  return {
    provider: execution.provider, image: execution.image ?? null, context: execution.context ?? null,
    applyRuntime: execution.apply_runtime ?? 'node',
    applyExecutable: execution.apply_executable ?? (execution.apply_runtime === 'python' ? '/usr/bin/python3' : '/usr/local/bin/node'),
    apiKeyEnv: execution.api_key_env,
    model: env[execution.model_env]?.trim() || execution.model || 'deepseek-flash',
    reviewModel: env[execution.review_model_env]?.trim() || execution.review_model || 'deepseek-flash',
    verification: matched.filter(item => item.binding && !item.binding.paths.some(path => protectedPath(path, project.protectedPaths))).map(item => item.binding), missing,
  };
}

export function approvedExecutionPlan(project, writablePaths) {
  const plan = project.executionPlan;
  assert(plan, 'EXECUTION_PLAN_REQUIRED', '缺少可信执行计划，请生成新草稿');
  const missing = [...plan.missing];
  const readPaths = [...new Set(plan.verification.flatMap(binding => binding.paths))];
  for (const path of writablePaths) {
    if (!readPaths.some(root => pathWithin(path, root))) missing.push(`验证绑定未覆盖拟修改路径 ${path}`);
  }
  return { ...plan, writablePaths: [...writablePaths], readPaths, missing };
}
