import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

for (const entry of ['bin/cccp.mjs', 'src/cli.mjs']) {
  test(entry + ' outside Git, relative paths and exit codes', t => {
    const cwd = mkdtempSync(join(tmpdir(), 'cccp 路径 '));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const run = (expected, ...args) => {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('../' + entry, import.meta.url)), ...args],
        { cwd, encoding: 'utf8' });
      assert.equal(result.status, expected, result.stderr);
      return expected ? result.stderr : result.stdout;
    };
    assert.match(run(0, '--version'), /0\.3\.0 .*protocol 1\.0/);
    assert.match(run(0, '--help'), /validate/);
    assert.match(run(2, '--version', 'extra'), /Usage/);
    assert.deepEqual(readdirSync(cwd), []);
    writeFileSync(join(cwd, 'intent.json'), '{"id":"i","objective":"read"}');
    assert.equal(run(0, 'validate', 'Intent', 'intent.json').trim(), 'Intent: valid');
    assert.deepEqual(JSON.parse(run(0, 'discover', '.')).related_files, ['intent.json']);
    assert.match(run(1, 'validate', 'Decision', 'intent.json'), /INVALID_SCHEMA/);
    writeFileSync(join(cwd, 'intent.json'), 'secret-test-token');
    assert.doesNotMatch(run(1, 'validate', 'Intent', 'intent.json'), /secret-test-token/);
  });
}
