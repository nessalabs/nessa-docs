import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { checkSpec, nodeCommandRunner } from '../dist/server/server/model-check/run.js';
import { counterexample, violatedRule } from '../dist/server/server/model-check/trace.js';

const [jar, java = 'java'] = process.argv.slice(2);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
assert.equal(digest(await readFile(jar)), '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88');
const folder = new URL('../docs/state/', import.meta.url);
const read = (path) => readFile(new URL(path, folder), 'utf8');
const [spec, config, page] = await Promise.all([read('tla/LiveReader.tla'), read('tla/LiveReader.cfg'), read('live-reader.md')]);
const { model: { steps } } = parse(page.match(/^---\n([\s\S]*?)\n---\n/)[1]);
const browserStates = ['disconnected', 'viewing', 'ready'];
for (const node of browserStates) assert.match(page, new RegExp(' --> ' + node + ':'));

const check = async (input, configuration = config, limits) => {
  const traces = new Map();
  const result = await checkSpec({
    spec: input, config: configuration, jar, java, steps, nodeIds: browserStates, signal: new AbortController().signal, limits,
    run: { async run(...args) {
      const processResult = await nodeCommandRunner.run(...args);
      const rule = violatedRule(processResult.stdout);
      if (rule) traces.set(rule, counterexample(processResult.stdout));
      return processResult;
    } },
  });
  return { result, traces };
};

console.log(JSON.stringify({ spec: digest(spec), config: digest(config), combined: digest(spec + '\0' + config) }));
const { result: baseline } = await check(spec);
assert.equal(baseline.state, 'passed', JSON.stringify(baseline));
assert.deepEqual(baseline.findings.unchecked, []);
console.log(JSON.stringify(baseline));

