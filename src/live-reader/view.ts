import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { cutText, type CatalogResponse } from '../../shared/api';
import type { ReaderCommand, ReaderResult, ReaderResultCode, ReaderState } from '../../shared/live-reader';
import type { ProjectReads } from '../project-opening/read-port';
import { documentPath, isAgentPopState, navigate, parseRoute, traverseReaderHistory, type Route } from '../router';

type Page = NonNullable<ReaderState['page']>;
type Section = NonNullable<ReaderState['section']>;
type Chart = NonNullable<ReaderState['chart']>;
type ListedElement = NonNullable<ReaderState['selectedElement']>;
type Data = Extract<ReaderResult, { status: 'ok' }>['data'];

export interface ReaderViewInput {
  readonly projectId: string | null;
  readonly catalog: CatalogResponse | null;
  readonly route: Route;
  readonly documentId: string | null;
  readonly search?: ProjectReads['search'] | undefined;
}

interface DocumentView {
  readonly root: HTMLElement;
  readonly id: string;
  readonly location: string;
  readonly view: NonNullable<ReaderState['view']>;
  readonly sections: readonly Section[];
  readonly selected: Element | null;
  readonly source: { readonly from: Element; readonly path: string } | null;
  readonly setView: (view: 'details' | 'diagrams') => boolean;
  readonly goToSection: (anchor: string) => void;
  readonly closeDetail: () => void;
}

interface SearchView {
  readonly input: HTMLInputElement;
  readonly value: string;
  readonly outcome: 'pending' | 'ready' | 'failed';
  readonly setQuery: (text: string, signal: AbortSignal) => void;
}

interface ChartView {
  readonly element: HTMLElement;
  readonly target: string;
  readonly measure: () => Chart;
  readonly zoom: (level?: number) => void;
  readonly pan: (dx: number, dy: number) => void;
}

interface ElementAction {
  readonly kind: ListedElement['kind'];
  readonly label: string;
  readonly activate: (element: Element) => void;
  readonly sourcePath?: string | undefined;
  readonly documentId?: string | undefined;
  readonly target?: string | undefined;
}

interface ReaderView {
  execute(command: ReaderCommand, signal: AbortSignal): Promise<ReaderResult>;
  snapshot(): ReaderState | null;
  subscribe(listener: () => void): () => void;
  isAgentPopState(event: PopStateEvent): boolean;
}

const ReaderContext = createContext<ReturnType<typeof createReaderView> | null>(null);
export const ReaderViewProvider = ReaderContext.Provider;

export function useReaderView(input: ReaderViewInput): ReturnType<typeof createReaderView> {
  const view = useRef<ReturnType<typeof createReaderView> | null>(null);
  view.current ??= createReaderView();
  const reader = view.current;
  useLayoutEffect(() => reader.commitInput(input));
  return reader;
}

export function useReaderRegistry() {
  return useContext(ReaderContext);
}

export function useReaderElement<T extends Element>(action: ElementAction | null) {
  const reader = useReaderRegistry();
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    if (ref.current && action) return reader?.registerElement(ref.current, action);
  });
  return ref;
}

function displayed(element: Element): boolean {
  return element.isConnected && !element.closest('[inert], [hidden], dialog:not([open])')
    && element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
}

function readableElement(element: Element): boolean {
  if (!displayed(element)) return false;
  const modal = element.ownerDocument.querySelector('dialog:modal');
  return !modal || modal.contains(element);
}

function position(value: number) {
  return Math.min(1_000_000, Math.max(0, value));
}

function pageScroller(document: DocumentView): HTMLElement {
  const main = document.root.closest('main');
  return main && /auto|scroll/.test(getComputedStyle(main).overflowY)
    ? main : document.root.ownerDocument.scrollingElement as HTMLElement;
}

function anchorElements(document: DocumentView) {
  return [...document.root.querySelectorAll<HTMLElement>('article.document :is(h1,h2,h3,h4,h5,h6)[id]')];
}

function presentSection(section: Section): Section {
  return { ...section, heading: cutText(section.heading, 1000) };
}

