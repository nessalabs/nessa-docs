import { mkdirSync, opendirSync, readdirSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS } from '../catalog.js';
import { createDocsWatcher } from './watch.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, opendirSync: vi.fn(fs.opendirSync), watch: vi.fn(fs.watch) };
});

const cleanup: string[] = [];
const watchers: ReturnType<typeof createDocsWatcher>[] = [];

async function fixture() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'nessa-docs-watch-')));
  cleanup.push(temp);
  const root = join(temp, 'project');
  const docs = join(root, 'docs');
  const state = join(docs, 'state');
  const page = join(state, 'nested', 'README.md');
  const outside = join(temp, 'outside');
  await mkdir(join(state, 'nested'), { recursive: true });
  await mkdir(outside);
  await writeFile(page, 'original');
  const observing = createDocsWatcher();
  watchers.push(observing);
  return { root, docs, state, page, outside, observing };
}

function handles(): FSWatcher[] {
  return vi.mocked(watch).mock.results.flatMap((entry) => entry.type === 'return' ? [entry.value] : []);
}

afterEach(async () => {
  for (const observing of watchers.splice(0)) observing.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(watch).mockReset();
  vi.mocked(opendirSync).mockReset();
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

it('debounces successive recursive edits and continues after atomic file replacement', async () => {
  const { root, page, observing } = await fixture();
  const changed = vi.fn();
  observing.subscribe(root, changed);

  writeFileSync(page, 'one');
  writeFileSync(page, 'two');
  writeFileSync(`${page}.tmp`, 'replacement');
  renameSync(`${page}.tmp`, page);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  await wait(160);
  expect(changed).toHaveBeenCalledTimes(1);

  await writeFile(page, 'another edit');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
});

it.each(['state', 'docs'] as const)('recovers when the %s directory disappears and is recreated', async (boundary) => {
  const { root, docs, state, page, outside, observing } = await fixture();
  const changed = vi.fn();
  observing.subscribe(root, changed);
  const detached = join(outside, 'detached');
  await rename(boundary === 'docs' ? docs : state, detached);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

  const movedState = boundary === 'docs' ? join(detached, 'state') : detached;
  await writeFile(join(movedState, 'nested', 'README.md'), 'outside the tree');
  await wait(160);
  expect(changed).toHaveBeenCalledTimes(1);

  await mkdir(join(state, 'nested'), { recursive: true });
  await writeFile(page, 'new tree');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  await writeFile(page, 'live inside the new tree');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
});

it('recovers on the same subscription after the project root moves away and returns', async () => {
  const { root, docs, state, page, outside, observing } = await fixture();
  const changed = vi.fn();
  const status = vi.fn();
  observing.subscribe(root, changed, status);
  expect(status.mock.calls).toEqual([['active']]);
  await writeFile(page, 'before the move');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

  const moved = join(outside, 'moved-project');
  await rename(root, moved);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  expect(status.mock.calls).toEqual([['active'], ['unavailable']]);
  await symlink(moved, root);
  await writeFile(page, 'outside through the symlink');
  await wait(650);
  expect(changed).toHaveBeenCalledTimes(2);

  await unlink(root);
  await rename(moved, root);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3), { timeout: 2_000 });
  await writeFile(page, 'after restoration');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(4));
  expect(status.mock.calls).toEqual([['active'], ['unavailable'], ['active']]);
  const expected = [root, docs, state, join(state, 'nested')];
  expect(vi.mocked(watch).mock.calls.map(([path]) => path)).toEqual([...expected, ...expected]);
});

