import { z } from 'zod';

export const MAX_READER_POST_BYTES = 4 * 1024 * 1024;

const identity = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const selector = z.string().min(1).max(1000);
const displayText = z.string().max(16000);
const catalogKey = z.string().max(1000).regex(/^docs\/state\/[^\\\u0000-\u001f]+\.[Mm][Dd]$/)
  .refine((key) => key.split('/').every((segment) => segment && segment !== '.' && segment !== '..'));
const elementKind = z.enum(['node', 'edge', 'button', 'link', 'source']);
const view = z.enum(['diagrams', 'details']);
const coordinates = z.number().min(-1000000).max(1000000);
const empty = z.strictObject({});
const scale = z.number().min(0.25).max(4);
const exactlyOne = (values: object) => Object.values(values).filter((value) => value !== undefined).length === 1;

export const liveReaderInputs = {
  list_pages: empty,
  open_page: z.strictObject({ title: selector.optional(), index: z.number().int().nonnegative().optional(), path: catalogKey.optional() }).refine(exactlyOne, 'Provide exactly one of title, index, or path.'),
  next_page: empty,
  previous_page: empty,
  go_back: empty,
  go_forward: empty,
  list_sections: empty,
  scroll_to_section: z.strictObject({ heading: selector.optional(), anchor: selector.optional() }).refine(exactlyOne, 'Provide exactly one of heading or anchor.'),
  scroll: z.strictObject({ direction: z.enum(['up', 'down', 'top', 'bottom']), amount: z.number().positive().max(10000).optional() })
    .refine(({ direction, amount }) => amount === undefined || direction === 'up' || direction === 'down', 'An amount is only valid for up or down.'),
  set_view: z.strictObject({ view }),
  list_elements: z.strictObject({ kind: elementKind.optional() }),
  click_element: z.strictObject({ label: selector.optional(), id: selector.optional() }).refine(exactlyOne, 'Provide exactly one of label or id.'),
  close_detail: empty,
  zoom_chart: z.strictObject({ level: scale.optional(), fit: z.literal(true).optional() }).refine(exactlyOne, 'Provide exactly one of level or fit.'),
  pan_chart: z.strictObject({ dx: coordinates, dy: coordinates }),
  highlight: z.strictObject({ id: selector, duration: z.number().int().min(1).max(10000).optional() }),
  type_text: z.strictObject({ field: z.literal('search'), text: z.string().max(1000), submit: z.boolean().optional() }),
  search_docs: z.strictObject({ query: selector }),
  open_source: z.strictObject({ id: selector }),
  get_state: empty,
  read_visible_text: z.strictObject({ max_chars: z.number().int().min(1).max(16000).optional() }),
} as const;

export type LiveReaderTool = keyof typeof liveReaderInputs;
const commandOf = <Name extends LiveReaderTool>(name: Name) => z.strictObject({ name: z.literal(name), input: liveReaderInputs[name] });

export const readerCommandSchema = z.discriminatedUnion('name', [
  commandOf('list_pages'), commandOf('open_page'), commandOf('next_page'), commandOf('previous_page'),
  commandOf('go_back'), commandOf('go_forward'), commandOf('list_sections'), commandOf('scroll_to_section'),
  commandOf('scroll'), commandOf('set_view'), commandOf('list_elements'), commandOf('click_element'),
  commandOf('close_detail'), commandOf('zoom_chart'), commandOf('pan_chart'), commandOf('highlight'),
  commandOf('type_text'), commandOf('search_docs'), commandOf('open_source'), commandOf('get_state'),
  commandOf('read_visible_text'),
]);
export type ReaderCommand = z.infer<typeof readerCommandSchema>;
export const readerPeerSchema = z.strictObject({ listener: identity, client: identity, project: identity });
export const readerTargetSchema = readerPeerSchema.extend({ grant: identity });
export type ReaderPeer = z.infer<typeof readerPeerSchema>;
export type ReaderTarget = z.infer<typeof readerTargetSchema>;

