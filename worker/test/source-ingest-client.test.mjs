import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture } from './product-contract-fixture.mjs';

const ROUTE = '/api/agent/brain/ingest/batch';
const NOW = Date.parse('2026-01-01T00:00:00Z');
const BINDING = {
  source_type: 'synthetic_reports', source_id_prefix: 'company-a/report/',
  client_label: 'Synthetic Company A', entity_slug: 'company-a',
};
const ORIGIN = 'https://brain.invalid';
const document = (extra = {}) => ({
  source_type: BINDING.source_type,
  source_id: BINDING.source_id_prefix + 'profit-loss/2025-11',
  content: 'Synthetic November report, unreconciled.',
  metadata: { client_name: BINDING.client_label, entity_slug: BINDING.entity_slug },
  text_source: 'native', text_reliable: false, date_reliable: false, ...extra,
});
const mutations = f => f.seen.sql.filter(sql => /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
const lookedUp = f => f.seen.sql.some(sql => /FROM grant_credentials/.test(sql));

async function fixture(t, { issue = true } = {}) {
  const f = await createProductFixture();
  t.after(f.close);
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES (?, 'custom_api', '2026-01-01T00:00:00Z')", BINDING.source_type);
  if (!issue) return { f };
  // Create no real credential: seed a precomputed hash of the synthetic fixture string.
  const token = 'synthetic-source-ingest-fixture'.padEnd(43, '-');
  const { hashToken } = await import('../src/lib/grants.js');
  f.raw("INSERT INTO grants(grant_id,display_name,capabilities,expires_at,created_at,created_by) VALUES ('synthetic', 'Synthetic Sender', '[\"source_ingest\"]', ?, ?, 'owner')", NOW + 10_000, NOW);
  f.raw("UPDATE grants SET source_ingest=? WHERE grant_id='synthetic'", JSON.stringify(BINDING));
  f.raw("INSERT INTO grant_credentials(token_hash,grant_id,created_at) VALUES (?, 'synthetic', ?)", await hashToken(token), NOW);
  return { f, token };
}

function deliver(f, token, docs) {
  return f.post(ROUTE, { docs }, { 'X-Admin-Key': token });
}

test.before(() => { Date.now = () => NOW; });
const realNow = Date.now;
test.after(() => { Date.now = realNow; });

test('client report transport reaches existing Worker and keeps old retries from replacing a corrected report', async t => {
  const { f, token } = await fixture(t);
  assert.equal((await (await deliver(f, token, [document({ source_id: BINDING.source_id_prefix + 'control' })])).json()).created, 1);
  const { sendSourceReports } = await import('../../operations/source-ingest.mjs');
  let deliveries = 0;
  const send = docs => sendSourceReports({ docs }, {
    brainOrigin: ORIGIN, binding: BINDING, credentialTarget: 'synthetic-reference',
  }, {
    getCredential: async () => token,
    transport: async (url, init) => {
      deliveries++;
      assert.equal(url, ORIGIN + ROUTE);
      assert.equal(init.redirect, 'error');
      assert.deepEqual(Object.keys(init.headers).sort(), ['Content-Type', 'X-Admin-Key']);
      return f.post(new URL(url).pathname, JSON.parse(init.body), init.headers);
    },
  });
  const first = await send([document()]);
  assert.equal(first.created, 1);
  const correction = await send([document({ content: 'Synthetic corrected November report.' })]);
  assert.equal(correction.created, 1);
  const replay = await send([document()]);
  assert.equal(replay.unchanged, 1);
  assert.equal(replay.results[0].doc_uid, first.results[0].doc_uid);
  assert.notEqual(replay.results[0].doc_uid, correction.results[0].doc_uid);
  assert.equal(deliveries, 3);
  assert.equal(f.first('SELECT count(*) AS n FROM chunks WHERE text LIKE ?', '%Synthetic corrected November report.%').n, 1);
});

test('sender retries a lost receipt and properly reports reached scope, expiry and revocation denials', async t => {
  const { f, token } = await fixture(t);
  const other = await fixture(t, { issue: false });
  const { sendSourceReports } = await import('../../operations/source-ingest.mjs');
  const config = { brainOrigin: ORIGIN, binding: BINDING, credentialTarget: 'synthetic-reference' };
  let target = f;
  let dropReceipt = true;
  let presentedToken = token;
  const send = (docs, overrides = {}) => sendSourceReports({ docs }, { ...config, ...overrides }, {
    getCredential: async () => presentedToken,
    transport: async (url, init) => {
      const response = await target.post(new URL(url).pathname, JSON.parse(init.body), init.headers);
      if (dropReceipt) throw new Error('Synthetic lost response carrying private text');
      return response;
    },
  });
  await assert.rejects(send([document()]), { message: 'SOURCE_INGEST_DELIVERY_UNCONFIRMED' });
  assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 1);
  dropReceipt = false;
  assert.equal((await send([document()])).unchanged, 1);

  const assertsDenied = async (docs, override) => {
    target.seen.sql.length = 0;
    await assert.rejects(send(docs, override), { message: 'SOURCE_INGEST_DENIED' });
    assert.ok(lookedUp(target), 'reached the Worker credential lookup');
    assert.equal(mutations(target).length, 0);
  };
  target = other.f;
  await assertsDenied([document()], { brainOrigin: 'https://other-brain.invalid' });
  assert.equal(other.f.first('SELECT count(*) AS n FROM documents').n, 0);
  target = f;
  const otherSource = { ...BINDING, source_type: 'different_source' };
  await assertsDenied([document({ source_type: otherSource.source_type })], { binding: otherSource });
  const otherCompany = { ...BINDING, client_label: 'Synthetic Company B' };
  await assertsDenied([document({ metadata: { ...document().metadata, client_name: otherCompany.client_label } })], { binding: otherCompany });
  f.raw("UPDATE grants SET expires_at=? WHERE grant_id='synthetic'", NOW);
  await assertsDenied([document()]);
  f.raw("UPDATE grants SET expires_at=?,revoked_at=? WHERE grant_id='synthetic'", NOW + 1000, NOW);
  await assertsDenied([document()]);
  assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 1);

  const replacement = 'synthetic-replacement-fixture'.padEnd(43, '-');
  const { hashToken } = await import('../src/lib/grants.js');
  f.raw(`INSERT INTO grants(grant_id,display_name,capabilities,expires_at,created_at,created_by,source_ingest)
    SELECT 'replacement',display_name,capabilities,expires_at,created_at,created_by,source_ingest
    FROM grants WHERE grant_id='synthetic'`);
  f.raw("INSERT INTO grant_credentials(token_hash,grant_id,created_at) VALUES (?, 'replacement', ?)", await hashToken(replacement), NOW);
  presentedToken = replacement;
  assert.equal((await send([document()])).unchanged, 1);
  assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 1);
  presentedToken = token;
  await assertsDenied([document()]);
});

