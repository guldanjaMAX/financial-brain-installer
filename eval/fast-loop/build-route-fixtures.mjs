// Explicit synthetic fixture authoring, never a replay fallback or live capture.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { BASE_CASES, CONTROLS } from '../../test/fixtures/fastloop-money/input.mjs';
import { sha256 } from './exact-tape.mjs';
import { replayRoute } from './route-replay.mjs';

// The streams in tapes.json and their reviewed additions stay frozen. The money
// questions are recorded again beside them with the present Worker. Document
// questions are not: the Worker now logs every model call, and this harness
// refuses all writes.
const cases = [...BASE_CASES, ...['M01/supported', 'M04/single', 'M06/typed', 'M09/posted', 'M10/on']
  .map(id => CONTROLS.find(c => c.id === id))];
const run = replayRoute({ cases, capture: true });
assert.equal(run.observations.length, cases.length);
assert.ok(run.observations.every(o => o.execution_status === 'complete'),
  JSON.stringify(run.observations.filter(o => o.execution_status !== 'complete').map(o => ({ id: o.id, fatal: o.fatal }))));
assert.ok(Object.values(run.tapes).every(tape => ['d1', 'provider', 'model'].every(channel => tape[channel].every(entry => !entry.error))),
  'ordinary fixtures must not conceal an unexpected dependency error');
const tapes = { ...run.tapes };
for (const authority of ['proxy', 'anonymous']) {
  const input = CONTROLS.find(c => c.id === 'M06/typed');
  const peer = replayRoute({ cases: [input], capture: true, authority });
  assert.ok(peer.observations.every(o => o.execution_status === 'complete'));
  tapes[`authority/${authority}`] = peer.tapes[input.id];
}
// Each query text is stored once, under its own hash. One line per query and case.
const queries = {};
const once = value => {
  if (Array.isArray(value) && value.length === 2 && value[0] === 'string' && /^\s*(?:\/\*[\s\S]*?\*\/\s*)?(?:SELECT|WITH)\b/.test(value[1])) {
    queries[sha256(value[1])] = value[1];
    return ['query', sha256(value[1])];
  }
  if (Array.isArray(value)) return value.map(once);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, once(child)])) : value;
};
const streams = once(tapes);
const lines = object => Object.entries(object).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',\n');
const bytes = `{"schema":1,"version":"money-route-v1",\n"queries":{\n${lines(queries)}},\n"cases":{\n${lines(streams)}}}\n`;
writeFileSync(new URL('../../test/fixtures/fastloop-route/money-route-v1.json', import.meta.url), bytes);
console.log(`Synthetic tapes authored: ${Object.keys(tapes).length}; no provider calls. Pin in route-replay.mjs: ${sha256(bytes)}`);
