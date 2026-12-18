import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assert } from '../contracts.mjs';
import { runChat, showTask } from '../chat/cli.mjs';
import { saveSetup, writeSharedConfig } from '../project/config.mjs';
import { projectContext, projectSession, publicLocation, doctor, sessionSummary, sessions, taskById, tasks, taskService } from '../application/project.mjs';
import { redact } from './redact.mjs';
import { reassociateRepository } from '../workspace/registry.mjs';

const print = value => console.log(redact(typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
function noArgs(args) {
  assert(!args.length, 'INVALID_USAGE', '该命令不接受额外参数。请使用 cccp --help');
}
async function choose(prompt) {
  assert(process.stdin.isTTY, 'INVALID_USAGE', '非交互环境需要显式参数');
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await reader.question(prompt)).trim(); }
  finally { reader.close(); }
}

async function setup(args) {
  const { values } = parseArgs({ args, options: { provider: { type: 'string' }, model: { type: 'string' },
    'model-env': { type: 'string' }, 'api-key-env': { type: 'string' } } });
  const provider = values.provider ?? await choose('选择讨论 Provider (openai-responses / deepseek-responses)：');
  const file = await saveSetup({ provider, ...(values.model ? { model: values.model } : {}),
    ...(values['model-env'] ? { model_env: values['model-env'] } : {}),
    ...(values['api-key-env'] ? { api_key_env: values['api-key-env'] } : {}) });
  print(`全局配置已保存到 ${file}。凭据从配置的环境变量读取，请用 cccp doctor 检查。`);
}

async function start(context, id) {
  const project = projectSession(context);
  const layout = context.registration.layout;
  const refreshProject = async prior => {
    const source = await projectContext({ cwd: prior.repository, home: context.home });
    const current = projectSession(source);
    assert(current.repositoryId === prior.repositoryId && current.sourceIdentity === prior.sourceIdentity,
      'SESSION_SCOPE_MISMATCH', '会话来源 worktree 身份已变化');
    return current;
  };
  return runChat({ args: id ? ['--resume', id] : [], databasePath: layout.chat, portable: {
    config: context.config, project, refreshProject,
    handoffOptions: { runtimePath: layout.runtime, worktreeRoot: layout.worktrees },
  } });
}

