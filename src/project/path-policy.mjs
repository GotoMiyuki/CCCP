import { pathWithin } from '../authority.mjs';

export function protectedPath(candidate, protectedPaths = []) {
  if (process.platform === 'win32') {
    candidate = candidate.toLowerCase();
    protectedPaths = protectedPaths.map(path => path.toLowerCase());
  }
  return candidate === '.' || candidate.split('/').some(part => /^\.git$|^\.cccp$|^\.env(?:\.|$)/i.test(part))
    || protectedPaths.some(path => pathWithin(candidate, path) || pathWithin(path, candidate));
}
