// One document. The reading pane gives its width to the prose and diagrams;
// provenance (file, sources, warnings) is a closed footer and the outline is
// one click away in the titlebar rather than a permanent column. A chart
// element with an authored explanation opens it in the details inspector.
// Loads by ID; an answer for an ID that is no longer current is dropped, so a
// slow answer cannot replace a newer page.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Token, Tokens } from 'marked';
import { ChevronRight, ListTree } from 'lucide-react';
import type { CatalogIssue, DiagramDetail, DocumentResponse, DocumentSummary, LinkTarget, ResolvedReference, UnknownDocumentResponse } from '../shared/api';
import { useProjectReads } from './project-opening/project-context';
import { groupByKind, KIND_NAME, KIND_SINGULAR } from './kinds';
import { lexMarkdown, markdownSections } from '../shared/markdown';
import { useAppearance, type Appearance } from './appearance';
import { DetailInspector } from './detail-inspector';
import { ReferencePeek } from './reference-peek';
import { cardFor, drawnSource } from '../shared/cards';
import { Diagram, diagramReady, warmDiagram, type DiagramDetailEntry } from './diagram';
import { useDiagramDetail } from './diagram-detail';
import { collectDiagrams, collectHeadings, type FenceCard, type Heading, MarkdownBody, type PageReferences, TargetLink } from './markdown';
import { AppLink, documentPath, navigate, scrollToHash, useSearchAndHash } from './router';
import { Titlebar } from './shell';
import { plainText } from '../shared/markdown';
import { DocumentStatusLabel, IconButton, QuietButton, SegmentedControl, SegmentedControlOption, WorkStateLabel } from './ui';
import { isQuiet, type WorkMark, workMarks, WorkView } from './work-view';
import { useReaderHost } from './host';
import { RuleBadge, RuleCheckControls, RulePath, ruleVerification, useRuleDisclosure } from './rule-check';
import type { ProjectReads } from './project-opening/read-port';
import { useEscapeLayer } from './layers';
import { useNarrow } from './viewport';
import { useReaderRegistry } from './live-reader/view';

type PageState =
  | { readonly kind: 'loading'; readonly id: string }
  | { readonly kind: 'loaded'; readonly id: string; readonly response: DocumentResponse; readonly generation: number }
  | { readonly kind: 'unknown'; readonly id: string; readonly response: UnknownDocumentResponse }
  | { readonly kind: 'failed'; readonly id: string; readonly message: string };

function responseKey(generation: number, version: string, id: string): string {
  return `${generation}\0${version}\0${id}`;
}

function recallResponse(cache: Map<string, DocumentResponse>, generation: number, version: string, id: string): DocumentResponse | null {
  return cache.get(responseKey(generation, version, id)) ?? null;
}

function rememberResponse(responseCache: Map<string, DocumentResponse>, generation: number, response: DocumentResponse): void {
  const prefix = `${generation}\0${response.version}\0`;
  for (const key of [...responseCache.keys()]) {
    if (!key.startsWith(prefix)) responseCache.delete(key);
  }
  responseCache.set(responseKey(generation, response.version, response.document.id), response);
}

function documentTokens(body: string, title: string): Token[] {
  const all = lexMarkdown(body);
  const first = all.findIndex((token) => token.type !== 'space');
  const lead = all[first];
  if (lead?.type === 'heading' && lead.depth === 1 && plainText(lead.tokens).trim().toLowerCase() === title.trim().toLowerCase()) {
    return all.filter((_, index) => index !== first);
  }
  return all;
}

/** What each chart draws (a card may add to its source, shared/cards.ts), so warming renders the same text. */
function diagramSources(response: DocumentResponse): readonly string[] {
  const tokens = documentTokens(response.body, response.document.title);
  return collectDiagrams(tokens, collectHeadings(tokens).slugs).map((diagram) => drawnSource(cardFor(diagram.card, diagram.source, response.cards), diagram.source));
}

function pageReady(response: DocumentResponse, appearance: Appearance): boolean {
  return diagramSources(response).every((source) => diagramReady(source, appearance));
}