function showSection(document: DocumentView): Section | null {
  const sections = new Map(document.sections.map((section) => [section.anchor, section]));
  const scroll = pageScroller(document);
  const top = scroll === document.root.ownerDocument.scrollingElement ? 0 : scroll.getBoundingClientRect().top;
  let requested = '';
  try { requested = decodeURIComponent(window.location.hash.slice(1)); } catch { requested = ''; }
  const bottom = scroll === document.root.ownerDocument.scrollingElement ? window.innerHeight : scroll.getBoundingClientRect().bottom;
  let current: Section | null = null;
  for (const element of anchorElements(document)) {
    const section = sections.get(element.id);
    if (!section || !displayed(element)) continue;
    const bounds = element.getBoundingClientRect();
    if (element.id === requested && bounds.bottom >= top && bounds.top < bottom) return presentSection(section);
    if (bounds.top <= top + 72 || (!current && bounds.top < bottom)) current = section;
  }
  return current && presentSection(current);
}

const NARRATION_LAYOUT_BUDGET = 384;

function visibleText(root: HTMLElement, limit: number): string {
  const pieces: string[] = [];
  let length = 0;
  let layoutReads = 0;
  const range = root.ownerDocument.createRange();
  const excluded = '.reference-peek, .ref-card, .visually-hidden, [aria-hidden="true"], pre.diagram-source, .evidence-path';
  const exhausted = () => length >= limit || layoutReads >= NARRATION_LAYOUT_BUDGET;
  const readText = (node: Text) => {
    const element = node.parentElement;
    const text = node.data;
    if (!text.trim() || !element || element.closest(excluded)) return;
    layoutReads += 1;
    if (!readableElement(element)) return;
    let top = 0, left = 0, right = window.innerWidth, bottom = window.innerHeight;
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const x = /auto|scroll|hidden|clip/.test(style.overflowX);
      const y = /auto|scroll|hidden|clip/.test(style.overflowY);
      if (!x && !y) continue;
      if (++layoutReads >= NARRATION_LAYOUT_BUDGET) break;
      const box = parent.getBoundingClientRect();
      if (x) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
      if (y) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
    }
    const fits = ({ left: x, right: endX, top: y, bottom: endY, width, height }: DOMRect) =>
      width > 0 && height > 0 && x >= left && endX <= right && y >= top && endY <= bottom;
    const read = (start: number, end: number, subdivide: boolean) => {
      if (length >= limit || layoutReads >= NARRATION_LAYOUT_BUDGET) return;
      layoutReads += 1;
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = [...range.getClientRects()];
      if (rects.length && rects.every(fits)) {
        const displayed = text.slice(start, end).trim();
        if (displayed) { pieces.push(displayed); length += displayed.length + 1; }
        return;
      }
      if (!subdivide || !rects.some((rect) => rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom)) return;
      if (end - start > 256) {
        const whitespace = /\s/g;
        whitespace.lastIndex = Math.floor((start + end) / 2);
        const separator = whitespace.exec(text);
        if (separator && separator.index < end) {
          read(start, separator.index, true);
          read(separator.index + 1, end, true);
          return;
        }
      }
      for (const word of text.slice(start, end).matchAll(/\S+/g)) {
        if (layoutReads >= NARRATION_LAYOUT_BUDGET || length >= limit) break;
        read(start + word.index, start + word.index + word[0].length, false);
      }
    };
    read(0, text.length, true);
  };
  const visit = (children: NodeListOf<ChildNode>, start: number, end: number): void => {
    if (start >= end || exhausted()) return;
    const first = children[start]!;
    if (end - start === 1 && first.nodeType === Node.TEXT_NODE) {
      readText(first as Text);
      return;
    }
    if (end - start === 1 && (first.nodeType !== Node.ELEMENT_NODE || (first as Element).matches(excluded))) return;
    range.setStartBefore(first);
    range.setEndAfter(children[end - 1]!);
    layoutReads += 1;
    const bounds = range.getBoundingClientRect();
    if (bounds.right <= 0 || bounds.left >= window.innerWidth || bounds.bottom <= 0 || bounds.top >= window.innerHeight) return;
    if (end - start === 1) {
      visit(first.childNodes, 0, first.childNodes.length);
      return;
    }
    const middle = start + Math.floor((end - start) / 2);
    visit(children, start, middle);
    visit(children, middle, end);
  };
  visit(root.childNodes, 0, root.childNodes.length);
  return pieces.join(' ').slice(0, limit);
}

