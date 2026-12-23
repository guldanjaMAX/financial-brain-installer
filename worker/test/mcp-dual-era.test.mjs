import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import worker from '../src/index.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { MONEY_REPLY_MAX_BYTES } from '../src/lib/money-query-contract.js';
import { ledgerFixture, NOW } from './ledger-review-fixture.mjs';

const ORIGIN = 'https://brain.invalid';
const CURRENT = '2026-07-28';
const LEGACY = ['2025-03-26', '2025-06-18', '2025-11-25'];
const TOOLS = ['ask', 'search', 'fetch', 'brain_money_guide', 'brain_money_overview', 'brain_money_query'];
const hash = value => createHash('sha256').update(value).digest('hex');
const dataReads = calls => calls.filter(sql => /\b(?:FROM|JOIN)\s+(?:documents|chunks|chunks_fts|fin_\w+|txn|coverage)\b/i.test(sql));

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const f = ledgerFixture(t);
  f.env.MCP_DUAL_ERA_PILOT = '1';
  const token = randomBytes(32).toString('base64url');
  f.raw(`INSERT INTO oauth_tokens
    (token_hash,client_id,scope,session_generation,created_at,expires_at)
    VALUES (?,'fixture-client','librarian',1,?,?)`, hash(token), Date.now(), Date.now() + 60_000);
  let paid = 0;
  f.env.AI.run = async (model, input) => {
    paid++;
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2]] };
    return String(input?.messages?.[0]?.content || '').includes('verify a proposed answer')
      ? { response: { supported: true, complete: true, evidence: [1], reason: 'direct synthetic evidence' } }
      : { response: 'The synthetic record states the approved amount is 42 [1].' };
  };
  const doc = (body = 'Synthetic record states the approved amount is 42.') => {
    const revision = hash(body);
    f.raw(`INSERT OR REPLACE INTO documents
      (doc_uid,source,source_id,title,uri,content_hash,document_date,date_source,date_reliable,text_source,text_reliable,ingested_at)
      VALUES ('fixture:record','fixture','record','Synthetic record','https://records.invalid/fixture',? ,?,'fixture',1,'native',1,?)`, revision, Date.now(), Date.now());
    f.raw("DELETE FROM chunks WHERE doc_uid='fixture:record'");
    f.raw(`INSERT INTO chunks (chunk_uid,doc_uid,source,chunk_ix,text)
      VALUES ('fixture:record#0','fixture:record','fixture',0,?)`, body);
    return revision;
  };
  doc();
  const envelope = (method, params = {}, version = CURRENT, id = 1) => ({
    jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method,
    params: version === CURRENT ? { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientCapabilities': {},
    } } : params,
  });
  const request = (message, { version = CURRENT, headers = {}, method = 'POST', raw, bearer = token } = {}) => {
    const base = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${bearer}` };
    if (version) base['MCP-Protocol-Version'] = version;
    if (version === CURRENT && message?.method) {
      base['Mcp-Method'] = message.method;
      if (message.params?.name) base['Mcp-Name'] = message.params.name;
    }
    return new Request(`${ORIGIN}/mcp`, { method, headers: { ...base, ...headers },
      ...(method === 'POST' ? { body: raw ?? JSON.stringify(message) } : {}) });
  };
  const send = async (message, options) => {
    const r = await worker.fetch(request(message, options), f.env, { waitUntil() {} });
    const wire = await r.text();
    return { status: r.status, headers: r.headers, body: r.status === 202 ? null : JSON.parse(wire),
      bytes: Buffer.byteLength(wire) };
  };
  const call = (name, args = {}, { version = CURRENT, id = 1, ...options } = {}) =>
    send(envelope('tools/call', { name, arguments: args }, version, id), { version, ...options });
  return { ...f, token, doc, envelope, request, send, call, get paid() { return paid; } };
}

// This independent validator covers every schema keyword used by this surface.
// Unknown schema keywords fail the harness rather than silently skipping them.
function validate(schema, value, path = '$') {
  for (const key of Object.keys(schema)) assert.ok([
    '$schema','type','properties','required','additionalProperties','items','enum','const',
    'minimum','maximum','minLength','maxLength','minItems','maxItems','description','anyOf',
  ].includes(key), `unimplemented schema keyword ${key}`);
  if (schema.anyOf) {
    assert.ok(schema.anyOf.some(arm => { try { validate(arm, value, path); return true; } catch { return false; } }), path);
    return;
  }
  const typeMatches = type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
    : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : type === 'integer' ? Number.isSafeInteger(value) : typeof value === type;
  if (schema.type) assert.ok([schema.type].flat().some(typeMatches), `${path}: ${schema.type}`);
  if (schema.enum) assert.ok(schema.enum.includes(value), path);
  if ('const' in schema) assert.deepEqual(value, schema.const, path);
  if (typeof value === 'number') {
    if ('minimum' in schema) assert.ok(value >= schema.minimum, path);
    if ('maximum' in schema) assert.ok(value <= schema.maximum, path);
  }
  if (typeof value === 'string') {
    if ('minLength' in schema) assert.ok(value.length >= schema.minLength, path);
    if ('maxLength' in schema) assert.ok(value.length <= schema.maxLength, path);
  }
  if (Array.isArray(value)) {
    if ('minItems' in schema) assert.ok(value.length >= schema.minItems, path);
    if ('maxItems' in schema) assert.ok(value.length <= schema.maxItems, path);
    value.forEach((item, i) => validate(schema.items || {}, item, `${path}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const key of schema.required || []) assert.ok(Object.hasOwn(value, key), `${path}.${key} required`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties?.[key]) validate(schema.properties[key], item, `${path}.${key}`);
      else assert.notEqual(schema.additionalProperties, false, `${path}.${key} unexpected`);
    }
  }
}

