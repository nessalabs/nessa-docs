import { lstatSync, opendirSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_LIMITS, STATE_DIRECTORY } from '../catalog.js';

const QUIET_MS = 75;
const ROOT_RETRY_MS = 500;
// Per root: 512 state directories plus two recovery anchors, at catalog depth.
// Each reconciliation inspects at most four directory entries per catalog file slot.
const MAX_WATCHED_DIRECTORIES = 512 + 2;
const MAX_SCAN_ENTRIES = DEFAULT_LIMITS.maxFiles * 4;

export type DocsWatchStatus = 'active' | 'partial' | 'unavailable';

interface Subscription {
  readonly changed: () => void;
  readonly statusChanged?: (status: DocsWatchStatus) => void;
}

interface WatchedDirectory {
  readonly path: string;
  readonly identity: string;
  readonly handle: FSWatcher;
}

function directoryIdentity(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory() && realpathSync.native(path) === path) return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

function watchProject(root: string) {
  const state = join(root, STATE_DIRECTORY);
  const docs = dirname(state);
  const directories = new Map<string, WatchedDirectory>();
  const subscribers = new Set<Subscription>();
  const pending = new Set<WatchedDirectory>();
  let timer: NodeJS.Timeout | undefined;
  let rootRetry: NodeJS.Timeout | undefined;
  let rescan = false;
  let status: DocsWatchStatus = 'unavailable';

  function schedule() {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flush, QUIET_MS).unref();
  }

  function flush() {
    timer = undefined;
    let changed = false;
    const previousStatus = status;
    for (const entry of pending) {
      if (directoryIdentity(entry.path) === entry.identity) changed = true;
      else rescan = true;
    }
    pending.clear();
    if (rescan) changed = reconcile() || changed;
    rescan = false;
    if (changed || status !== previousStatus) {
      for (const subscriber of [...subscribers]) {
        if (status !== previousStatus && subscribers.has(subscriber)) subscriber.statusChanged?.(status);
        if (changed && subscribers.has(subscriber)) subscriber.changed();
      }
    }
  }

  function remove(entry: WatchedDirectory) {
    directories.delete(entry.path);
    entry.handle.close();
  }

  function retryMissingRoot() {
    if (rootRetry !== undefined) return;
    rootRetry = setTimeout(() => {
      rootRetry = undefined;
      if (directoryIdentity(root) === undefined) {
        retryMissingRoot();
        return;
      }
      rescan = true;
      schedule();
    }, ROOT_RETRY_MS).unref();
  }

  function cancelRootRetry() {
    if (rootRetry === undefined) return;
    clearTimeout(rootRetry);
    rootRetry = undefined;
  }

  function start(path: string, identity: string): WatchedDirectory | undefined {
    if (directoryIdentity(path) !== identity) return undefined;
    const child = path === root ? basename(docs) : path === docs ? basename(state) : null;
    let handle: FSWatcher;
    try {
      handle = watch(path, { persistent: false }, (event, name) => {
        if (directories.get(path) !== entry) return;
        if (child !== null && (event !== 'rename' || (name !== null && name !== child && name !== basename(path)))) return;
        if (child === null || name === child) pending.add(entry);
        if (event === 'rename') rescan = true;
        schedule();
      });
    } catch {
      return undefined;
    }
    const entry = { path, identity, handle };
    handle.on('error', () => {
      if (directories.get(path) !== entry) return;
      remove(entry);
      rescan = true;
      schedule();
    });
    if (directoryIdentity(path) === identity) return entry;
    handle.close();
    return undefined;
  }

  function reconcile(): boolean {
    const wanted = new Map<string, string>();
    const queue = [{ path: root, depth: 0 }];
    let remaining = MAX_SCAN_ENTRIES;
    let partial = false;
    for (const { path, depth } of queue) {
      const identity = directoryIdentity(path);
      if (identity === undefined) {
        partial = true;
        continue;
      }
      wanted.set(path, identity);
      if (path === root) queue.push({ path: docs, depth: 0 });
      else if (path === docs) queue.push({ path: state, depth: 0 });
      else {
        if (remaining === 0 || queue.length >= MAX_WATCHED_DIRECTORIES) {
          partial = true;
          continue;
        }
        try {
          const listing = opendirSync(path);
          try {
            while (remaining > 0 && queue.length < MAX_WATCHED_DIRECTORIES) {
              const entry = listing.readSync();
              if (entry === null) break;
              remaining -= 1;
              if (!entry.isDirectory()) continue;
              if (depth === DEFAULT_LIMITS.maxDepth) partial = true;
              else queue.push({ path: join(path, entry.name), depth: depth + 1 });
            }
          } finally {
            listing.closeSync();
          }
        } catch {
          partial = true;
        }
      }
    }

    let changed = false;
    for (const entry of directories.values()) {
      if (wanted.get(entry.path) === entry.identity) continue;
      remove(entry);
      changed = true;
    }
    for (const [path, identity] of wanted) {
      if (directories.has(path)) continue;
      const entry = start(path, identity);
      if (entry === undefined) {
        partial = true;
        continue;
      }
      directories.set(path, entry);
      changed = true;
    }
    if (!directories.has(root) || !directories.has(docs) || !directories.has(state)) status = 'unavailable';
    else status = partial || remaining === 0 ? 'partial' : 'active';
    if (!wanted.has(root) || (!directories.has(root) && directoryIdentity(root) === undefined)) retryMissingRoot();
    else cancelRootRetry();
    return changed;
  }

  reconcile();
  return {
    subscribers,
    get status() { return status; },
    close() {
      subscribers.clear();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      cancelRootRetry();
      pending.clear();
      for (const entry of directories.values()) remove(entry);
    },
  };
}

export function createDocsWatcher() {
  const projects = new Map<string, ReturnType<typeof watchProject>>();
  let closed = false;
  return {
    subscribe(projectRoot: string, changed: () => void, statusChanged?: Subscription['statusChanged']): () => void {
      if (closed) {
        statusChanged?.('unavailable');
        return () => {};
      }
      let project = projects.get(projectRoot);
      if (project === undefined) {
        project = watchProject(projectRoot);
        projects.set(projectRoot, project);
      }
      const watching = project;
      const subscription = { changed, statusChanged };
      watching.subscribers.add(subscription);
      const unsubscribe = () => {
        if (!watching.subscribers.delete(subscription) || watching.subscribers.size !== 0) return;
        projects.delete(projectRoot);
        watching.close();
      };
      try {
        statusChanged?.(watching.status);
      } catch (error) {
        unsubscribe();
        throw error;
      }
      return unsubscribe;
    },
    close(): void {
      closed = true;
      for (const project of projects.values()) project.close();
      projects.clear();
    },
  };
}