export function createReaderView() {
  let input: ReaderViewInput | null = null;
  let document: DocumentView | null = null;
  let search: SearchView | null = null;
  let commitQueued = false;
  const listeners = new Set<() => void>();
  const actions = new Map<Element, ElementAction>();
  const charts = new Map<Element, ChartView>();
  const ids = new WeakMap<Element, { id: string; scope: number; semantic: string }>();
  let nextId = 0;
  let scope = 0;
  let lastView: string | null = null;
  let engagedChart: ChartView | null = null;

  function changed() {
    if (commitQueued) return;
    commitQueued = true;
    queueMicrotask(() => {
      commitQueued = false;
      listeners.forEach((listener) => listener());
    });
  }

  function isCurrent() {
    if (!input?.projectId || !input.catalog) return false;
    const url = new URL(window.location.href);
    const route = parseRoute(url.pathname);
    return url.searchParams.get('project') === input.projectId && route.kind === input.route.kind
      && (route.kind !== 'document' || route.id === input.documentId);
  }

  function currentDocument() {
    return input && isCurrent() && document?.root.isConnected && document.id === input.documentId
      && document.location === window.location.search + window.location.hash ? document : null;
  }

  function commitScope() {
    const page = currentDocument();
    if (!input || (!page && (input.documentId !== null || !isCurrent()))) return;
    const nextView = page ? JSON.stringify([input.projectId, page.id, page.view]) : null;
    if (nextView !== lastView) {
      lastView = nextView;
      scope += 1;
      engagedChart = null;
    }
  }

  function activeChart(): ChartView | undefined {
    const page = currentDocument();
    if (!page) return undefined;
    const active = [...charts.values()].filter((chart) => page.root.contains(chart.element) && readableElement(chart.element));
    const expanded = active.find((chart) => chart.element.dataset.expanded !== undefined);
    if (expanded) return expanded;
    const selected = active.find((chart) => page.selected && chart.element.contains(page.selected));
    if (selected) return selected;
    const engaged = active.find((chart) => chart.element === engagedChart?.element && chart.target === engagedChart.target);
    if (engaged) return engaged;
    return active.find((chart) => {
      const bounds = chart.element.getBoundingClientRect();
      return bounds.bottom > 0 && bounds.top < window.innerHeight;
    }) ?? active[0];
  }

  function elementLabel(element: Element, action: ElementAction) {
    return action.label || element.textContent?.trim() || '';
  }

  function elementSemantic(action: ElementAction, label: string) {
    return JSON.stringify([action.kind, label, action.documentId, action.sourcePath, action.target]);
  }

  function knownElement(element: Element, action: ElementAction): ListedElement {
    const label = elementLabel(element, action);
    const semantic = elementSemantic(action, label);
    let identity = ids.get(element);
    if (identity?.scope !== scope || identity.semantic !== semantic) {
      identity = { id: `element-${++nextId}`, scope, semantic };
      ids.set(element, identity);
    }
    return { id: identity.id, kind: action.kind, label: label.slice(0, 1000) };
  }

  function inventory() {
    if (!currentDocument()) return [];
    return [...actions].flatMap(([node, action]) => {
      if (!readableElement(node)) return [];
      const entry = knownElement(node, action);
      return entry.label ? [{ node, action, entry }] : [];
    });
  }

  function catalogPages() {
    return input?.catalog?.documents.slice(0, 10000).map(({ id, file, title }, index) => ({
      id, title, page: { title: cutText(title, 1000), index, path: file },
    })) ?? [];
  }

  function snapshot(): ReaderState | null {
    if (!input || !isCurrent()) return null;
    if (input.documentId === null) return { page: null, view: null, section: null, selectedElement: null, detail: null };
    const viewed = currentDocument();
    const page = catalogPages().find(({ id }) => id === input?.documentId)?.page;
    if (!viewed || !page) return null;
    const inspector = viewed.root.querySelector<HTMLElement>('dialog.detail-inspector[open]:not(.reference-peek)');
    const title = inspector?.querySelector<HTMLElement>('.inspector-title')?.innerText.trim();
    const text = inspector?.querySelector<HTMLElement>('.inspector-prose')?.innerText.trim();
    const action = viewed.selected ? actions.get(viewed.selected) : undefined;
    const scroll = pageScroller(viewed);
    const chart = activeChart()?.measure();
    return {
      page, view: viewed.view, section: showSection(viewed),
      selectedElement: action && viewed.selected?.isConnected ? knownElement(viewed.selected, action) : null,
      detail: title ? { title: title.slice(0, 1000), text: text?.slice(0, 16000) ?? '' } : null,
      scroll: { top: position(scroll.scrollTop), max: position(scroll.scrollHeight - scroll.clientHeight) },
      ...(chart ? { chart } : {}),
    };
  }

  function refused(code: ReaderResultCode): ReaderResult {
    const state = snapshot();
    return state ? { status: 'refused', code, state } : { status: 'refused', code };
  }

  function waitForCommit(signal: AbortSignal, ready: () => boolean): Promise<boolean> {
    if (signal.aborted || ready()) return Promise.resolve(!signal.aborted);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        listeners.delete(check);
        resolve(ok);
      };
      const check = () => { if (ready()) finish(true); };
      const cancel = () => finish(false);
      const timer = window.setTimeout(cancel, 4000);
      listeners.add(check);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  function acts(signal: AbortSignal, action: () => void) {
    if (!signal.aborted) flushSync(action);
  }

  async function execute(command: ReaderCommand, signal: AbortSignal): Promise<ReaderResult> {
    if (signal.aborted) return refused('canceled');
    const project = input?.projectId;
    if (!project || !isCurrent()) return refused('unavailable');
    const pages = catalogPages();
    const viewed = currentDocument();
    let destination = window.location.href;
    const apply = (action: () => void) => {
      if (signal.aborted) return;
      acts(signal, action);
      destination = window.location.href;
    };
    let data: Data;
    switch (command.name) {
      case 'get_state':
        break;
      case 'list_pages':
        data = { pages: pages.map(({ page }) => page) };
        break;
      case 'open_page':
      case 'next_page':
      case 'previous_page': {
        const request = command.name === 'open_page' ? command.input : null;
        const current = pages.findIndex(({ id }) => id === input?.documentId);
        const stepped = current < 0 ? undefined : pages[current + (command.name === 'next_page' ? 1 : -1)];
        const matches = request ? pages.filter(({ page, title }) => request.index === page.index || request.path === page.path
          || request.title?.toLocaleLowerCase() === title.toLocaleLowerCase())
          : stepped ? [stepped] : [];
        const first = matches[0];
        if (!first) return refused('unavailable');
        if (request && matches.length > 1) return refused('ambiguous');
        apply(() => navigate(documentPath(first.id)));
        break;
      }
      case 'go_back':
      case 'go_forward': {
        const pending = traverseReaderHistory(command.name === 'go_back' ? -1 : 1, project,
          (route) => route.kind === 'home' && pages.some(({ id }) => id === input?.catalog?.rootId)
            || route.kind === 'document' && pages.some(({ id }) => id === route.id), signal);
        if (!pending) return refused('unavailable');
        if (!(await pending)) return refused(signal.aborted ? 'canceled' : 'unavailable');
        destination = window.location.href;
        break;
      }
      case 'list_sections':
        if (!viewed) return refused('unavailable');
        data = { sections: viewed.sections.slice(0, 5000).map(presentSection) };
        break;
      case 'scroll_to_section': {
        const { anchor, heading } = command.input;
        const matches = viewed?.sections.filter((section) => section.anchor === anchor
          || heading?.toLocaleLowerCase() === section.heading.toLocaleLowerCase()) ?? [];
        const section = matches[0];
        if (!viewed || !section) return refused('stale-target');
        if (matches.length > 1) return refused('ambiguous');
        apply(() => viewed.goToSection(section.anchor));
        break;
      }
      case 'scroll': {
        if (!viewed || !readableElement(viewed.root)) return refused('unavailable');
        const scroll = pageScroller(viewed);
        const { direction, amount = Math.round(scroll.clientHeight * 0.8) } = command.input;
        scroll.scrollTop = direction === 'top' ? 0 : direction === 'bottom' ? scroll.scrollHeight
          : scroll.scrollTop + (direction === 'up' ? -amount : amount);
        break;
      }
      case 'set_view': {
        if (!viewed) return refused('unavailable');
        const { view } = command.input;
        let supported = false;
        apply(() => { supported = viewed.setView(view); });
        if (!supported) return refused('unavailable');
        break;
      }
      case 'list_elements':
        data = { elements: inventory().filter(({ entry }) => !command.input.kind || entry.kind === command.input.kind)
          .slice(0, 5000).map(({ entry }) => entry) };
        break;
      case 'click_element':
      case 'highlight':
      case 'open_source': {
        const id = command.input.id;
        const label = command.name === 'click_element' ? command.input.label : undefined;
        const matches = inventory().filter(({ entry }) => id === entry.id || label?.toLocaleLowerCase() === entry.label.toLocaleLowerCase());
        const target = matches[0];
        if (!target) return refused('stale-target');
        if (matches.length > 1) return refused('ambiguous');
        if (command.name === 'highlight') {
          const style = target.node instanceof SVGElement ? { filter: 'drop-shadow(0 0 5px #f59e0b)' } : { outline: '3px solid #f59e0b' };
          const animation = target.node.animate([style, style], command.input.duration ?? 1500);
          const cancel = () => animation.cancel();
          signal.addEventListener('abort', cancel, { once: true });
          void animation.finished.catch(() => undefined).finally(() => signal.removeEventListener('abort', cancel));
          break;
        }
        if (target.action.documentId && !pages.some(({ id }) => id === target.action.documentId)) return refused('stale-target');
        if (command.name === 'open_source') {
          const path = target.action.sourcePath;
          if (!path) return refused('unsupported');
          acts(signal, () => target.action.activate(target.node));
          if (!await waitForCommit(signal, () => currentDocument()?.source?.from === target.node
            && currentDocument()?.source?.path === path)) return refused(signal.aborted ? 'canceled' : 'unavailable');
          data = { source: { title: target.entry.label, path } };
          break;
        }
        const chart = [...charts.values()].find(({ element }) => element.contains(target.node));
        if (chart) engagedChart = chart;
        apply(() => target.action.activate(target.node));
        break;
      }
      case 'close_detail':
        if (!viewed) return refused('unavailable');
        acts(signal, viewed.closeDetail);
        break;
      case 'zoom_chart':
      case 'pan_chart': {
        const chart = activeChart();
        if (!chart) return refused('unavailable');
        engagedChart = chart;
        if (command.name === 'zoom_chart') {
          const { level } = command.input;
          acts(signal, () => chart.zoom(level));
        } else chart.pan(command.input.dx, command.input.dy);
        break;
      }
      case 'type_text': {
        const field = search;
        if (!field || !readableElement(field.input)) return refused('unavailable');
        const value = command.input.text.slice(0, field.input.maxLength);
        acts(signal, () => field.setQuery(value, signal));
        if (!await waitForCommit(signal, () => search?.input === field.input && search.value === value
          && (!command.input.submit || search.outcome !== 'pending'))) return refused(signal.aborted ? 'canceled' : 'unavailable');
        if (command.input.submit && search?.outcome === 'failed') return refused('unavailable');
        data = { field: 'search', value };
        break;
      }
      case 'search_docs': {
        if (!input?.search) return refused('unavailable');
        const result = await input.search(command.input.query, signal).catch(() => null);
        if (signal.aborted || input?.projectId !== project) return refused('canceled');
        if (result?.kind !== 'ok') return refused('unavailable');
        const byId = new Map(catalogPages().map(({ id, page }) => [id, page]));
        data = { matches: result.value.results.flatMap(({ id, snippet }) => {
          const page = byId.get(id);
          return page ? [{ ...page, snippet: snippet.slice(0, 16000) }] : [];
        }).slice(0, 1000) };
        break;
      }
      case 'read_visible_text':
        if (!viewed) return refused('unavailable');
        data = { text: visibleText(viewed.root, command.input.max_chars ?? 16000) };
        break;
    }
    if (!await waitForCommit(signal, () => input?.projectId === project && window.location.href === destination && snapshot() !== null)) {
      return refused(signal.aborted || input?.projectId !== project ? 'canceled' : 'unavailable');
    }
    if (signal.aborted || input?.projectId !== project || window.location.href !== destination) return refused('canceled');
    const state = snapshot();
    return state ? { status: 'ok', state, ...(data ? { data } : {}) } : refused('unavailable');
  }

  const view: ReaderView = {
    execute, snapshot, isAgentPopState,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    ...view,
    commitInput(value: ReaderViewInput) {
      input = value;
      commitScope();
      changed();
    },
    registerDocument(value: DocumentView) {
      document = value;
      commitScope();
      changed();
      return () => { if (document === value) document = null; changed(); };
    },
    registerSearch(value: SearchView) {
      search = value;
      changed();
      return () => { if (search === value) search = null; changed(); };
    },
    registerElement(element: Element, action: ElementAction) {
      const identity = ids.get(element);
      if (identity && identity.semantic !== elementSemantic(action, elementLabel(element, action))) ids.delete(element);
      actions.set(element, action);
      return () => { if (actions.get(element) === action) actions.delete(element); };
    },
    registerChart(value: ChartView) {
      charts.set(value.element, value);
      return () => { if (charts.get(value.element) === value) charts.delete(value.element); };
    },
  };
}
