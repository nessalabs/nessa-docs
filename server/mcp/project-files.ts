import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { projectPath } from '../../shared/projects.js';
import { STATE_DIRECTORY } from '../catalog.js';
import type { RepositoryFiles } from '../files.js';
import { isInside } from '../path-containment.js';
import { CONFIG_FILE } from '../project-config.js';

export const PROJECT_ROOT = '/project';
const STATE_ROOT = `${PROJECT_ROOT}/${STATE_DIRECTORY}`;
const sameEntry = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino;
const regular = (info: Stats) => info.isFile() && info.nlink === 1;
export class ProjectBoundaryChanged extends Error {}

async function entry(path: string): Promise<Stats | null> {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function openProjectFiles(configured: string) {
  const chosen = projectPath(configured);
  if (chosen === null) throw new Error('NESSA_DOCS_MCP_PROJECT must be an absolute local project path.');
  const projectRoot = await realpath(chosen).catch(() => null);
  if (projectRoot === null || projectRoot === '/') throw new Error('Choose one readable Nessa Docs project directory.');
  const docsState = join(projectRoot, STATE_DIRECTORY);
  const parents = [projectRoot, dirname(docsState), docsState];
  const original = await Promise.all(parents.map(entry));
  if (!original.every((info) => info?.isDirectory()) || await realpath(docsState).catch(() => null) !== docsState) {
    throw new Error('The project must have a real docs/state directory, not a symlink.');
  }

  const assertRoot = async () => {
    const current = await Promise.all(parents.map(entry));
    if (!current.every((info, index) => info?.isDirectory() && sameEntry(info, original[index]!)) || await realpath(docsState).catch(() => null) !== docsState) {
      throw new ProjectBoundaryChanged('The selected docs/state directory changed or is no longer readable. Restart MCP to select it again.');
    }
  };

  const physical = (virtual: string): string | null => {
    if (virtual === STATE_ROOT) return docsState;
    if (!virtual.startsWith(`${STATE_ROOT}/`)) return null;
    const rest = virtual.slice(STATE_ROOT.length + 1);
    return rest.split('/').some((part) => !part || part.startsWith('.') || part.includes('\\') || part.includes('\0'))
      ? null : join(docsState, rest);
  };
  const checkedEntry = async (path: string) => {
    await assertRoot();
    if (path === docsState) return entry(path);
    const segments = relative(docsState, path).split(sep);
    let parent = docsState;
    for (const component of segments.slice(0, -1)) {
      parent = join(parent, component);
      if (!(await entry(parent))?.isDirectory()) return null;
    }
    const result = await entry(path);
    return await realpath(parent).catch(() => null) === parent ? result : null;
  };

  const openedPath = (fd: number) => process.platform === 'linux' ? `/proc/self/fd/${fd}` : null;
  const staysInside = async (fd: number, path: string) => {
    const opened = openedPath(fd);
    return opened === null || await realpath(opened).catch(() => null) === path;
  };

  const files: RepositoryFiles = {
    async inspect(virtual) {
      if (virtual === PROJECT_ROOT) return { kind: 'directory', realPath: virtual };
      const path = physical(virtual);
      if (path === null) return { kind: 'missing' };
      const info = await checkedEntry(path);
      if (!info) return { kind: 'missing' };
      if (info.isSymbolicLink()) {
        const target = await readlink(path).catch(() => null);
        if (target !== null && !isInside(resolve(dirname(path), target), docsState)) return { kind: 'other', realPath: '/blocked-symlink' };
      }
      const kind = info.isDirectory() ? 'directory' : regular(info) ? 'file' : 'other';
      return { kind, realPath: virtual };
    },
    async list(virtual) {
      const path = physical(virtual);
      if (path === null) return [];
      const before = await checkedEntry(path);
      if (!before?.isDirectory()) throw new Error('A documentation directory changed while reading. Retry after the edit finishes.');
      const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (!sameEntry(before, await handle.stat()) || !await staysInside(handle.fd, path)) throw new Error('A documentation directory changed while reading.');
        const entries = await readdir(openedPath(handle.fd) ?? path, { withFileTypes: true });
        const after = await checkedEntry(path);
        if (!after?.isDirectory() || !sameEntry(before, after) || !await staysInside(handle.fd, path)) {
          throw new Error('A documentation directory changed while reading.');
        }
        return entries.map((item) => ({
          name: item.name,
          kind: item.isSymbolicLink() ? 'symlink' : item.isDirectory() ? 'directory' : item.isFile() ? 'file' : 'other',
        }));
      } finally { await handle.close(); }
    },
    async readText(virtual, maxBytes, boundary) {
      const refused = { kind: 'unreadable', reason: 'not a readable regular file inside the selected docs/state' } as const;
      const path = physical(virtual);
      const relative = posix.relative(PROJECT_ROOT, virtual);
      if (!path || !virtual.startsWith(`${boundary}/`) || !(relative === CONFIG_FILE || /\.md$/i.test(relative) || /^docs\/state\/tla\/.+\.(tla|cfg)$/.test(relative))) return refused;
      const before = await checkedEntry(path);
      if (!before || !regular(before)) return refused;
      if (before.size > maxBytes) return { kind: 'too-large', size: before.size };
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!handle) return refused;
      try {
        const opened = await handle.stat();
        if (!regular(opened) || !sameEntry(before, opened) || opened.size > maxBytes || !await staysInside(handle.fd, path)) return refused;
        const bytes = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) return refused;
          offset += bytesRead;
        }
        const after = await checkedEntry(path);
        if (!after || !regular(after) || !sameEntry(opened, after) || opened.size !== after.size
          || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs || !await staysInside(handle.fd, path)) return refused;
        const text = bytes.toString('utf8');
        return bytes.equals(Buffer.from(text, 'utf8')) ? { kind: 'text', text } : { kind: 'unreadable', reason: 'not valid UTF-8' };
      } finally { await handle.close(); }
    },
  };
  await assertRoot();
  return { files, projectRoot, docsState };
}