const page = z.strictObject({ title: selector, index: z.number().int().nonnegative(), path: catalogKey });
const section = z.strictObject({ heading: selector, anchor: selector });
const element = z.strictObject({ id: selector, label: selector, kind: elementKind });
const detail = z.strictObject({ title: selector, text: displayText });
export const readerStateSchema = z.strictObject({
  page: page.nullable(),
  view: view.or(z.literal('work')).nullable(),
  section: section.nullable(),
  selectedElement: element.nullable(),
  detail: detail.nullable(),
  scroll: z.strictObject({ top: coordinates.nonnegative(), max: coordinates.nonnegative() }).optional(),
  chart: z.strictObject({ level: z.number().positive().max(4), x: coordinates, y: coordinates }).optional(),
});
export type ReaderState = z.infer<typeof readerStateSchema>;

export const readerResultCodeSchema = z.enum([
  'unavailable', 'ambiguous', 'not-enabled', 'not-pinned', 'stale-target', 'busy',
  'canceled', 'timeout', 'unsupported', 'invalid-command', 'disconnected', 'response-too-large', 'invalid-response',
]);
export type ReaderResultCode = z.infer<typeof readerResultCodeSchema>;
export const readerResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    state: readerStateSchema,
    data: z.union([
      z.strictObject({ pages: z.array(page).max(10000) }),
      z.strictObject({ sections: z.array(section).max(5000) }),
      z.strictObject({ elements: z.array(element).max(5000) }),
      z.strictObject({ matches: z.array(page.extend({ snippet: displayText })).max(1000) }),
      z.strictObject({ field: z.literal('search'), value: z.string().max(1000) }),
      z.strictObject({ source: z.strictObject({ title: selector, path: selector }) }),
      z.strictObject({ text: displayText }),
    ]).optional(),
  }),
  z.strictObject({
    status: z.literal('refused'),
    code: readerResultCodeSchema,
    state: readerStateSchema.optional(),
  }),
]);
export type ReaderResult = z.infer<typeof readerResultSchema>;

export const readerEvents = {
  ready: z.strictObject({ peer: readerPeerSchema, available: z.boolean() }),
  changed: empty,
  watch_status: z.strictObject({ status: z.enum(['active', 'partial', 'unavailable']) }),
  availability: z.strictObject({ available: z.boolean() }),
  command: z.strictObject({ target: readerTargetSchema, requestId: identity, command: readerCommandSchema }),
  cancel: z.strictObject({ requestId: identity }),
  revoked: z.strictObject({ target: readerTargetSchema }),
} as const;
export const readerPostSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('enable'), peer: readerPeerSchema }),
  z.strictObject({ kind: z.literal('revoke'), ...readerEvents.revoked.shape }),
  z.strictObject({ kind: z.literal('state'), target: readerTargetSchema, state: readerStateSchema }),
  z.strictObject({ kind: z.literal('reply'), target: readerTargetSchema, requestId: identity, result: readerResultSchema }),
]);
export type ReaderPost = z.infer<typeof readerPostSchema>;
export const readerEnableResponseSchema = z.strictObject({ ok: z.literal(true), target: readerTargetSchema });

export const agentEvents = {
  ready: z.strictObject({ agent: identity }),
  revoked: readerEvents.revoked,
  state_changed: z.strictObject({ target: readerTargetSchema, state: readerStateSchema }),
} as const;
export const agentCommandSchema = z.strictObject({ agent: identity, target: readerTargetSchema.nullable(), command: readerCommandSchema })
  .refine(({ target, command }) => target !== null || command.name === 'get_state', 'Only get_state may select without a target.');
export type AgentCommand = z.infer<typeof agentCommandSchema>;
export const agentCommandResponseSchema = z.strictObject({ target: readerTargetSchema.optional(), result: readerResultSchema })
  .refine(({ target, result }) => target !== undefined || result.status === 'refused', 'A successful command must name its target.');
export type AgentCommandResponse = z.infer<typeof agentCommandResponseSchema>;