export async function portable(command, args) {
  if (command === 'setup') return setup(args);
  if (command === 'init') {
    if (args.length === 2 && args[0] === '--reassociate') {
      const context = await projectContext({ config: false });
      context.registration = await reassociateRepository(context.location, args[1], { home: context.home, cwd: process.cwd() });
      return print({ ...publicLocation(context), archivedRepositoryId: context.registration.archivedRepositoryId });
    }
    assert(!args.length || args.length === 1 && args[0] === '--shared', 'INVALID_USAGE', '用法：cccp init [--shared]');
    const context = await projectContext({ register: true });
    if (args.length) {
      await writeSharedConfig(context.location, context.config, print);
      print('项目配置已写入。');
    }
    return print(publicLocation(context));
  }
  if (command === undefined) {
    const context = await projectContext({ register: true });
    print(publicLocation(context));
    return start(context);
  }
  if (command === 'resume') {
    assert(args.length <= 1, 'INVALID_USAGE', '用法：cccp resume [session-id]');
    const context = await projectContext();
    const list = await sessions(context);
    assert(list.length, 'SESSION_NOT_FOUND', '当前项目暂无已保存会话，请运行 cccp');
    let id = args[0];
    if (!id) {
      print(list.map(sessionSummary));
      id = await choose('输入要恢复的会话 ID：');
    }
    assert(list.some(session => session.id === id), 'SESSION_NOT_FOUND', '当前项目找不到此会话 ID');
    return start(context, id);
  }
  if (['doctor', 'config', 'discover'].includes(command)) {
    noArgs(args);
    const context = await projectContext();
    if (command === 'doctor') return print(await doctor(context));
    if (command === 'discover') return print({ ...publicLocation(context), environment: context.config.discovery,
      verification: context.config.project.verification });
    const { config } = context;
    return print({ project: config.project, sources: config.sources, discovered: config.discovery, discussion: {
      provider: config.chat.provider, model: config.chat.model ?? null, apiKeyEnv: config.chat.apiKeyEnv,
      credential: config.chat.apiKey ? '已配置' : '缺失', source: config.globalFile,
    }, execution: config.execution, bindings: config.bindings });
  }
  const context = await projectContext({ config: false });
  if (command === 'status' || command === 'tasks') {
    noArgs(args);
    const list = await tasks(context);
    const summary = list.map(({ task, ...session }) => ({ ...session, state: task?.state ?? '批准已保存，任务尚未提交或结果待对账',
      worktree: task?.workspace ?? null, unsettled: task?.unsettled ?? [] }));
    if (command === 'status') return print({ ...publicLocation(context), sessions: (await sessions(context)).map(sessionSummary), tasks: summary });
    return print(summary);
  }
  if (command === 'task') {
    assert(args.length === 2 && args[0] === 'show', 'INVALID_USAGE', '用法：cccp task show <task-id>');
    const session = await taskById(context, args[1]);
    return showTask(print, session.approval, await taskService(context).inspect(session.approval));
  }
  if (['run', 'accept', 'defer', 'recover', 'diff', 'review', 'export'].includes(command)) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      ...(command === 'accept' || command === 'defer' ? { reason: { type: 'string' } } : {}),
      ...(command === 'export' ? { output: { type: 'string' } } : {}),
    } });
    assert(positionals.length === 1, 'INVALID_USAGE', `用法：cccp ${command} <task-id>`);
    const session = await taskById(context, positionals[0]);
    const approval = session.approval, service = taskService(context);
    if (command === 'run') {
      print(`使用已批准的执行计划。模型服务 ${approval.executionPlan?.provider ?? '日期示例'} 会收到已授权的源码、决策、规格和验证证据。`);
      return showTask(print, approval, await service.run(approval, { env: process.env, progress: print }));
    }
    if (command === 'recover') return showTask(print, approval, await service.recover(approval, { env: process.env, progress: print }));
    if (command === 'accept' || command === 'defer') {
      assert(values.reason?.trim(), 'INVALID_USAGE', '请输入 --reason <理由>');
      return showTask(print, approval, await service[command](approval, values.reason), false);
    }
    const task = await service.inspect(approval);
    assert(task?.state, 'TASK_NOT_COMMITTED', '任务尚无已提交记录，请先对账');
    if (command === 'diff') return print({ taskId: task.id, baseCommit: approval.baseCommit,
      resultCommit: task.resultCommit, worktree: task.workspace, drift: task.drift, files: task.diff, evidence: task.evidenceIndex.filter(item => item.type === 'DIFF') });
    if (command === 'review') return showTask(print, approval, task);
    assert(values.output, 'INVALID_USAGE', '用法：cccp export <task-id> --output <file>');
    const file = resolve(values.output);
    // Default export contains references and verification outcomes, never raw Agent transcripts or source/test output.
    const data = { taskId: task.id, sessionId: session.id, state: task.state, baseCommit: approval.baseCommit,
      resultCommit: task.resultCommit, workspace: task.workspace, drift: task.drift, evidence: task.evidenceIndex,
      verification: task.tests.map(test => ({ id: test.operation_id, attempt: test.attempt_id, outcome: test.outcome, exitCode: test.result?.exit_code ?? null,
        image: test.result?.execution?.image, context: test.result?.execution?.context, paths: test.result?.execution?.paths,
        cwd: test.result?.execution?.cwd, argv: test.result?.execution?.argv,
        fingerprint: test.result?.repository_after?.fingerprint })),
      reviews: task.reviews.map(review => ({ id: review.id, level: review.review_level, decision: review.decision,
        requirements: review.requirements.map(({ requirement_id, status, evidence }) => ({ requirement_id, status, evidence })) })),
      acceptance: task.acceptance ? { time: task.acceptance.timestamp, actor: task.acceptance.actor.id } : null,
      deferred: task.lastDeferral?.timestamp ?? null, unsettled: task.unsettled };
    await writeFile(file, redact(JSON.stringify(data, null, 2)) + '\n', { flag: 'wx', mode: 0o600 });
    return print(`已导出 ${file}`);
  }
  assert(false, 'INVALID_USAGE', '命令暂不可用。请使用 cccp --help');
}