test('sender validates whole input before requesting credentials and requires an exact safe receipt', async () => {
  const { sendSourceReports } = await import('../../operations/source-ingest.mjs');
  const config = { brainOrigin: ORIGIN, binding: BINDING, credentialTarget: 'synthetic-reference' };
  let reads = 0;
  let requests = 0;
  let invalidReceipt = false;
  const send = (docs, settings = config) => sendSourceReports({ docs }, settings, {
    getCredential: async () => { reads++; return 'synthetic-source-ingest-fixture'.padEnd(43, '-'); },
    transport: async (_url, init) => {
      requests++;
      const [doc] = JSON.parse(init.body).docs;
      return Response.json({
        created: 1, updated: 0, unchanged: 0, failed: 0, refused: 0, total: 1,
        results: [{ source_type: doc.source_type, source_id: doc.source_id, status: 'created',
          doc_uid: invalidReceipt ? 'wrong-document' : `${doc.source_type}:${doc.source_id}`, detail: 'Private fixture response' }],
      });
    },
  });
  for (const brainOrigin of ['http://brain.invalid', 'https://brain.invalid/path', 'https://brain.invalid/']) {
    await assert.rejects(send([document()], { ...config, brainOrigin }), { message: 'SOURCE_INGEST_CONFIG_INVALID' });
  }
  for (const doc of [
    document({ source_id: 'company-a/transaction/bill' }),
    document({ source_id: 'company-a/report/../transaction' }),
    document({ metadata: { ...document().metadata, client_name: 'Synthetic Company B' } }),
    document({ text_reliable: true }),
  ]) {
    await assert.rejects(send([document(), doc]), { message: 'SOURCE_INGEST_REPORT_INVALID' });
  }
  await assert.rejects(send([document(), document()]), { message: 'SOURCE_INGEST_REPORT_INVALID' });
  await assert.rejects(send([document({ content: 'Î±'.repeat(525_000) })]), { message: 'SOURCE_INGEST_LIMIT' });
  assert.equal(reads, 0);
  assert.equal(requests, 0);
  const accepted = await send([document()]);
  assert.deepEqual(Object.keys(accepted.results[0]), ['doc_uid', 'status']);
  invalidReceipt = true;
  await assert.rejects(send([document()]), { message: 'SOURCE_INGEST_RECEIPT_UNCONFIRMED' });
  assert.equal(reads, 2);
  assert.equal(requests, 2);
});