export function DocumentPage(props: { id: string; catalogVersion: string; refreshGeneration?: number; onStaleCatalog: () => void; focusOnLoad: boolean }) {
  const api = useProjectReads();
  const appearance = useAppearance();
  const { id, catalogVersion, refreshGeneration = 0, onStaleCatalog, focusOnLoad } = props;
  const [state, setState] = useState<PageState>({ kind: 'loading', id });
  const [attempt, setAttempt] = useState(0);
  const [cache] = useState(() => new Map<string, DocumentResponse>());
  const appearanceNow = useRef(appearance);
  appearanceNow.current = appearance;
  const ready = recallResponse(cache, refreshGeneration, catalogVersion, id);
  if (ready && (state.kind !== 'loaded' || state.id !== id || state.response !== ready || state.generation !== refreshGeneration) && pageReady(ready, appearance)) {
    setState({ kind: 'loaded', id, response: ready, generation: refreshGeneration });
  }

  useEffect(() => {
    const controller = new AbortController();
    const cached = recallResponse(cache, refreshGeneration, catalogVersion, id);
    const deliver = async (response: DocumentResponse) => {
      if (response.version !== catalogVersion) { onStaleCatalog(); return; }
      const theme = appearanceNow.current;
      for (const source of diagramSources(response)) {
        if (controller.signal.aborted) return;
        await warmDiagram(source, theme);
      }
      if (controller.signal.aborted) return;
      rememberResponse(cache, refreshGeneration, response);
      setState({ kind: 'loaded', id, response, generation: refreshGeneration });
    };
    if (cached && pageReady(cached, appearanceNow.current)) {
      setState({ kind: 'loaded', id, response: cached, generation: refreshGeneration });
      return () => controller.abort();
    }
    if (cached) {
      void deliver(cached);
      return () => controller.abort();
    }
    api.document(id, controller.signal).then(
      (outcome) => {
        if (controller.signal.aborted) return;
        if (outcome.kind === 'ok') return deliver(outcome.value);
        if (outcome.kind === 'unknown-document') {
          if (outcome.value.version !== undefined && outcome.value.version !== catalogVersion) onStaleCatalog();
          else setState({ kind: 'unknown', id, response: outcome.value });
        }
        else if (refreshGeneration > 0) setState((current) => current.kind === 'loaded' && current.id === id
          ? current
          : { kind: 'failed', id, message: outcome.message });
        else setState({ kind: 'failed', id, message: outcome.message });
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [id, attempt, catalogVersion, refreshGeneration, api, onStaleCatalog, cache]);

  if (state.kind === 'loaded') {
    const pending = state.id !== id;
    return (
      <DocumentView
        key={state.id}
        response={state.response}
        focusOnLoad={focusOnLoad && !pending}
        pending={pending}
        readerReady={!pending && state.generation === refreshGeneration && state.response.version === catalogVersion}
        onChecked={onStaleCatalog}
      />
    );
  }
  if (state.kind === 'failed' && state.id === id) {
    return (
      <>
        <Titlebar current={id} />
        <div className="page-status" role="alert" data-page-state="failed">
          <p>{state.message}</p>
          <QuietButton onClick={() => setAttempt((n) => n + 1)}>Try again</QuietButton>
        </div>
      </>
    );
  }
  if (state.kind === 'unknown' && state.id === id) return <UnknownDocument response={state.response} />;
  return (
    <>
      <Titlebar current={id} />
      <div className="page-status" aria-busy="true" data-page-state="loading">
        Loading…
      </div>
    </>
  );
}

type View = 'diagrams' | 'details' | 'work';

/** Plain text compared without differences in spacing or a final full stop. */
function comparable(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
}

/**
 * Whether the body's first content block is a paragraph saying the summary,
 * either as the whole paragraph or as its complete first sentence. Only the
 * first block is considered: a later paragraph that happens to match stays
 * where the author put it. A shared start that stops mid-sentence is not the
 * summary, so the header keeps it.
 */
export function opensWithSummary(tokens: readonly Token[], summary: string): boolean {
  const first = tokens.find((token) => token.type !== 'space');
  if (first?.type !== 'paragraph') return false;
  const opening = comparable(plainText((first as Tokens.Paragraph).tokens));
  const said = comparable(summary);
  if (opening === said) return true;
  if (said === '' || !opening.startsWith(said)) return false;
  // The sentence ends where the summary does: at its own stop (with any closing quote or bracket it carries), or,
  // when it has none left after comparable(), at a bare stop in the opening. Either way a space follows.
  const rest = opening.slice(said.length);
  return /[.!?]["'”’)]*$/.test(said) ? /^\s/.test(rest) : /^[.!?]\s/.test(rest);
}

/**
 * Diagrams first: a page with charts opens on them, captioned by their
 * sections, with the full Markdown one click away in Details
 * (`?view=details`). A link to a section (`#anchor`) opens Details. A page
 * without charts is Details. A page with tasks or records also has Work
 * (`?view=work`). Any other `view` value is not a view.
 */
export function chooseView(search: string, hash: string, hasDiagrams: boolean, hasWork = false): View {
  const requested = new URLSearchParams(search).get('view');
  if (requested === 'work' && hasWork) return 'work';
  if (!hasDiagrams) return 'details';
  if (requested === 'details' || requested === 'diagrams') return requested;
  return hash.length > 1 ? 'details' : 'diagrams';
}

const NO_DETAILS: readonly DiagramDetailEntry[] = [];
const NO_WORK_MARKS: readonly WorkMark[] = [];

/** The time, refreshed each minute, so a record's age and the quiet mark keep up while a page stays open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function locationParts(searchAndHash: string): { search: string; hash: string } {
  const hashAt = searchAndHash.indexOf('#');
  if (hashAt === -1) return { search: searchAndHash, hash: '' };
  return { search: searchAndHash.slice(0, hashAt), hash: searchAndHash.slice(hashAt) };
}

function selectionIdentity(detail: DiagramDetail): string {
  const target = detail.target;
  return JSON.stringify([detail.family, detail.section.title,
    ...(target.kind === 'node' ? ['node', target.node] : ['edge', target.from, target.to, target.label])]);
}

function detailInvoker(root: HTMLElement | null, key: string | null, preferred: Element | null): Element | null {
  if (!root || key === null) return null;
  if (preferred && root.contains(preferred) && preferred.getAttribute('data-detail-key') === key) return preferred;
  const matches = [...root.querySelectorAll('.diagram [role][data-detail-key]')].filter((element) => element.getAttribute('data-detail-key') === key);
  return matches.length === 1 ? matches[0] ?? null : null;
}

function DocumentView({ response, focusOnLoad, onChecked, pending, readerReady }: {
  response: DocumentResponse; focusOnLoad: boolean; onChecked: () => void; pending: boolean; readerReady: boolean;
}) {
  const { document, breadcrumbs, children, sources, issues } = response;
  const reader = useReaderRegistry();
  const readerRoot = useRef<HTMLDivElement>(null);
  // Closed on every document: DocumentView is keyed by document, so this starts false each time.
  const [provenanceOpen, setProvenanceOpen] = useState(false);
  const provenance = useRef<HTMLDetailsElement>(null);
  const provenanceId = useId();
  const openProvenance = () => {
    setProvenanceOpen(true);
    requestAnimationFrame(() => {
      provenance.current?.scrollIntoView({ block: 'start' });
      provenance.current?.querySelector('summary')?.focus({ preventScroll: true });
    });
  };
  const title = useRef<HTMLHeadingElement>(null);
  const [titleOnScreen, setTitleOnScreen] = useState(true);
  const liveLocation = useSearchAndHash();
  const heldLocation = useRef(liveLocation);
  if (!pending) heldLocation.current = liveLocation;
  const location = pending ? heldLocation.current : liveLocation;
  const { search, hash } = locationParts(location);

  const { all, sections, tokens, headings, slugs, diagrams } = useMemo(() => {
    const all = lexMarkdown(response.body);
    const body = documentTokens(response.body, document.title);
    const collected = collectHeadings(body);
    // Sections are indexed over the whole body, as the server indexed them (shared/markdown.ts).
    return { all, sections: markdownSections(all), tokens: body, ...collected, diagrams: collectDiagrams(body, collected.slugs) };
  }, [response.body, document.title]);

  const work = response.work;
  const view = chooseView(search, hash, diagrams.length > 0, work !== null);
  const now = useNow();
  const marks = useMemo(() => workMarks(work, now), [work, now]);
  const detailsHref = useCallback(
    (slug?: string) => `${documentPath(document.id)}?view=details${slug ? `#${encodeURIComponent(slug)}` : ''}`,
    [document.id],
  );
  const setView = (next: View) => {
    if (pending || (next === 'diagrams' && diagrams.length === 0)) return false;
    if (next === view) return true;
    navigate(next === 'details' ? detailsHref() : `${documentPath(document.id)}?view=${next}`);
    return true;
  };

  // The details inspector (design table in verification/CHECKLIST.md, "Diagram details").
  // Keep the same authored selection through a background refresh, not its old array index.
  const level = useDiagramDetail();
  const appearance = useAppearance();
  const narrow = useNarrow();
  const [selected, setSelected] = useState<{ detail: DiagramDetail; binding: string; chart: string | undefined; unique: boolean } | null>(null);
  const [ruleNode, setRuleNode] = useState<string | null>(null);
  const ruleMarks = useMemo(() => {
    const marks = new Map<string, { rule: string; path: readonly string[] }[]>();
    for (const item of response.document.modelCheck?.broke ?? []) {
      for (const state of item.states) marks.set(state, [...(marks.get(state) ?? []), { rule: item.rule, path: item.path }]);
    }
    return marks;
  }, [response.document.modelCheck]);
  const host = useReaderHost();
  const ruleMark = document.model
    ? ruleVerification({ model: true, modelCheck: document.modelCheck, stale: document.modelCheckStale })
    : null;
  const rules = useRuleDisclosure(
    ruleMark,
    document.model && host.localProject ? <DocumentRuleCheck id={document.id} onDone={onChecked} /> : null,
    document.id,
  );
  const [expandedCharts, setExpandedCharts] = useState(0);
  const invoker = useRef<Element | null>(null);
  const [peekSelection, setPeek] = useState<
    | { kind: 'reference'; key: string; target: string }
    | { kind: 'overview'; id: string }
    | null
  >(null);
  const peek = useMemo<ResolvedReference | null>(() => {
    if (!peekSelection) return null;
    if (peekSelection.kind === 'reference') {
      const { key, target } = peekSelection;
      const current = Object.hasOwn(response.references, key) ? response.references[key] : undefined;
      return current?.preview && JSON.stringify(current.target) === target ? current : null;
    }
    const { id } = peekSelection;
    const preview = Object.hasOwn(response.linkedOverviews, id) ? response.linkedOverviews[id] : undefined;
    return preview ? { rule: 'page', label: 'Overview', target: { kind: 'document', id, fragment: null }, preview } : null;
  }, [peekSelection, response.references, response.linkedOverviews]);
  const peekFrom = useRef<HTMLElement | null>(null);
  // Where focus goes once the inspector has closed: the element it came from, or the link's destination.
  const focusAfterClose = useRef<Element | 'destination' | null>(null);
  const [paneLeft, setPaneLeft] = useState<number | null>(null);
  const onPlaced = useCallback((rect: DOMRect | null) => setPaneLeft(rect ? Math.round(rect.left) : null), []);
  const detailsByDiagram = useMemo(() => {
    const byDiagram = new Map<number, DiagramDetailEntry[]>();
    response.diagramDetails.forEach((detail, key) => {
      byDiagram.set(detail.diagram, [...(byDiagram.get(detail.diagram) ?? []), { key, detail }]);
    });
    return byDiagram;
  }, [response.diagramDetails]);
  const selectDetail = useCallback((key: number, element: Element) => {
    const detail = response.diagramDetails[key];
    if (!detail) return;
    invoker.current = element;
    peekFrom.current = null;
    setPeek(null);
    const binding = selectionIdentity(detail);
    setSelected({
      detail, binding, chart: diagrams[detail.diagram]?.source,
      unique: response.diagramDetails.filter((item) => selectionIdentity(item) === binding).length === 1,
    });
  }, [diagrams, response.diagramDetails]);
  const closeDetail = useCallback(() => {
    const root = readerRoot.current;
    const key = root?.querySelector('dialog.detail-inspector[open] [data-detail-key]')?.getAttribute('data-detail-key') ?? null;
    if (key === null) return;
    focusAfterClose.current = detailInvoker(root, key, invoker.current) ?? title.current;
    invoker.current = null;
    setSelected(null);
  }, []);
  const followLink = useCallback(() => {
    focusAfterClose.current = 'destination';
    invoker.current = null;
    setSelected(null);
  }, []);
  const onExpandedChange = useCallback((expanded: boolean) => setExpandedCharts((n) => n + (expanded ? 1 : -1)), []);
  // A reference pill's peek: one at a time; opening it closes the details inspector, and the reverse.
  const references = useMemo<PageReferences>(() => ({
    rules: response.referenceRules,
    resolved: response.references,
    onPeek: (reference, from) => {
      const found = Object.entries(response.references).find(([, current]) => current === reference);
      if (!found) return;
      invoker.current = null;
      setSelected(null);
      peekFrom.current = from;
      setPeek({ kind: 'reference', key: found[0], target: JSON.stringify(reference.target) });
    },
  }), [response.referenceRules, response.references]);
  const closePeek = useCallback(() => {
    setPeek(null);
    const from = peekFrom.current;
    peekFrom.current = null;
    if (from?.isConnected) from.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (peekSelection && !peek) {
      peekFrom.current = null;
      setPeek(null);
    }
  }, [peekSelection, peek]);
  // A chart node that links to a page shows that page's overview in the same peek; the peek offers the page.
  const previewDocument = useCallback((id: string, element: Element) => {
    const overview = Object.hasOwn(response.linkedOverviews, id) ? response.linkedOverviews[id] : undefined;
    if (!overview) {
      navigate(documentPath(id));
      return;
    }
    invoker.current = null;
    setSelected(null);
    peekFrom.current = element instanceof HTMLElement || element instanceof SVGElement ? (element as HTMLElement) : null;
    setPeek({ kind: 'overview', id });
  }, [response.linkedOverviews]);
  // A side panel (details or peek) closes on a click outside it: a press and release that does not move,
  // so panning a chart beside it keeps it open. A press on a control does what that control does instead
  // (a node or pill opens its own panel, the Outline and chart controls layer over it), and focus stays
  // where the person clicked. A modal panel already covers the page, so this is for the side pane only.
  const sideOpen = (selected !== null || peek !== null) && !(narrow || expandedCharts > 0);
  useEffect(() => {
    if (!sideOpen) return;
    let press: { x: number; y: number } | null = null;
    const onDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      press = event.button === 0 && target && !target.closest(KEEPS_SIDE_PANEL) ? { x: event.clientX, y: event.clientY } : null;
    };
    const onUp = (event: PointerEvent) => {
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 4) return;
      press = null;
      invoker.current = null;
      focusAfterClose.current = null;
      peekFrom.current = null;
      setSelected(null);
      setPeek(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
    };
  }, [sideOpen]);
  useLayoutEffect(() => {
    invoker.current = null;
    setSelected(null);
    setPeek(null);
  }, [view, appearance, location]);
  // After the inspector has closed (its own layout effect runs first), focus returns to the
  // element it came from, or moves to where a followed link led (the #section, else the title).
  useLayoutEffect(() => {
    const target = focusAfterClose.current;
    if (selected !== null || !target) return;
    focusAfterClose.current = null;
    let element: Element | null = target === 'destination' ? null : target;
    if (target === 'destination' && window.location.hash.length > 1) {
      try {
        element = window.document.getElementById(decodeURIComponent(window.location.hash.slice(1)));
      } catch {
        element = null;
      }
      if (element instanceof HTMLElement && !element.hasAttribute('tabindex')) element.tabIndex = -1;
    }
    if ((element instanceof HTMLElement || element instanceof SVGElement) && element.isConnected) element.focus({ preventScroll: true });
    else title.current?.focus({ preventScroll: true });
  }, [selected]);
  // In the inspector a same-page #section link opens that section in Details (Diagrams does not draw the prose).
  const inspectorLinks = useMemo(() => {
    return Object.fromEntries<LinkTarget>(Object.entries(response.links).map(([href, target]) => [
      href,
      target.kind === 'anchor' ? { kind: 'document', id: document.id, fragment: target.fragment } : target,
    ]));
  }, [response.links, document.id]);
  const selectedIndex = useMemo(() => {
    if (!selected) return -1;
    const original = response.diagramDetails.indexOf(selected.detail);
    if (original >= 0) return original;
    const matches = response.diagramDetails.flatMap((detail, key) => selectionIdentity(detail) === selected.binding ? [{ key, detail }] : []);
    const sameChart = matches.filter(({ detail }) => diagrams[detail.diagram]?.source === selected.chart);
    if (sameChart.length === 1) return sameChart[0]!.key;
    return selected.unique && matches.length === 1 ? matches[0]!.key : -1;
  }, [diagrams, selected, response.diagramDetails]);
  const selectedDetail = response.diagramDetails[selectedIndex];
  const selection = selectedDetail ? { key: selectedIndex, detail: selectedDetail } : null;
  useEffect(() => {
    if (selected !== null && selectedIndex < 0) setSelected(null);
  }, [selected, selectedIndex]);
  const chart = (index: number, authored: string, canvas: boolean, caption: Heading | null | undefined, fence: FenceCard) => {
    const card = cardFor(fence.card, authored, response.cards);
    const source = drawnSource(card, authored);
    return (
    <Diagram
      key={index}
      index={index}
      source={source}
      card={card}
      cardTitle={fence.title}
      links={response.diagramLinks}
      canvas={canvas}
      caption={caption ? { text: caption.text, detailsHref: detailsHref(caption.slug) } : null}
      details={detailsByDiagram.get(index) ?? NO_DETAILS}
      selectedDetail={selection?.detail.diagram === index ? selection.key : null}
      onSelectDetail={selectDetail}
      onPreviewDocument={previewDocument}
      onExpandedChange={onExpandedChange}
      revealLeftOf={selection?.detail.diagram === index && !narrow ? paneLeft : null}
      ruleMarks={ruleMarks}
      onSelectRule={setRuleNode}
      workMarks={marks.get(index) ?? NO_WORK_MARKS}
    />
    );
  };

  useEffect(() => {
    const element = title.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setTitleOnScreen(entry?.isIntersecting ?? false), {
      rootMargin: '-44px 0px 0px 0px',
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    window.document.title = `${document.title} · Nessa Docs`;
  }, [document.title]);
  useEffect(() => {
    if (focusOnLoad) title.current?.focus({ preventScroll: true });
  }, [focusOnLoad]);

  // On arrival and on every view change: the named section, or the top.
  // Diagrams above the section finish rendering after this runs and push it
  // down, so the section is re-applied while the layout settles — until the
  // reader scrolls or types, or a few seconds pass.
  useLayoutEffect(() => {
    const main = window.document.getElementById('main');
    if (!scrollToHash(hash)) {
      main?.scrollTo(0, 0);
      return;
    }
    const article = window.document.querySelector('article.document');
    if (!article) return;
    const observer = new ResizeObserver(() => scrollToHash(hash));
    observer.observe(article);
    const stop = () => {
      observer.disconnect();
      window.removeEventListener('wheel', stop, true);
      window.removeEventListener('keydown', stop, true);
      window.removeEventListener('pointerdown', stop, true);
      window.removeEventListener('touchmove', stop, true);
    };
    window.addEventListener('wheel', stop, true);
    window.addEventListener('keydown', stop, true);
    window.addEventListener('pointerdown', stop, true);
    window.addEventListener('touchmove', stop, true);
    const timer = window.setTimeout(stop, 4000);
    return () => {
      window.clearTimeout(timer);
      stop();
    };
  }, [view, hash]);

  useLayoutEffect(() => {
    const root = readerRoot.current;
    if (!root || pending || !readerReady) return;
    const from = peekFrom.current;
    const source = peek?.target.kind === 'repo-file' && peek.target.exists && peek.preview?.file === peek.target.path
      && from?.isConnected && root.querySelector('dialog.reference-peek[open]')
      ? { from, path: peek.target.path } : null;
    return reader?.registerDocument({
      root, id: document.id, location, view,
      sections: headings.map(({ text, slug }) => ({ heading: text, anchor: slug })),
      get selected() { return selection ? detailInvoker(root, String(selection.key), invoker.current) : peek ? from : null; },
      source, setView,
      goToSection: (anchor) => navigate(detailsHref(anchor)),
      closeDetail: peek ? closePeek : closeDetail,
    });
  });

  const outline = headings.filter((heading) => heading.depth <= 3);
  const summaryRepeatsTitle = document.summary.trim().toLowerCase() === document.title.trim().toLowerCase();
  // In Details, an opening paragraph that says the summary (whole, or as its first sentence) is the introduction; the header doesn't say it first.
  const bodyOpensWithSummary = opensWithSummary(tokens, document.summary);
  const childList = children.length > 0 ? <ChildList items={children} /> : null;
  const viewSwitch =
    diagrams.length > 0 || work !== null ? (
      <SegmentedControl
        variant="glass"
        value={view}
        onValueChange={(value) => setView(value === 'details' || value === 'work' ? value : 'diagrams')}
        aria-label="View"
        className="view-switch"
      >
        {diagrams.length > 0 ? (
          <SegmentedControlOption value="diagrams" data-view="diagrams">
            Diagrams
          </SegmentedControlOption>
        ) : null}
        <SegmentedControlOption value="details" data-view="details">
          Details
        </SegmentedControlOption>
        {work !== null ? (
          <SegmentedControlOption value="work" data-view="work">
            Work
          </SegmentedControlOption>
        ) : null}
      </SegmentedControl>
    ) : null;

  return (
    <>
      <Titlebar
        trail={breadcrumbs.slice(0, -1)}
        current={document.title}
        currentShown={!titleOnScreen}
        actions={
          <>
            {viewSwitch ? <div className="wide-only view-switch-slot">{viewSwitch}</div> : null}
            {outline.length > 1 ? <OutlineMenu headings={outline} hrefFor={detailsHref} pending={pending} /> : null}
          </>
        }
      />
      <div
        className="page document-layout"
        ref={readerRoot}
        data-doc-id={document.id}
        data-view={view}
        aria-busy={pending ? true : undefined}
        inert={pending ? true : undefined}
        data-diagram-detail={level}
        data-inspector={selection ? (narrow || expandedCharts > 0 ? 'dialog' : 'pane') : undefined}
      >
        <article className="document" aria-labelledby="doc-title">
          <header className="document-header" data-compact={view === 'diagrams' ? '' : undefined}>
            <h1 id="doc-title" ref={title} tabIndex={-1}>
              {document.title}
            </h1>
            <p className="document-meta">
              <span className="document-kind">{KIND_SINGULAR[document.kind]}</span>
              <DocumentStatusLabel status={document.status} />
              {work !== null ? (
                <button type="button" className="meta-work" onClick={() => setView('work')} title="Open the Work view">
                  <WorkStateLabel state={work.summary.state} quiet={isQuiet(work.summary.state, work.summary.lastRecordAt, work.quietAfterMs, now)} />
                </button>
              ) : null}
              <button
                type="button"
                className="meta-revision"
                data-testid="source-revision"
                title={document.sourceRevision ? `Source reviewed at ${document.sourceRevision}` : 'No source commit recorded for this page'}
                onClick={openProvenance}
                aria-controls={provenanceId}
              >
                {document.sourceRevision ? `Reviewed at ${document.sourceRevision.slice(0, 12)}` : 'Source revision not recorded'}
              </button>
              <RuleBadge revision={document.modelCheck?.sourceRevision} stale={document.modelCheckStale} />
              {rules.toggle}
              {issues.length > 0 ? (
                <button type="button" className="meta-warning" onClick={openProvenance} aria-controls={provenanceId}>
                  {issues.length} warning{issues.length === 1 ? '' : 's'}
                </button>
              ) : null}
              {view === 'diagrams' && !summaryRepeatsTitle ? (
                <span className="document-summary-inline" title={document.summary}>
                  {document.summary}
                </span>
              ) : null}
            </p>
            {view === 'details' && !summaryRepeatsTitle && !bodyOpensWithSummary ? (
              <p className="document-summary">{document.summary}</p>
            ) : null}
            {viewSwitch ? <div className="narrow-only view-switch-slot">{viewSwitch}</div> : null}
            {rules.panel}
            <RulePath rules={ruleMarks.get(ruleNode ?? '') ?? []} />
          </header>

          {view === 'work' && work !== null ? (
            <WorkView work={work} now={now} />
          ) : view === 'diagrams' ? (
            <>
              <div className="diagram-view">{diagrams.map((diagram, index) => chart(index, diagram.source, true, diagram.section, diagram))}</div>
              {childList}
            </>
          ) : (
            <>
              {document.kind !== 'system' ? childList : null}
              <MarkdownBody
                tokens={tokens}
                slugs={slugs}
                links={response.links}
                references={references}
                readerLinks
                diagram={(index, source, fence) => chart(index, source, false, null, fence)}
              />
              {document.kind === 'system' ? childList : null}
            </>
          )}

          {/* Provenance is reference material: last, and closed until asked for. */}
          <details
            ref={provenance}
            id={provenanceId}
            className="provenance"
            open={provenanceOpen}
            onToggle={(event) => setProvenanceOpen(event.currentTarget.open)}
          >
            <summary data-action="provenance">
              <span className="provenance-title">Sources and provenance</span>
              <span className="provenance-count">
                {sources.length} source{sources.length === 1 ? '' : 's'}
                {issues.length > 0 ? ` · ${issues.length} warning${issues.length === 1 ? '' : 's'}` : ''}
              </span>
            </summary>
            <div className="provenance-body">
              <dl>
                <div>
                  <dt>Source reviewed at</dt>
                  <dd data-testid="source-revision-full">
                    {document.sourceRevision ? <code>{document.sourceRevision}</code> : 'Not recorded for this page'}
                    <p className="quiet">The source commit this page was reviewed against. This is not a test result or a claim that newer code is covered.</p>
                  </dd>
                </div>
                <div>
                  <dt>File</dt>
                  <dd>
                    <code>{document.file}</code>
                  </dd>
                </div>
                <div>
                  <dt>ID</dt>
                  <dd>
                    <code>{document.id}</code>
                  </dd>
                </div>
                <div>
                  <dt>Sources</dt>
                  <dd>
                    {sources.length === 0 ? (
                      <span className="quiet">None listed</span>
                    ) : (
                      <ul className="source-list">
                        {sources.map((source) => (
                          <li key={source.raw}>
                            <TargetLink target={source.target}>{null}</TargetLink>
                            {source.target.kind === 'unresolved' ? <code className="evidence-path">{source.raw}</code> : null}
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="details-note">Provenance only: paths are named and checked for existence, never opened.</p>
                  </dd>
                </div>
              </dl>
              {issues.length > 0 ? <IssueList title="Warnings" issues={issues} /> : null}
            </div>
          </details>
        </article>
        <DetailInspector
          selection={selection}
          tokens={all}
          sections={sections}
          slugs={slugs}
          links={inspectorLinks}
          diagramLinks={response.diagramLinks}
          level={level}
          modal={narrow || expandedCharts > 0}
          detailsHref={detailsHref}
          onClose={closeDetail}
          onFollowLink={followLink}
          onPlaced={onPlaced}
        />
        <ReferencePeek reference={peek} selection={JSON.stringify(peekSelection)} modal={narrow || expandedCharts > 0} onClose={closePeek} />
      </div>
    </>
  );
}

/** A press on these does its own thing rather than closing the side panel: the panel itself and every control. */
const KEEPS_SIDE_PANEL = '.detail-inspector, button, a[href], input, select, textarea, summary, label, [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="tab"], [role="slider"]';

/** "On this page": the headings, one click away instead of a permanent column. */
function OutlineMenu({ headings, hrefFor, pending }: { headings: readonly Heading[]; hrefFor: (slug: string) => string; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEscapeLayer(open, () => {
    setOpen(false);
    button.current?.focus();
  });
  useEffect(() => {
    if (pending) setOpen(false);
  }, [pending]);
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>('a')?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!list.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [open]);
  return (
    <div className="outline-menu">
      <IconButton ref={button} label="On this page" aria-expanded={open} aria-controls={menuId} disabled={pending} onClick={() => setOpen((v) => !v)} data-action="outline">
        <ListTree />
      </IconButton>
      {open ? (
        <div ref={list} id={menuId} className="popover outline" role="navigation" aria-label="On this page">
          <ul>
            {headings.map((heading) => (
              <li key={heading.slug} data-depth={heading.depth}>
                <a
                  href={hrefFor(heading.slug)}
                  onClick={(event) => {
                    event.preventDefault();
                    setOpen(false);
                    navigate(hrefFor(heading.slug));
                  }}
                >
                  {heading.text}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function ChildList({ items }: { items: readonly DocumentSummary[] }) {
  return (
    <section className="child-section" aria-label="Contents">
      {groupByKind(items).map((group) => (
        <div key={group.kind} className="child-group">
          <h2 className="caption">{KIND_NAME[group.kind]}</h2>
          <ul className="child-list">
            {group.items.map((child) => (
              <li key={child.id}>
                <AppLink to={documentPath(child.id)} className="child-row card" data-doc-id={child.id}>
                  <span className="child-title">{child.title}</span>
                  {child.summary.trim().toLowerCase() !== child.title.trim().toLowerCase() ? (
                    <span className="child-summary">{child.summary}</span>
                  ) : null}
                  <span className="child-meta">
                    {child.children.length > 0 ? <span className="child-count">{child.children.length}</span> : null}
                    {child.work ? <WorkStateLabel state={child.work.state} className="status-compact" title={`Work: ${child.work.state}`} /> : null}
                    <DocumentStatusLabel status={child.status} className="status-compact" title={child.status} />
                  </span>
                  <ChevronRight aria-hidden="true" className="child-chevron" />
                </AppLink>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function IssueList({ title, issues }: { title: string; issues: readonly CatalogIssue[] }) {
  return (
    <section className="issues" aria-label={title}>
      <h2 className="caption">{title}</h2>
      <ul>
        {issues.map((issue, index) => (
          <li key={index} className={`issue issue-${issue.severity}`} data-issue-code={issue.code}>
            <span className="issue-head">
              <span className="issue-severity">{issue.severity}</span>
              <code className="issue-code">{issue.code}</code>
              <code className="issue-file">{issue.file}</code>
            </span>
            <span className="issue-message">{issue.message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DocumentRuleCheck({ id, onDone }: { id: string; onDone: () => void }) {
  const reads = useProjectReads();
  return (
    <RuleCheckControls
      onInstall={(report, signal) => installChecker(reads, report, signal)}
      onCheck={(report, signal) => runCheck(reads, id, signal, report, onDone)}
    />
  );
}

async function installChecker(reads: ProjectReads, report: (message: string) => void, signal: AbortSignal): Promise<string | null> {
  const outcome = await reads.installChecker(signal);
  if (signal.aborted) return 'The rule checker download was cancelled.';
  if (outcome.kind !== 'ok') {
    const message = outcome.kind === 'failed' ? outcome.message : 'The request failed.';
    report(message);
    return message;
  }
  const message = outcome.value.message ?? (outcome.value.state === 'ready' ? 'The rule checker is installed.' : 'The rule checker is not installed.');
  report(message);
  return message;
}

async function runCheck(reads: ProjectReads, id: string, signal: AbortSignal, report: (message: string) => void, onDone: () => void) {
  const started = await reads.startModelCheck(id, signal);
  if (started.kind !== 'ok') {
    report(started.kind === 'failed' ? started.message : 'The request failed.');
    return null;
  }
  let view = started.value;
  report(view.message);
  while ((view.state === 'running' || view.state === 'downloading') && view.id) {
    if (signal.aborted) break;
    try { await waitForPoll(400, signal); } catch { break; }
    const next = await reads.modelCheckRun(view.id, signal);
    if (next.kind !== 'ok') {
      report(next.kind === 'failed' ? next.message : 'The request failed.');
      return null;
    }
    view = next.value;
    report(view.message);
  }
  if (signal.aborted && view.id) {
    const cancelled = await reads.cancelModelCheck(view.id);
    return cancelled.kind === 'ok' ? cancelled.value : { id: view.id, state: 'cancelled' as const, message: 'The rule check was cancelled. No rule was marked as held.' };
  }
  if (view.result) onDone();
  return view;
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The rule check was cancelled.', 'AbortError'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

function UnknownDocument({ response }: { response: UnknownDocumentResponse }) {
  useEffect(() => {
    window.document.title = 'Document not found · Nessa Docs';
  }, []);
  return (
    <>
      <Titlebar current="Not found" />
      <div className="page not-found" data-page-state="not-found">
        <h1 tabIndex={-1}>No document “{response.id}”</h1>
        {response.rejected.length > 0 ? (
          <>
            <p>A file declares this ID, but it was rejected:</p>
            <IssueList title="Why it was rejected" issues={response.rejected} />
          </>
        ) : (
          <p>No accepted document in docs/state has this ID. Nothing else is shown in its place.</p>
        )}
        <p>
          <AppLink to="/">Open the system overview</AppLink> or search from the sidebar.
        </p>
      </div>
    </>
  );
}