it.each(['unsubscribe', 'close'] as const)('clears the sole missing-root retry on %s', async (stop) => {
  const { root, outside, observing } = await fixture();
  const moved = join(outside, 'moved-project');
  await rename(root, moved);
  vi.useFakeTimers();
  const changed = vi.fn();
  const unsubscribe = observing.subscribe(root, changed);
  vi.advanceTimersByTime(5_000);
  expect(vi.getTimerCount()).toBe(1);
  expect(vi.mocked(watch)).not.toHaveBeenCalled();

  if (stop === 'close') observing.close();
  else unsubscribe();
  await rename(moved, root);
  vi.runAllTimers();
  expect(vi.getTimerCount()).toBe(0);
  expect(vi.mocked(watch)).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it('does not observe unrelated paths or descend through a symlink beneath docs/state', async () => {
  const { root, docs, state, page, outside, observing } = await fixture();
  await symlink(outside, join(state, 'escape'));
  const changed = vi.fn();
  observing.subscribe(root, changed);

  await writeFile(join(root, 'project.txt'), 'ignored');
  await writeFile(join(docs, 'other.md'), 'ignored');
  await writeFile(join(outside, 'outside.md'), 'ignored');
  await wait(160);
  expect(changed).not.toHaveBeenCalled();

  await writeFile(page, 'inside');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
});

it.each(['docs', 'state'] as const)('fails closed when %s is replaced with a symlink, then resumes on a real tree', async (boundary) => {
  const { root, docs, state, page, outside, observing } = await fixture();
  const changed = vi.fn();
  observing.subscribe(root, changed);
  const escaped = boundary === 'docs' ? docs : state;
  const target = join(outside, 'target');
  await rename(escaped, target);
  await symlink(target, escaped);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

  const movedState = boundary === 'docs' ? join(target, 'state') : target;
  await writeFile(join(movedState, 'nested', 'README.md'), 'outside via symlink');
  await wait(160);
  expect(changed).toHaveBeenCalledTimes(1);

  await unlink(escaped);
  await mkdir(join(state, 'nested'), { recursive: true });
  await writeFile(page, 'restored');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  await writeFile(page, 'observed after restoration');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
});

it('shares directory handles per root until the last subscription leaves', async () => {
  const { root, page, observing } = await fixture();
  const changed = vi.fn();
  const unsubscribeFirst = observing.subscribe(root, changed);
  const open = handles();
  const closes = open.map((handle) => vi.spyOn(handle, 'close'));
  expect(open).toHaveLength(4);
  const unsubscribeSecond = observing.subscribe(root, changed);
  expect(handles()).toEqual(open);
  unsubscribeFirst();
  unsubscribeFirst();
  expect(closes.every((close) => close.mock.calls.length === 0)).toBe(true);

  await writeFile(page, 'still watched');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  unsubscribeSecond();
  expect(closes.every((close) => close.mock.calls.length === 1)).toBe(true);
  const unsubscribeReplacement = observing.subscribe(root, changed);
  expect(handles()).toHaveLength(8);
  unsubscribeSecond();
  await writeFile(page, 'watched by fresh handles');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  unsubscribeReplacement();
});

it('caps the scan even when a single directory does not stop yielding files', async () => {
  const { root, state, observing } = await fixture();
  writeFileSync(join(state, 'flat.md'), 'flat');
  const file = readdirSync(state, { withFileTypes: true }).find((entry) => entry.name === 'flat.md')!;
  const listing = opendirSync(state);
  const read = vi.spyOn(listing, 'readSync').mockReturnValue(file);
  const close = vi.spyOn(listing, 'closeSync');
  vi.mocked(opendirSync).mockReturnValueOnce(listing);

  const status = vi.fn();
  observing.subscribe(root, vi.fn(), status);
  expect(status.mock.calls).toEqual([['partial']]);
  expect(read).toHaveBeenCalledTimes(DEFAULT_LIMITS.maxFiles * 4);
  expect(close).toHaveBeenCalledOnce();
  expect(vi.mocked(watch).mock.calls.map(([path]) => path)).toContain(state);
});

it('limits watch attempts across a wide tree without opening all child directories', async () => {
  const { root, state, observing } = await fixture();
  for (let index = 0; index < 600; index++) mkdirSync(join(state, `branch-${index}`));

  const status = vi.fn();
  observing.subscribe(root, vi.fn(), status);
  expect(status.mock.calls).toEqual([['partial']]);
  expect(vi.mocked(watch)).toHaveBeenCalledTimes(514);
  expect(vi.mocked(opendirSync)).toHaveBeenCalledExactlyOnceWith(state);
});

it('reports partial when a directory appears beyond the catalog depth, and active when removed', async () => {
  const { root, state, observing } = await fixture();
  const inRange = join(state, ...Array<string>(DEFAULT_LIMITS.maxDepth).fill('level'));
  const tooDeep = join(inRange, 'level');
  await mkdir(inRange, { recursive: true });

  const status = vi.fn();
  observing.subscribe(root, vi.fn(), status);
  expect(status.mock.calls).toEqual([['active']]);
  await mkdir(tooDeep);
  await vi.waitFor(() => expect(status.mock.calls).toEqual([['active'], ['partial']]));
  const paths = vi.mocked(watch).mock.calls.map(([path]) => path);
  expect(paths).toContain(inRange);
  expect(paths).not.toContain(tooDeep);
  await rm(tooDeep, { recursive: true });
  await vi.waitFor(() => expect(status.mock.calls).toEqual([['active'], ['partial'], ['active']]));
});

it('distinguishes failed directory loads and nested watch failures from complete coverage', async () => {
  const { root, observing } = await fixture();
  const status = vi.fn();
  vi.useFakeTimers();
  vi.mocked(opendirSync).mockImplementationOnce(() => { throw new Error('unreadable'); });
  observing.subscribe(root, vi.fn(), status);
  expect(status.mock.calls).toEqual([['partial']]);
  const stateHandle = handles().at(-1)!;

  stateHandle.emit('change', 'rename', 'nested');
  vi.runAllTimers();
  expect(status.mock.calls).toEqual([['partial'], ['active']]);
  vi.mocked(watch).mockImplementationOnce(() => { throw new Error('watch capacity reached'); });
  handles().at(-1)!.emit('error', new Error('nested watch failed'));
  vi.runAllTimers();
  expect(status.mock.calls).toEqual([['partial'], ['active'], ['partial']]);

  stateHandle.emit('change', 'rename', 'nested');
  vi.runAllTimers();
  stateHandle.emit('change', 'rename', 'nested');
  vi.runAllTimers();
  expect(status.mock.calls).toEqual([['partial'], ['active'], ['partial'], ['active']]);
});

it('is unavailable when a required recovery anchor cannot be watched', async () => {
  const { root, observing } = await fixture();
  const status = vi.fn();
  vi.mocked(watch).mockImplementationOnce(() => { throw new Error('cannot watch the root'); });
  observing.subscribe(root, vi.fn(), status);
  expect(status.mock.calls).toEqual([['unavailable']]);
});

it('reconciles an errored handle and ignores later events from that handle', async () => {
  const { root, observing } = await fixture();
  const changed = vi.fn();
  vi.useFakeTimers();
  observing.subscribe(root, changed);
  const old = handles().at(-1)!;
  const close = vi.spyOn(old, 'close');

  old.emit('error', new Error('watch failed'));
  vi.runAllTimers();
  expect(close).toHaveBeenCalledOnce();
  expect(handles()).toHaveLength(5);
  expect(changed).toHaveBeenCalledOnce();

  old.emit('change', 'change', 'README.md');
  expect(vi.getTimerCount()).toBe(0);
  handles().at(-1)!.emit('change', 'change', 'README.md');
  vi.runAllTimers();
  expect(changed).toHaveBeenCalledTimes(2);
});

it('cancels queued notifications on unsubscribe or close and isolates subscribed roots', async () => {
  const first = await fixture();
  const second = await fixture();
  const changedFirst = vi.fn();
  const changedSecond = vi.fn();
  vi.useFakeTimers();
  const unsubscribe = first.observing.subscribe(first.root, changedFirst);
  const firstDirectory = handles().at(-1)!;
  first.observing.subscribe(second.root, changedSecond);
  const secondDirectory = handles().at(-1)!;
  const closes = handles().map((handle) => vi.spyOn(handle, 'close'));

  firstDirectory.emit('change', 'change', 'README.md');
  vi.runAllTimers();
  expect(changedFirst).toHaveBeenCalledTimes(1);
  expect(changedSecond).not.toHaveBeenCalled();

  firstDirectory.emit('change', 'rename', 'README.md');
  unsubscribe();
  expect(vi.getTimerCount()).toBe(0);
  secondDirectory.emit('change', 'change', 'README.md');
  expect(vi.getTimerCount()).toBe(1);
  first.observing.close();
  first.observing.close();
  expect(vi.getTimerCount()).toBe(0);
  expect(closes.every((close) => close.mock.calls.length === 1)).toBe(true);

  firstDirectory.emit('change', 'change', 'README.md');
  secondDirectory.emit('change', 'change', 'README.md');
  const late = first.observing.subscribe(first.root, changedFirst);
  late();
  vi.runAllTimers();
  expect(handles()).toHaveLength(8);
  expect(changedFirst).toHaveBeenCalledTimes(1);
  expect(changedSecond).not.toHaveBeenCalled();
});
