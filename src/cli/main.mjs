import { readFile } from 'node:fs/promises';
import { check } from '../contracts.mjs';
import { discover } from '../repository.mjs';
import { redact } from './redact.mjs';

const help = `CCCP · 核心命令需要 Node.js 22+，完整聊天环境需要 24.14+
Usage: cccp --help | --version
       cccp discover <repository>
       cccp validate <ContractName> <file.json>
       cccp [resume [session-id]]
       cccp setup | doctor | init [--shared] | config | discover
       cccp init --reassociate <old-repository-id>
       cccp status | tasks | task show <id>
       cccp run | diff | review | recover <id>
       cccp accept | defer <id> --reason <reason>
       cccp export <id> --output <file>

discover  读取指定目录并输出 Discovery JSON
validate  在本地校验协议契约`;

export async function main([command, ...args], { legacy = false } = {}) {
  const usage = legacy ? 'Usage: node src/cli.mjs discover <repository> | validate <ContractName> <file.json> | --help | --version' : help;
  try {
    if (!args.length && ['--help', '-h'].includes(command)) {
      console.log(usage);
    } else if (!args.length && ['--version', '-v'].includes(command)) {
      const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
      console.log(`CCCP ${version} (protocol 1.0)`);
    } else if (command === 'discover' && args.length === 1) {
      console.log(JSON.stringify(await discover(args[0]), null, 2));
    } else if (command === 'validate' && args.length === 2) {
      check(args[0], JSON.parse(await readFile(args[1], 'utf8')));
      console.log(`${args[0]}: valid`);
    } else if (!legacy && (command === undefined || ['setup', 'doctor', 'init', 'config', 'discover', 'resume', 'status', 'tasks', 'task',
      'run', 'diff', 'review', 'recover', 'accept', 'defer', 'export'].includes(command))) {
      const { portable } = await import('./portable.mjs');
      return await portable(command, args) ?? 0;
    } else {
      console.error(usage);
      return 2;
    }
    return 0;
  } catch (error) {
    // JSON.parse and Git errors can contain raw input or command arguments.
    const code = error instanceof SyntaxError ? 'INVALID_JSON' : error.code ?? 'ERROR';
    if (!legacy && !['validate'].includes(command) && !(command === 'discover' && args.length === 1)) {
      const id = command === 'task' ? args[1] : args[0];
      const reference = typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? ` · ID ${id}` : '';
      console.error(redact(`${command ?? 'session'} 失败 (${code})${reference}。 ${error.message}\n请按提示核对项目、配置及已保存的状态。`));
      return code === 'INVALID_USAGE' || String(code).startsWith('ERR_PARSE_ARGS') ? 2 : 1;
    }
    const hint = command === 'validate' ? '检查契约名、文件路径与 JSON 格式' :
      command === 'discover' ? '检查目录和 Git 状态后重试' : '请检查安装包';
    console.error(`${command} 失败 (${code})。未创建任务。${hint}。`);
    return 1;
  }
}