const clause = (text) => '/\\ ' + text;
const requireMatch = (input, text) => assert.equal(input.split(text).length, 2, text);
const controlLimits = { maxDistinctStates: 6_000, timeoutMs: 20_000 };
const fields = ['listener', 'client', 'project', 'grant', 'request'];
const applyGuards = (owner, grant) => 'IN ' + clause(owner) + '\n        ' + clause(grant) + '\n        ' + clause('CurrentInventory(command)');
const cases = [
  ['wrong pairing session', 'PairedDispatch', clause('sender = route.paired'), clause('sender = "other-session"'), ['RouteEnable', 'RouteDispatch']],
  ['browser cannot dispatch', 'PairedDispatch', clause('sender = route.paired'), clause('sender = "browser"'), ['RouteEnable', 'RouteDispatch']],
  ['pinned dispatch skips current paired owner', 'PairedDispatch', clause('sender = route.paired'),
    clause('pinned /\\ sender = route.pin.sender'), ['RoutePin', 'RouteReplacePair', 'RouteDispatch'], /pinned \|-> TRUE/],
  ['pinned dispatch skips current reader uniqueness', 'UniqueDispatch', clause('route.enabled \\ {tab} = {}'),
    clause('pinned'), ['RouteEnable', 'RoutePin', 'RouteEnable', 'RouteDispatch'], /pinned \|-> TRUE/],
  ['dispatch without any stream', 'OptInDispatch', clause('tab \\in route.enabled'), clause('TRUE'), ['RouteDispatch'], /live \|-> \{\}/],
  ['dispatch without a grant', 'OptInDispatch', clause('tab \\in route.enabled'), clause('tab \\in route.live'), ['RouteOpen', 'RouteDispatch']],
  ...[1, 2].map((project) => [
    'ambiguity across tabs with second project ' + project, 'UniqueDispatch',
    clause('route.enabled \\ {tab} = {}'), clause('route.secondProject = ' + project), ['RouteEnable', 'RouteEnable', 'RouteDispatch'],
  ]),
  ...fields.map((field) => [
    'wrong outgoing ' + field, 'RoutedEnvelope', clause('target.' + field + ' = expected.' + field), clause('TRUE'),
    ['RouteEnable', 'RouteDispatch'], new RegExp(field + ' \\|-> 99'),
  ]),
  ['reconnect reuses an epoch', 'FreshConnection', 'LET epoch == flight.epoch + 1',
    'LET epoch == IF flight.epoch = 0 THEN 1 ELSE flight.epoch', ['Connect', 'ObserveDisconnect', 'Connect']],
  ['reconnect inherits ready', 'ReadyWithGrant', '!.phase = "viewing", !.epoch = epoch',
    '!.phase = IF flight.epoch = 0 THEN "viewing" ELSE "ready", !.epoch = epoch', ['Connect', 'ObserveDisconnect', 'Connect'], /phase \|-> "ready"/],
  ['hand takeover leaves grant active', 'ClosedWithoutGrant', '!.phase = "viewing", !.grant = 0',
    '!.phase = "viewing"', ['Enable', 'Manual'], /phase \|-> "viewing"/],
  ['observed disconnect leaves grant active', 'ClosedWithoutGrant', '!.phase = "disconnected", !.grant = 0',
    '!.phase = "disconnected"', ['Enable', 'ObserveDisconnect'], /phase \|-> "disconnected"/],
  ['rearm reuses a grant', 'FreshGrant', 'LET grant == flight.grants + 1',
    'LET grant == IF flight.grants = 0 THEN 1 ELSE flight.grants', ['Enable', 'Manual', 'Cancel', 'Enable']],
  ['old pin controls a new grant', 'PinnedGrant', clause('PinnedToBroker'), clause('TRUE'),
    ['Enable', 'Pin', 'Manual', 'Cancel', 'Enable', 'Dispatch']],
  ['reuse a request ID in one grant', 'FreshRequest', 'Cardinality(previous) + 1', '1',
    ['Dispatch', 'Deliver', 'Apply', 'Reply', 'Dispatch']],
  ['overwrite a pending request', 'SinglePending', clause('flight.pending = 0'), clause('TRUE'),
    ['Dispatch', 'Dispatch']],
  ['hand input leaves the arming stream open', 'AbortEnableCloses', 'LET phase == "disconnected"', 'LET phase == "viewing"',
    ['RequestEnable', 'HandWhileArming']],
  ['enable approves a closed listener', 'EnableOnClosed', clause('epoch \\notin flight.closed'), clause('TRUE'),
    ['RequestEnable', 'BrokerClose', 'AcceptEnable'], undefined, ['BrokerOwnerLive']],
  ['late enable response activates after hand input and replacement', 'ScopedActivation', clause('CurrentEnable(epoch)'),
    clause('flight.enable # 0 /\\ epoch < flight.epoch'),
    ['RequestEnable', 'AcceptEnable', 'HandWhileArming', 'Connect', 'RequestEnable', 'Activate']],
  ['late enable response activates on a locally disconnected stream', 'ScopedActivation', clause('CurrentEnable(epoch)'),
    clause('flight.phase = "disconnected"'), ['RequestEnable', 'AcceptEnable', 'HandWhileArming', 'Activate']],
  ['a completed enable operation accepts its response again', 'ScopedActivation', clause('CurrentEnable(epoch)'),
    clause('CurrentEnable(epoch) \\/ flight.phase = "ready"'), ['RequestEnable', 'AcceptEnable', 'Activate', 'Activate']],
  ['pre-activation delivery waits and later applies', 'ApplyAfterEarlyDelivery', clause('~BeforeActivation(flight.issued[i])'), clause('TRUE'),
    ['RequestEnable', 'AcceptEnable', 'Dispatch', 'Deliver', 'Activate', 'Apply']],
  ['queued command runs after hand takeover', 'ApplyWithGrant', applyGuards('OwnConnection(command)', 'CurrentGrant(command)'),
    applyGuards('OwnConnection(command)', 'flight.grant = 0'), ['Dispatch', 'Manual', 'Apply'], /phase \|-> "viewing"/],
  ['stale packet receives a new grant after rearm', 'ApplyWithGrant', applyGuards('OwnConnection(command)', 'CurrentGrant(command)'),
    applyGuards('OwnConnection(command)', 'flight.grant = 2'), ['Dispatch', 'Manual', 'Cancel', 'Enable', 'Apply'], /grant \|-> 2/],
  ...['stream', 'project'].map((scenario) => [
    'queued packet reaches the replacement ' + scenario, 'ApplyOnOwner', applyGuards('OwnConnection(command)', 'CurrentGrant(command)'),
    applyGuards('scenario = "' + scenario + '"', 'CurrentGrant(command)'),
    ['Dispatch', 'ObserveDisconnect', 'Connect', 'Enable', 'Apply'], new RegExp('scenario = "' + scenario + '"'),
  ]),
  ['accept an element ID from the old view', 'ApplyCurrentInventory', clause('CurrentInventory(command)'), clause('TRUE'),
    ['ReplaceInventory', 'Apply'], /inventory \|-> 2/],
  ['replacement view reuses an element ID', 'FreshElement', 'LET element == 2', 'LET element == 1',
    ['ReplaceInventory']],
  ['apply duplicate command', 'ApplyOnce', '        /\\ ~Seen(command)\n        /\\ flight.inbox \\notin flight.canceled',
    '        /\\ flight.inbox \\notin flight.canceled', ['Dispatch', 'Deliver', 'Apply', 'Deliver', 'Apply']],
  ['apply after the browser observes request cancellation', 'ApplyAfterCancel', clause('flight.inbox \\notin flight.canceled'),
    clause('TRUE'), ['Dispatch', 'Timeout', 'ObserveCancel', 'Apply']],
  ['settle before the reader decided', 'ReplyAfterDecision', clause('slot \\in flight.finished'), clause('TRUE'),
    ['Dispatch', 'Reply']],
  ['settle a duplicate reply', 'ReplyOnlyPending', clause('slot = flight.pending'),
    clause('slot = flight.pending \\/ (flight.pending = 0 /\\ flight.phase = "ready")'),
    ['Dispatch', 'Deliver', 'Apply', 'Reply', 'Reply']],
  ['accept a late reply after hand takeover canceled it', 'ReplyOnlyPending', clause('slot = flight.pending'),
    clause('slot = flight.pending \\/ (scenario = "manual" /\\ flight.pending = 0 /\\ flight.broker = NoOwner /\\ flight.phase = "viewing")'),
    ['Dispatch', 'Deliver', 'Apply', 'Manual', 'Cancel', 'Reply'], /applied \|-> \{1\}/],
  ...fields.map((field) => [
    'wrong reply ' + field, 'ReplyCorrelation', clause('reply.' + field + ' = expected.' + field), clause('TRUE'),
    ['Dispatch', 'Deliver', 'Apply', 'Reply'], new RegExp(field + ' \\|-> 99'),
  ]),
  ['settle request 2 with a real reply from request 1', 'ReplyCorrelation', clause('reply.request = expected.request'),
    clause('reply.request = expected.request \\/ (reply.request = 1 /\\ expected.request = 2)'),
    ['Dispatch', 'Deliver', 'Apply', 'Reply', 'Dispatch', 'Deliver', 'Apply', 'Reply']],
  ['late cancel clears new pending work', 'ScopedCancel', clause('notice = flight.broker'),
    clause('notice = flight.broker \\/ flight.pending # 0'), ['Enable', 'Manual', 'Cancel', 'Enable', 'Dispatch', 'Cancel']],
  ['late close clears replacement work', 'ScopedClose', 'dropWork == ownsWork',
    'dropWork == ownsWork \\/ (epoch < flight.broker.epoch /\\ flight.pending # 0)',
    ['ObserveDisconnect', 'Connect', 'Enable', 'Dispatch', 'BrokerClose']],
  ['close leaves broker authorization active', 'BrokerOwnerLive', 'dropWork == ownsWork', 'dropWork == ownsWork /\\ flight.pending = 0',
    ['Dispatch', 'BrokerClose']],
  ['close leaves its request pending', 'PendingHasOwner', '!.pending = IF dropWork THEN 0 ELSE @', '!.pending = @',
    ['Dispatch', 'BrokerClose']],
  ['cancel leaves its request pending', 'PendingHasOwner', '!.broker = NoOwner, !.pending = 0', '!.broker = NoOwner',
    ['Dispatch', 'Manual', 'Cancel']],
];

