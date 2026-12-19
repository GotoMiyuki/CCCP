import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { validateFileChanges } from './contracts.mjs';
import { requireRuntime } from './errors.mjs';
import { safeGit } from '../safe-git.mjs';
import { pathWithin } from '../authority.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const inside = (root, target) => {
  const rel = relative(root, target);
  return (rel === '' || !rel.startsWith('..') && !isAbsolute(rel));
};

export async function captureAgentFiles(repository, input, { requireExpected = false } = {}) {
  const changes = validateFileChanges(input), root = await realpath(repository), files = []; let bytes = 0;
  for (const change of changes) {
    const target = resolve(root, ...change.path.split('/'));
    requireRuntime(inside(root, target) && inside(root, await realpath(dirname(target))), 'AUTHORITY_BOUNDARY_EXCEEDED', 'Agent file escapes repository');
    try {
      const stat = await lstat(target);
      requireRuntime(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'UNSAFE_MOUNT', 'Agent file must be a regular unlinked file');
      const content = await readFile(target); bytes += content.length;
      requireRuntime(bytes <= 2 * 1024 * 1024, 'INVALID_RUNTIME_CONTRACT', 'Agent diff input exceeds 2 MiB');
      if (requireExpected) requireRuntime(content.equals(Buffer.from(change.content, 'utf8')), 'AGENT_CHANGE_MISMATCH', 'Applied file content differs from Agent candidate');
      files.push({ path: change.path, exists: true, content_hash: sha256(content), content_base64: content.toString('base64') });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      requireRuntime(!requireExpected, 'AGENT_CHANGE_MISMATCH', 'Agent output file was not created');
      files.push({ path: change.path, exists: false, content_hash: null, content_base64: null });
    }
  }
  return files;
}

export function agentFileDelta({ sourceRunId, before, after }) {
  requireRuntime(typeof sourceRunId === 'string' && sourceRunId.length > 0 && before.length === after.length, 'INVALID_RUNTIME_CONTRACT', 'Invalid Agent delta binding');
  return { format: 'cccp-file-delta-v1', source_run_id: sourceRunId, changes: after.map((file, index) => ({ path: file.path,
    before_exists: before[index].exists, before_hash: before[index].content_hash, before_content_base64: before[index].content_base64,
    after_exists: file.exists, after_hash: file.content_hash, after_content_base64: file.content_base64,
    changed: before[index].content_hash !== file.content_hash })) };
}

// Review the net changes against the approved commit, including earlier
// revision cycles. The current candidate delta remains independently recorded.
export async function baselineFileDelta(repository, baseRevision, paths, sourceRunId) {
  requireRuntime(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRevision), 'INVALID_WORKSPACE', 'A pinned Git commit is required');
  const git = async args => (await safeGit(repository, ['--literal-pathspecs', ...args], { readOnly: true })).stdout;
  const [tracked, untracked, baseFiles] = await Promise.all([
    git(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseRevision, '--', ...paths]),
    git(['ls-files', '--others', '-z', '--', ...paths]),
    git(['ls-tree', '-r', '--name-only', '-z', baseRevision, '--', ...paths]),
  ]);
  const changed = [...new Set((tracked + untracked).split('\0').filter(Boolean))].sort();
  requireRuntime(changed.every(path => paths.some(root => pathWithin(path, root))), 'AUTHORITY_BOUNDARY_EXCEEDED', 'Net difference exceeds approved write paths');
  const listed = new Set(baseFiles.split('\0').filter(Boolean));
  if (!changed.length) return { ...agentFileDelta({ sourceRunId, before: [], after: [] }), base_revision: baseRevision };
  const after = await captureAgentFiles(repository, changed.map(path => ({ path, content: '' })));
  const before = [];
  let bytes = 0;
  for (const path of changed) {
    if (!listed.has(path)) before.push({ path, exists: false, content_hash: null, content_base64: null });
    else {
      const { stdout: content } = await safeGit(repository, ['show', `${baseRevision}:${path}`], { readOnly: true, encoding: 'buffer' });
      bytes += content.length;
      requireRuntime(bytes <= 2 * 1024 * 1024, 'INVALID_RUNTIME_CONTRACT', 'Baseline difference exceeds 2 MiB');
      before.push({ path, exists: true, content_hash: sha256(content), content_base64: content.toString('base64') });
    }
  }
  return { ...agentFileDelta({ sourceRunId, before, after }), base_revision: baseRevision };
}

// Give reviewers readable source alongside references to the original verified artifact.
export function readableReviewInput(input, { maxContentBytes = 128 * 1024 } = {}) {
  if (!Array.isArray(input.artifacts)) return input;
  const readable_diffs = input.artifacts.flatMap(artifact => {
    if (artifact.type !== 'DIFF' || artifact.content.length > maxContentBytes) return [];
    let delta;
    try { delta = JSON.parse(artifact.content); } catch { return []; }
    if (delta?.format !== 'cccp-file-delta-v1' || !Array.isArray(delta.changes)) return [];
    const decode = value => typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : null;
    const observed = delta.baseline_delta?.changes ?? delta.changes;
    return [{ artifact_ref: artifact.artifact_ref, ...(delta.baseline_delta ? { base_revision: delta.baseline_delta.base_revision } : {}),
      files: observed.filter(change => change?.changed).map(change => ({
      path: change.path, before: decode(change.before_content_base64), after: decode(change.after_content_base64),
    })) }];
  });
  return readable_diffs.length ? { ...input, readable_diffs } : input;
}