test('current requests need no initialize; discovery and all legacy handshakes reach real tools', async t => {
  const f = setup(t);
  const discover = await f.send(f.envelope('server/discover'));
  assert.equal(discover.status, 200);
  assert.equal(discover.body.result.resultType, 'complete');
  assert.deepEqual(discover.body.result.supportedVersions, [CURRENT, ...LEGACY]);
  assert.ok(discover.body.result._meta['io.modelcontextprotocol/serverInfo']);
  for (const version of [CURRENT, ...LEGACY]) {
    if (version !== CURRENT) {
      const init = await f.send(f.envelope('initialize', { protocolVersion: version, capabilities: {},
        clientInfo: { name: 'fixture', version: '1' } }, version), { version: null });
      assert.equal(init.body.result.protocolVersion, version);
      const notify = f.envelope('notifications/initialized', {}, version);
      delete notify.id;
      assert.equal((await f.send(notify, { version })).status, 202);
    }
    const listed = await f.send(f.envelope('tools/list', {}, version), { version });
    assert.deepEqual(listed.body.result.tools.map(tool => tool.name).sort(), [...TOOLS, 'conversations', 'send_help_note', 'brain_status'].sort());
    const reply = await f.call('fetch', { id: 'fixture:record' }, { version, id: version });
    assert.equal(reply.status, 200);
    assert.match(reply.body.result.content[0].text, /approved amount is 42/);
    if (version === CURRENT) assert.equal(reply.body.result.resultType, 'complete');
    assert.equal(reply.headers.has('Mcp-Session-Id'), false);
  }
  assert.ok(dataReads(f.calls).length >= 4, 'all eras reached real corpus reads');
});

test('pilot defaults off and the older no-header path keeps working', async t => {
  const f = setup(t); delete f.env.MCP_DUAL_ERA_PILOT;
  const current = await f.send(f.envelope('tools/list'));
  assert.equal(current.status, 400);
  assert.equal(current.body.error.code, -32022);
  assert.ok(!current.body.error.data.supported.includes(CURRENT));
  const old = await f.call('fetch', { id: 'fixture:record' }, { version: null });
  assert.match(old.body.result.content[0].text, /approved amount is 42/);
});

