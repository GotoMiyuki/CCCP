// Build a real v0.2.0 database and approved task using an exported baseline tree.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { safeGit } from '../../src/safe-git.mjs';

const [oldPath, directory] = process.argv.slice(2);
if (!oldPath || !directory) throw new Error('Specify the exported v0.2 source tree and a new test repository path');
const repository = resolve(directory);
await mkdir(repository);
await mkdir(join(repository, 'src'));
await writeFile(join(repository, '.gitignore'), '.cccp/\n');
await writeFile(join(repository, 'src/value.mjs'), 'export const value = 1;\n');
await safeGit(repository, ['init']);
await safeGit(repository, ['add', '.']);
await safeGit(repository, ['-c', 'user.name=CCCP Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base']);
const config = join(resolve(repository, '..'), 'legacy-config.json');
await writeFile(config, JSON.stringify({
  project: { repository, description: 'Legacy fixture', allowed_paths: ['src'], verification_commands: [['node', '--test']] },
  chatting_agent: { provider: 'deepseek-responses', model: 'fixture-model', model_env: 'CCCP_CHAT_MODEL', api_key_env: 'DEEPSEEK_API_KEY' },
}));
const { runChat } = await import(pathToFileURL(join(resolve(oldPath), 'src/chat/cli.mjs')));
const draft = { goal: 'Update value', approach: 'Modify constant', constraints: [], non_goals: [], acceptance_criteria: ['value is two'],
  suggested_paths: ['src/value.mjs'], questions: [] };
let output = '', request = 0;
await runChat({ args: ['--config', config], databasePath: join(repository, '.cccp', 'chat.sqlite'),
  env: { DEEPSEEK_API_KEY: 'fixture-key' }, input: Readable.from(['Discuss value\n/draft\n/approve 1\n/exit\n']),
  output: new Writable({ write(chunk, _encoding, cb) { output += chunk; cb(); } }),
  fetchImpl: async () => Response.json({ status: 'completed', model: 'fixture-model', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: request++ ? JSON.stringify(draft) : 'Understood.' }] }] }),
});
const id = output.match(/会话 ([a-f0-9-]{36})/)?.[1];
const task = output.match(/任务 ID：([a-f0-9-]{36})/)?.[1];
if (!id || !task || !output.includes('任务状态：DISCOVERY')) throw new Error('Old version did not create the expected durable task');
console.log(JSON.stringify({ repository, config, session: id, task, state: 'DISCOVERY' }));
