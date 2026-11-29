import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { checkSpec } from '../dist/server/server/model-check/run.js';
import { TLA_JAR } from '../dist/server/server/model-check/pins.js';
import { modelDigest } from '../dist/server/server/model-check/record.js';

const jar = resolve(process.argv[2] ?? '');
assert.equal(createHash('sha256').update(await readFile(jar)).digest('hex'), TLA_JAR.sha256, 'Pass the pinned TLC 1.7.4 jar path.');
const at = new URL('../docs/state/tla/mcp-project/', import.meta.url);
const [spec, config] = await Promise.all(['ProjectDocs.tla', 'ProjectDocs.cfg'].map((name) => readFile(new URL(name, at), 'utf8')));
const steps = Object.fromEntries(['Start', 'Edit', 'Location', 'Observe', 'Respond', 'OtherTools'].map((step) => [step, step]));
const run = (text) => checkSpec({ spec: text, config, steps, nodeIds: [], java: 'java', jar, signal: new AbortController().signal });
const baseline = await run(spec);
assert.equal(baseline.state, 'passed', JSON.stringify(baseline));
assert.equal(baseline.findings.held.length, 7);
console.log(JSON.stringify({ checker: 'tlc-1.7.4', modelDigest: modelDigest(spec, config), ...baseline }));

const controls = [
  ['OptInOnly', 'mode = "project"\n    /\\ disclosed', 'mode \\in {"bundle", "project"}\n    /\\ disclosed', ['Start', 'Location']],
  ['Contained', 'THEN "none" ELSE "in-scope"', 'THEN "none" ELSE IF observed.status = "escape" THEN "outside" ELSE "in-scope"', ['Edit', 'Observe', 'Respond']],
  ['InvalidIsNotValid', 'observed.status = "clean" -> "valid"', 'observed.status \\in {"clean", "invalid"} -> "valid"', ['Edit', 'Observe', 'Respond']],
  ['CleanReturnsContent', 'observed.status = "clean" -> "valid"', 'observed.status = "clean" -> "failed"', ['Observe', 'Respond']],
  ['UnavailableFailsClosed', 'THEN "none" ELSE "in-scope"', 'THEN "in-scope" ELSE "in-scope"', ['Edit', 'Observe', 'Respond']],
  ['FreshAtRead', 'captured |-> observed.revision', 'captured |-> IF response.payload = "in-scope" THEN response.captured ELSE observed.revision', ['Edit', 'Observe', 'Respond']],
  ['FreshAtRead', 'revision |-> version]\n', 'revision |-> IF observed.tool = "none" THEN version ELSE observed.revision]\n', ['Edit', 'Observe', 'Respond']],
  ['NoProjectWrites', "wrote' = wrote", "wrote' = (wrote \\/ (response.status = \"valid\" /\\ observed.revision = 2))", ['Observe', 'Respond', 'OtherTools']],
];
for (const [rule, from, to, actions] of controls) {
  assert.equal(spec.split(from).length, 2, rule);
  const mutant = await run(spec.replace(from, to));
  assert.equal(mutant.state, 'broke', JSON.stringify(mutant));
  assert.deepEqual(mutant.findings.unchecked, []);
  assert.equal(mutant.findings.stop, undefined);
  assert.deepEqual(mutant.findings.broke.map((item) => item.rule), [rule]);
  for (const action of actions) assert.ok(mutant.findings.broke[0].path.includes(action), JSON.stringify(mutant));
  console.log(JSON.stringify({ expected: rule, ...mutant.findings }));
}