const invalidArms = [
  ['unsupported version', (f, m) => ({ m, opts: { version: '1900-01-01' } }), 400, -32022],
  ['header/body version mismatch', (f, m) => { m.params._meta['io.modelcontextprotocol/protocolVersion'] = LEGACY[0]; return { m }; }, 400, -32020],
  ['header/body method mismatch', (f, m) => ({ m, opts: { headers: { 'Mcp-Method': 'tools/list' } } }), 400, -32020],
  ['header/body tool mismatch', (f, m) => ({ m, opts: { headers: { 'Mcp-Name': 'ask' } } }), 400, -32020],
  ['missing method header', (f, m) => ({ m, opts: { headers: { 'Mcp-Method': '' } } }), 400, -32020],
  ['missing capabilities', (f, m) => { delete m.params._meta['io.modelcontextprotocol/clientCapabilities']; return { m }; }, 400, -32602],
  ['invalid present Origin', (f, m) => ({ m, opts: { headers: { Origin: 'https://other.invalid' } } }), 403, 'MCP_ORIGIN_INVALID'],
  ['opaque Origin', (f, m) => ({ m, opts: { headers: { Origin: 'null' } } }), 403, 'MCP_ORIGIN_INVALID'],
  ['malformed envelope', (f, m) => { m.jsonrpc = '1.0'; return { m }; }, 400, -32600],
  ['null request id', (f, m) => { m.id = null; return { m }; }, 400, -32600],
  ['tool notification cannot execute', (f, m) => { delete m.id; return { m }; }, 400, -32600],
  ['oversized unknown-length body', (f, m) => ({ m, opts: { raw: JSON.stringify(m) + ' '.repeat(70_000) } }), 413, 'MCP_BODY_TOO_LARGE'],
];
for (const [name, change, status, code] of invalidArms) test(`${name} reaches its validator before data reads`, async t => {
  const f = setup(t);
  assert.equal((await f.call('fetch', { id: 'fixture:record' })).status, 200, 'green control');
  f.calls.length = 0;
  const { m, opts } = change(f, f.envelope('tools/call', { name: 'fetch', arguments: { id: 'fixture:record' } }));
  const result = await f.send(m, opts);
  assert.equal(result.status, status);
  assert.equal(typeof code === 'string' ? result.body.error.data?.code : result.body.error.code, code, 'named validator reached');
  assert.equal(dataReads(f.calls).length, 0);
  assert.equal(f.paid, 0);
});

test('expired authentication reaches the token lookup and never the corpus', async t => {
  const f = setup(t);
  assert.equal((await f.call('fetch', { id: 'fixture:record' })).status, 200);
  f.raw('UPDATE oauth_tokens SET expires_at=?', Date.now());
  f.calls.length = 0;
  const reply = await f.call('fetch', { id: 'fixture:record' });
  assert.equal(reply.status, 401);
  assert.ok(f.calls.some(sql => /SELECT.*FROM oauth_tokens/.test(sql)), 'authentication decision reached');
  assert.equal(dataReads(f.calls).length, 0);
});

test('intentional GET and notification behavior matches the selected era', async t => {
  const f = setup(t);
  for (const version of [CURRENT, ...LEGACY]) {
    const get = await f.send(null, { method: 'GET', version });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('Allow'), 'POST');
    const m = f.envelope('notifications/initialized', {}, version); delete m.id;
    const reply = await f.send(m, { version });
    assert.equal(reply.status, version === CURRENT ? 400 : 202);
    assert.equal(reply.body, version === CURRENT ? reply.body : null);
  }
  const invalidOriginGet = await f.send(null, { method: 'GET', headers: { Origin: 'null' } });
  assert.equal(invalidOriginGet.status, 403);
  assert.equal(dataReads(f.calls).length, 0);
});

test('money guide sections fit the full reply budget in each protocol version', async t => {
  const f = setup(t);
  const sections = {
    basics: /ANSWER CONTRACT:/,
    evidence: /payment_evidence/,
    examples: /^Balances:/m,
    reference: /Full ordered column catalogue:/,
  };
  for (const version of [CURRENT, ...LEGACY]) {
    for (const [section, marker] of Object.entries(sections)) {
      const args = section === 'basics' ? {} : { section };
      const { body, bytes } = await f.call('brain_money_guide', args, { version, id: `${version}-${section}` });
      assert.equal(body.result.isError, undefined);
      assert.ok(bytes < 48000, `${version} ${section} has ${bytes} wire bytes`);
      const text = body.result.content[0].text;
      assert.equal(body.result.structuredContent.guide, text);
      assert.match(text, marker);
    }
    const invalid = await f.call('brain_money_guide', { section: 'all' }, { version, id: `${version}-invalid` });
    assert.equal(invalid.body.result.isError, true);
  }
});