async function verifyControl([label, rule, original, replacement, milestones, end, downstream = []]) {
  requireMatch(spec, original);
  const { result, traces } = await check(spec.replace(original, replacement), config, controlLimits);
  assert.equal(result.state, 'broke', label + ': ' + JSON.stringify(result));
  assert.deepEqual(result.findings.unchecked, [], label);
  assert.deepEqual(result.findings.broke.map((item) => item.rule), [rule, ...downstream], label);
  const trace = traces.get(rule);
  const actions = trace.map((step) => step.action);
  assert.equal(actions.at(-1), milestones.at(-1), label + ': ' + actions.join(' → '));
  let cursor = 0;
  for (const action of actions) if (action === milestones[cursor]) cursor += 1;
  assert.equal(cursor, milestones.length, label + ': ' + actions.join(' → '));
  assert.deepEqual(result.findings.broke[0].path, actions.map((action) => steps[action]), label);
  const terminal = trace.at(-1).assignments.join('\n');
  if (end) assert.match(terminal, end, label);
  const phase = terminal.match(/phase \|-> "([^"]+)"/)?.[1];
  assert.ok(phase === 'inactive' || browserStates.includes(phase), label);
  assert.deepEqual(result.findings.broke[0].states, phase === 'inactive' ? [] : [phase], label);
  return { label, rule, actions, state: phase, states: result.findings.states, ...(downstream.length ? { downstream } : {}) };
}

const failures = [];
for (let i = 0; i < cases.length; i += 3) {
  const batch = cases.slice(i, i + 3);
  const results = await Promise.allSettled(batch.map(verifyControl));
  results.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') console.log(JSON.stringify(outcome.value));
    else failures.push(new Error(batch[index][0], { cause: outcome.reason }));
  });
}
if (failures.length > 0) throw new AggregateError(failures);

const witnessRule = 'ReachesEffectAfterUnknown';
const witnessSpec = spec.replace(
  /\n====\s*$/,
  '\n' + witnessRule + ' == ~(flight.appliedAfterUnknown /\\ flight.canceled = {})\n====\n',
);
const witnessConfig = config + '\nINVARIANT ' + witnessRule + '\n';
const { result: witness, traces } = await check(witnessSpec, witnessConfig, controlLimits);
assert.equal(witness.state, 'broke', JSON.stringify(witness));
assert.deepEqual(witness.findings.unchecked, []);
assert.deepEqual(witness.findings.broke.map((item) => item.rule), [witnessRule]);
const witnessTrace = traces.get(witnessRule);
assert.ok(witnessTrace.findIndex((step) => step.action === 'Timeout') > 0);
assert.ok(!witnessTrace.some((step) => step.action === 'ObserveCancel'));
assert.equal(witnessTrace.at(-1).action, 'Apply');
console.log(JSON.stringify({ witness: witnessRule, actions: witnessTrace.map((step) => step.action) }));
