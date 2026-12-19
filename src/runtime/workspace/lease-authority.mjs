import { readFile, writeFile, realpath, lstat, link, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { requireRuntime } from '../errors.mjs';
import { physicalIdentity } from '../../workspace/location.mjs';

// A registry can be selected through a different CCCP_HOME or a legacy entry.
// Anchor the single durable lease authority in Git metadata at task creation.
export async function claimLeaseAuthority(commonDirectory, database) {
  requireRuntime(database.durable, 'INVALID_WORKSPACE', 'Git execution requires a durable lease authority');
  const file = join(commonDirectory, 'cccp-lease-authority.json');
  const databasePath = await realpath(database.path);
  const claim = { version: 1, repository: commonDirectory, identity: await physicalIdentity(commonDirectory),
    database: databasePath, databaseIdentity: await physicalIdentity(databasePath) };
  const temporary = join(commonDirectory, `cccp-authority-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(claim) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    try { await link(temporary, file); return; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  requireRuntime((await lstat(file)).isFile(), 'REPOSITORY_AUTHORITY_CONFLICT', 'Lease authority marker is not a regular file');
  let prior;
  try { prior = JSON.parse(await readFile(file, 'utf8')); }
  catch { requireRuntime(false, 'REPOSITORY_AUTHORITY_CONFLICT', 'Lease authority could not be read. Reconcile the existing store before proceeding'); }
  requireRuntime(Object.keys(claim).every(key => claim[key] === prior?.[key]),
    'REPOSITORY_AUTHORITY_CONFLICT', 'Repository lease authority belongs to another store or identity. Reconcile the original store before proceeding');
}