test('six output schemas cover complete and partial facts without changing text', async t => {
  const f = setup(t);
  const list = (await f.send(f.envelope('tools/list'))).body.result.tools;
  for (const tool of list.filter(tool => TOOLS.includes(tool.name))) {
    assert.ok(tool.outputSchema, tool.name);
    assert.equal(tool.annotations.readOnlyHint, tool.name !== 'send_help_note');
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, tool.name !== 'send_help_note');
  }
  const check = (name, result) => {
    assert.notEqual(result.isError, true, name);
    assert.ok(result.structuredContent, name);
    const schema = list.find(tool => tool.name === name).outputSchema;
    validate(schema, result.structuredContent);
    if (name === 'ask') assert.equal(result.structuredContent.answer, result.content[0].text);
    else if (name === 'brain_money_guide') assert.equal(result.structuredContent.guide, result.content[0].text);
    else assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    assert.throws(() => validate(schema, {}), `${name} must require real facts`);
    return result.structuredContent;
  };
  for (const name of ['brain_money_guide','brain_money_overview','brain_money_query','fetch']) {
    const args = name === 'fetch' ? { id: 'fixture:record' } : name === 'brain_money_query' ? { sql: 'SELECT 42 AS amount_minor' } : {};
    const result = check(name, (await f.call(name, args, { id: name })).body.result);
    if (name === 'brain_money_query') assert.equal(result.rows[0].amount_minor, 42);
  }
  const before = f.env.DB;
  f.env.DB = { ...before, prepare(sql) {
    if (/\bfin_/.test(sql)) throw new Error('fixture data unavailable');
    return before.prepare(sql);
  } };
  for (const name of ['brain_money_overview','brain_money_query']) {
    const args = name.endsWith('query') ? { sql: "SELECT SUM(income_minor) AS amount_minor FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-12'",
      period_from: '2026-10-01', period_to: '2026-10-12' } : {};
    const partial = check(name, (await f.call(name, args, { id: `${name}-partial` })).body.result);
    assert.equal(partial.status, 'partial');
    assert.ok(partial.confidence.percent < 90);
    assert.ok(partial.confidence.missing.length);
  }
  f.env.DB = before;
  const url = new URL(`${ORIGIN}/mcp`);
  for (const partial of [false, true]) for (const name of ['ask','search']) {
    const args = name === 'ask' ? { question: 'What does the record say?' } : { query: 'Synthetic record' };
    const result = await handleMcp(f.env, f.request(f.envelope('tools/call', { name, arguments: args })), url, {
      grant: { profile: 'librarian' },
      think: async () => ({ answer: 'The recorded amount is 42 [1].', gaps: partial ? [{ type: 'missing', detail: 'Later records are missing.' }] : [] }),
      search: async () => ({ results: [{ doc_uid: 'fixture:record', source: 'fixture', source_id: 'record', title: 'Synthetic record' }],
        gaps: partial ? [{ type: 'missing', detail: 'Later records are missing.' }] : [] }),
    });
    check(name, (await result.json()).result);
  }
  f.doc('x'.repeat(65_000));
  check('fetch', (await f.call('fetch', { id: 'fixture:record' }, { id: 'partial-fetch' })).body.result);
});

