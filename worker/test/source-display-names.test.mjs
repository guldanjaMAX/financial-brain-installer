import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture } from './product-contract-fixture.mjs';
import { freshnessReport, sourceInventory } from '../src/lib/store-d1.js';
import { ownerSystemStatus } from '../src/lib/system-status.js';
import { inventoryOwnerSourceStatus } from '../src/lib/owner-source-status.js';

const now = Date.parse('2031-04-08T15:30:00Z');
const current = new Date(now - 60_000).toISOString();
const old = new Date(now - 46 * 86400_000).toISOString();

async function sources(t, rows) {
  const f = await createProductFixture();
  t.after(() => f.close());
  for (const [name,kind,date,seconds] of rows) f.raw(
    "INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES (?,?,'ready','2031-01-01',?,?,?)",
    name,kind,date,date,seconds);
  const fresh = await freshnessReport(f.env, { now });
  const inventory = (await sourceInventory(f.env, { now })).rows;
  const none = async () => null;
  const page = await ownerSystemStatus(f.env, { freshness: async () => fresh, health:none, diagnose:none, vectorReadiness:none }, { now });
  assert.equal(page.sources.length, rows.length);
  assert.equal(inventory.length, rows.length);
  return { page:page.sources, inventory, fresh:fresh.sources };
}

test('a quiet old WhatsApp export cannot be described as the current Messages connection', async t => {
  const { page, inventory, fresh } = await sources(t, [['imessage','imessage',current,3600],['whatsapp','whatsapp',old,null]]);
  assert.equal(fresh.find(row => row.kind === 'imessage').state, 'ok');
  const archived = fresh.find(row => row.kind === 'whatsapp');
  assert.equal(archived.days_since_ingest,46);
  assert.equal(archived.state,'manual');
  assert.match(archived.owner_status.sentence, /^WhatsApp does not load by itself\. Nothing that came in after Fri, Feb 21, 2031, 3:30 PM UTC is here\./);
  assert.equal(page.find(row => row.kind === 'whatsapp').label,'WhatsApp');
  assert.equal(page.find(row => row.kind === 'imessage').label,'Messages');
  assert.match(inventoryOwnerSourceStatus(inventory.find(row => row.kind === 'whatsapp'),{now}).sentence,/^WhatsApp /);
});

test('each of nine folders can be recognized even when its name needs plain spaces', async t => {
  const names = ['tax_forms','job-reports','receipts','garage','school','plans','garden','spare-room','travel'];
  const { page, inventory, fresh } = await sources(t,names.map(name=>[name,'upload',old,null]));
  assert.equal(new Set(page.map(row => row.label)).size,names.length);
  for (const name of names) {
    const plain = name.replace(/[-_]/g,' ');
    const phrase = 'Saved files (' + plain + ')';
    assert.ok(page.some(row => row.label.includes(plain)));
    assert.ok(fresh.find(row => row.name === name).owner_status.sentence.startsWith(phrase));
    const row = inventory.find(item => item.name === name);
    assert.ok(inventoryOwnerSourceStatus(row,{now,siblings:inventory}).sentence.startsWith(phrase));
  }
});

test('a label collision after spacing or an unsuitable name never yields identical status lines', async t => {
  const { page } = await sources(t,['job_reports','job-reports','forms-12345678'].map(name=>[name,'upload',old,null]));
  assert.equal(new Set(page.map(row => row.label)).size,3);
  assert.equal(new Set(page.map(row => row.owner_status.sentence)).size,3);
  assert.doesNotMatch(JSON.stringify(page.map(row => [row.label,row.owner_status.sentence])),/12345678|job_reports|job-reports/);
});

test('a stopped daily check says when it stopped without repeating the older ingest date', async () => {
  const { readSource } = await import('../src/lib/owner-status-sources.js');
  const { ownerClock } = await import('../src/lib/owner-status-words.js');
  const row = { kind: 'gmail', name: 'inbox', expected_every_days: 1, last_check_at: '2031-04-01T15:30:00Z', load_state: { id: 'stopped', at: '2031-04-01T15:30:00Z', checked_at: '2031-04-01T15:30:00Z', scheduled: true } };
  const entry = readSource(row, { last_ingest_at: old }, [row], { now, clock: ownerClock(now, 'UTC') });
  assert.deepEqual(entry.stopped, ['stopped loading', 'stopped loading'], 'one source and several sources');
  assert.match(entry.line, /^Gmail stopped loading\. Nothing that came in after .*April 1.* is here\./);
  assert.equal((entry.line.match(/February 21/g) ?? []).length, 1, 'the older date once, as what it is');
  assert.match(entry.line, /The last full check, from beginning to end, was .*February 21/);
});

test('the status answer also distinguishes folders with the same plain spelling', async t => {
  const { readOwnerStatusReport } = await import('../src/lib/owner-status-report.js');
  const f = await createProductFixture();
  t.after(() => f.close());
  for (const name of ['job_reports', 'job-reports', 'forms-12345678']) f.raw(
    "INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at) VALUES (?,'upload','ready','2031-01-01',?,?)",
    name, old, old);
  const status = await readOwnerStatusReport(f.env, { now, timeZone: 'UTC', asked: { areas: ['files'] } });
  const titles = status.citations.map(row => row.title);
  assert.equal(titles.length, 3);
  assert.equal(new Set(titles).size, 3);
  assert.equal(titles.filter(title => title.includes('job reports')).length, 2);
  assert.ok(titles.every(label => status.text.includes(label)));
  assert.doesNotMatch(status.text, /12345678/);
});