test('long-document continuation binds revisions and never promotes an excerpt to a whole read', async t => {
  const f = setup(t);
  const body = 'x'.repeat(59_999) + String.fromCodePoint(0x1f600) + 'y'.repeat(5_000);
  f.doc(body);
  const page = JSON.parse((await f.call('fetch', { id: 'fixture:record' })).body.result.content[0].text);
  assert.equal(page.page.complete, false);
  assert.equal(page.read_coverage.stored_text_complete, false);
  assert.ok(page.revision);
  const next = JSON.parse((await f.call('fetch', { id: page.id, offset: page.page.next_offset, revision: page.revision }, { id: 2 })).body.result.content[0].text);
  assert.equal(next.page.complete, true);
  assert.equal(next.read_coverage.stored_text_complete, false, 'a final continuation page is still an excerpt');
  assert.equal(next.read_coverage.source_complete, false);
  assert.equal(next.revision, page.revision);
  assert.equal(page.page.returned_chars + next.page.returned_chars, body.length);
  f.doc('A changed synthetic revision.');
  const changed = await f.call('fetch', { id: page.id, offset: page.page.next_offset, revision: page.revision }, { id: 3 });
  assert.equal(changed.body.result.isError, true);
  assert.match(changed.body.result.content[0].text, /revision changed/i);
  assert.ok(dataReads(f.calls).length > 0, 'the revision boundary was reached');
  const fresh = await f.call('fetch', { id: page.id }, { id: 4 });
  assert.match(fresh.body.result.content[0].text, /changed synthetic revision/);
});

test('duplicate logical calls share one durable receipt, including concurrent and changed RPC ids', async t => {
  const f = setup(t);
  const options = { headers: { 'Idempotency-Key': 'fixture-operation' } };
  const [a, b] = await Promise.all([
    f.call('fetch', { id: 'fixture:record' }, { ...options, id: 21 }),
    f.call('fetch', { id: 'fixture:record' }, { ...options, id: 22 }),
  ]);
  assert.ok([a.status, b.status].includes(200));
  assert.ok([200, 409].includes(a.status) && [200, 409].includes(b.status));
  const reads = dataReads(f.calls).length;
  const retry = await f.call('fetch', { id: 'fixture:record' }, { ...options, id: 23 });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.id, 23);
  assert.equal(dataReads(f.calls).length, reads, 'exact retry does not do the work twice');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM mcp_call_receipts').n, 1);
  const changed = await f.call('fetch', { id: 'fixture:other' }, { ...options, id: 24 });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.data.code, 'MCP_RETRY_CONFLICT');
  assert.equal(dataReads(f.calls).length, reads, 'conflict reached receipt check before data');
  f.raw('UPDATE oauth_tokens SET revoked_at=?', Date.now());
  assert.equal((await f.call('fetch', { id: 'fixture:record' }, options)).status, 401, 'replay cannot bypass revocation');
});

test('a repeated paid search does not repeat its model work or logical receipt', async t => {
  const f = setup(t);
  const options = { headers: { 'Idempotency-Key': 'fixture-search' } };
  const first = await f.call('search', { query: 'Synthetic' }, options);
  assert.equal(first.status, 200);
  assert.ok(first.body.result.structuredContent.results.length, 'search returned an actual citation');
  const cited = first.body.result.structuredContent.results[0];
  assert.equal(cited.url, 'https://records.invalid/fixture');
  assert.match(cited.snippet, /Synthetic/);
  assert.ok(cited.snippet.length <= 500, 'ranked snippets are bounded');
  assert.equal(cited.read_coverage.stored_text_complete, false);
  const finalized = first.body.result.structuredContent;
  assert.equal(finalized.answer_contract.version, 1, 'search carries a finalized reading rather than a raw draft');
  assert.match(finalized.answer, /Likely relevant:.*date unverified/s);
  assert.match(finalized.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.ok(finalized.confidence.percent < 90, 'unverified dates cannot become High at the search boundary');
  const reading = await f.call('fetch', { id: cited.id }, { id: 'search-citation-fetch' });
  assert.equal(reading.body.result.structuredContent.id, cited.id);
  assert.equal(reading.body.result.structuredContent.url, cited.url);
  assert.ok(f.paid > 0, 'green control reached the paid provider binding fake');
  const paid = f.paid;
  const again = await f.call('search', { query: 'Synthetic' }, { ...options, id: 2 });
  assert.equal(again.status, 200);
  assert.equal(f.paid, paid);
  assert.deepEqual(again.body.result, first.body.result);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM mcp_call_receipts').n, 2, 'one search receipt and one citation fetch');
});

test('headerless exact retries do not charge twice and new RPC ids can request fresh work', async t => {
  const f = setup(t);
  const first = await f.call('search', { query: 'Synthetic' });
  assert.equal(first.status, 200);
  const paid = f.paid; assert.ok(paid > 0);
  const retry = await f.call('search', { query: 'Synthetic' });
  assert.equal(retry.status, 200);
  assert.equal(f.paid, paid);
  assert.deepEqual(first.body.result, retry.body.result);
  await f.call('search', { query: 'Synthetic' }, { id: 2 });
  assert.ok(f.paid > paid, 'fresh-id green control actually performs new work');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM mcp_call_receipts').n, 2);
});

test('encoded tool header, exact allowed Origin, and rejected notification bodies have controls', async t => {
  const f = setup(t);
  const encoded = '=?base64?' + Buffer.from('fetch').toString('base64') + '?=';
  const good = await f.call('fetch', { id: 'fixture:record' }, { headers: { 'Mcp-Name': encoded, Origin: ORIGIN } });
  assert.equal(good.status, 200);
  const noRevision = await f.call('fetch', { id: 'fixture:record', offset: 2 }, { id: 2 });
  assert.equal(noRevision.body.result.isError, true);
  assert.match(noRevision.body.result.content[0].text, /revision/);
  const modernInit = await f.send(f.envelope('initialize'));
  assert.equal(modernInit.status, 404);
  assert.equal(modernInit.body.error.code, -32601);
  const unknown = await f.send(f.envelope('unknown/method'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, -32601);
});

test('receipt storage failure keeps authorized answers available without starting paid work', async t => {
  const f = setup(t);
  assert.equal((await f.call('search', { query: 'Synthetic' })).status, 200);
  assert.ok(f.paid > 0, 'paid green control reached the model binding');
  const paid = f.paid, db = f.env.DB;
  f.env.DB = { ...db, prepare(sql) {
    if (/mcp_call_receipts/.test(sql)) throw new Error('fixture receipt storage unavailable');
    return db.prepare(sql);
  } };
  for (const name of ['ask','search','fetch','brain_money_query']) {
    const args = name === 'ask' ? { question: 'What is recorded in Synthetic?' } : name === 'search'
      ? { query: 'Synthetic' } : name === 'fetch' ? { id: 'fixture:record' } : { sql: 'SELECT 42 AS amount_minor' };
    const reply = await f.call(name, args, { id: `unavailable-${name}` });
    assert.equal(reply.status, 200, name);
    assert.notEqual(reply.body.result.isError, true, name);
    assert.ok(reply.body.result.structuredContent);
    assert.equal(reply.body.result._meta.receipt_status, 'unavailable');
  }
  assert.equal(f.paid, paid, 'receipt outage never starts another model charge');
  assert.ok(dataReads(f.calls).length > 0, 'fallback reads real permitted records');
});

test('a response survives failed receipt completion; pending replay uses an unpaid evidence answer', async t => {
  const f = setup(t);
  const db = f.env.DB;
  let completionAttempts = 0;
  f.env.DB = { ...db, prepare(sql) {
    if (/UPDATE mcp_call_receipts/.test(sql)) { completionAttempts++; throw new Error('fixture completion unavailable'); }
    return db.prepare(sql);
  } };
  const options = { headers: { 'Idempotency-Key': 'fixture-interrupted-save' } };
  const first = await f.call('search', { query: 'Synthetic' }, options);
  assert.equal(first.status, 200);
  assert.equal(completionAttempts, 1, 'result reached durable completion decision');
  const paid = f.paid;
  assert.ok(paid > 0);
  const retry = await f.call('search', { query: 'Synthetic' }, { ...options, id: 2 });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.result._meta.receipt_status, 'pending');
  assert.equal(f.paid, paid);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM mcp_call_receipts').n, 1);
});

test('completed receipt retention is bounded while uncertain pending work never restarts a charge', async t => {
  const f = setup(t);
  await f.call('search', { query: 'Synthetic' });
  const paid = f.paid; assert.ok(paid > 0);
  f.raw("UPDATE mcp_call_receipts SET expires_at=? WHERE state='complete'", Date.now() - 1);
  await f.call('brain_money_guide', {}, { id: 'cleanup-control' });
  assert.equal(f.first("SELECT COUNT(*) AS n FROM mcp_call_receipts WHERE expires_at<=?", Date.now()).n, 0,
    'an unrelated call cleans expired completed private responses');
  await f.call('search', { query: 'Synthetic' });
  assert.ok(f.paid > paid, 'expired completed operation can be explicitly requested afresh');
  const currentPaid = f.paid;
  f.raw("UPDATE mcp_call_receipts SET state='pending',result_json=NULL,expires_at=?", Date.now() - 1);
  const answer = await f.call('search', { query: 'Synthetic' });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.result._meta.receipt_status, 'pending');
  assert.equal(f.paid, currentPaid);
});

test('every reader replays exactly one logical receipt and keeps the same facts', async t => {
  const f = setup(t);
  for (const name of TOOLS) {
    const args = name === 'ask' ? { question: 'Synthetic' } : name === 'search' ? { query: 'Synthetic' }
      : name === 'fetch' ? { id: 'fixture:record' } : name === 'brain_money_query' ? { sql: 'SELECT 42 AS amount_minor' } : {};
    const options = { id: name, headers: { 'Idempotency-Key': `fixture-${name}` } };
    const first = await f.call(name, args, options);
    assert.equal(first.status, 200, name);
    assert.notEqual(first.body.result.isError, true, name);
    const paid = f.paid;
    const retry = await f.call(name, args, { ...options, id: `${name}-retry` });
    assert.equal(retry.status, 200, name);
    assert.equal(f.paid, paid, name);
    assert.deepEqual(retry.body.result, first.body.result, name);
    if (name === 'ask') {
      assert.match(first.body.result.content[0].text, /42/);
      assert.doesNotMatch(first.body.result.content[0].text, /Confidence:\s*(?:High|Medium|Low)/);
    }
  }
  assert.equal(f.first('SELECT COUNT(*) AS n FROM mcp_call_receipts').n, 6);
});

test('structured money output obeys the existing full-envelope byte budget and lowers shortened evidence', async t => {
  const f = setup(t);
  f.add('fixture-large-text', 'z'.repeat(600_000), 'Synthetic counterparty');
  const reply = await f.call('brain_money_query', {
    sql: "SELECT description FROM fin_transactions WHERE account_slug='fixture-account' AND posted_on BETWEEN '2026-10-01' AND '2026-10-12'",
    period_from: '2026-10-01', period_to: '2026-10-12',
  });
  assert.equal(reply.status, 200);
  assert.notEqual(reply.body.result.isError, true);
  const result = reply.body.result.structuredContent;
  assert.equal(result.byte_limited, true, 'actual oversized projected row reached the budget decision');
  assert.ok(Buffer.byteLength(JSON.stringify(reply.body)) <= MONEY_REPLY_MAX_BYTES);
  assert.ok(result.confidence.percent < 90);
  assert.ok(result.confidence.missing.length);
  assert.deepEqual(result, JSON.parse(reply.body.result.content[0].text));
});

test('legacy offset-only readers retain their established excerpt behavior', async t => {
  const f = setup(t);
  f.doc('x'.repeat(65_000));
  const current = await f.call('fetch', { id: 'fixture:record' });
  assert.equal(current.body.result.structuredContent.page.complete, false, 'first page green control');
  delete f.env.MCP_DUAL_ERA_PILOT;
  const legacy = await f.call('fetch', { id: 'fixture:record', offset: 60_000 }, { version: LEGACY[0], id: 2 });
  assert.equal(legacy.status, 200);
  assert.notEqual(legacy.body.result.isError, true);
  assert.equal(legacy.body.result.structuredContent.page.returned_chars, 5_000);
  assert.equal(legacy.body.result.structuredContent.read_coverage.stored_text_complete, false);
  assert.equal(legacy.body.result.structuredContent.read_coverage.source_complete, false);
});
