import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readEffectiveAccounts } from '../src/lib/ledger-reader.js';
import { replay } from '../../eval/fast-loop/money-replay.mjs';
import { cases, snapshotFor } from './fixtures/fastloop-batch2-cases.mjs';
import { contract } from './fixtures/fastloop-batch2-key.mjs';
import { fixture, NOW, STAMP } from './fixtures/money-history-safety.mjs';
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from '../src/lib/bank-feed-profiles.js';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { TEST_COMMANDS } from '../../scripts/run-test-chain.mjs';
import { SQL_CONTRACTS } from '../../eval/fast-loop/ledger-sql-contracts.mjs';

test('batch inventory reaches the exact replay contract and real amount control', async () => {
  let inventory;
  await readEffectiveAccounts({ DB: { prepare(sql) { inventory = sql; return { bind() { return { all: async () => ({ results: [] }) }; } }; } } });
  const digest = createHash('sha256').update(inventory).digest('hex');
  console.log('inventory sha256', digest);
  const c = cases.find(c => c.id === 'D6/months');
  const run = replay({ cases: [c], snapshotFor });
  const o = run.observations[0];
  assert.ok(o.trace.sql.length, 'the real inventory decision was attempted');
  console.log('replay status', o.execution_status, 'denials', JSON.stringify(o.trace.denied_effects));
  assert.equal(SQL_CONTRACTS.get(digest), 'inventory', 'reviewed inventory SQL needs an exact adapter entry');
  assert.equal(TEST_COMMANDS.filter(command=>command==='node --test worker/test/batch01-integration.test.mjs').length,1,'the regression suite runs exactly once in the real gate graph');
  assert.equal(o.execution_status, 'complete');
  contract(o);
  assert.ok(o.trace.rows_read.length, 'nonempty economic control reaches actual SQLite');
  assert.equal(o.body.ledger.total_minor, 6000);
});


test('batch replay still rejects an unreviewed inventory with a reached green peer', () => {
  const c = cases.find(c => c.id === 'D6/months');
  const green = replay({ cases: [c], snapshotFor }).observations[0];
  contract(green);
  const source = readFileSync(new URL('../src/lib/ledger-reader.js', import.meta.url), 'utf8');
  const site = 'a.status,a.currency,a.feed_mode';
  assert.equal(source.split(site).length - 1, 1);
  const broken = replay({ cases: [c], snapshotFor, sourceOverrides: {
    'ledger-reader.js': source.replace(site, 'a.status,a.currency,(a.feed_mode)')
  } }).observations[0];
  assert.ok(broken.trace.sql.length, 'the mutated inventory decision was attempted');
  assert.equal(broken.execution_status, 'harness_error');
  assert.deepEqual(broken.trace.denied_effects, ['SNAPSHOT_MISS']);
});


// The gross-history repair must qualify saved proofs, including the owner's
// common payment, ranking and recurring questions, without deleting them.
for (const [kind, question, direction = 'outflow'] of [
  ['payment', 'Did a payment of $97.50 arrive around October 15, 2026?', 'inflow'],
  ['largest', 'What were my largest expenses in October 2026?'],
  ['largest', 'What were my largest deposits in October 2026?', 'inflow'],
  ['recurring', 'Show my recurring charges'],
]) test(`batch retains saved ${kind} ${direction} observations when gross history is unverified`, async t => {
  const f = fixture(t);
  f.account(); f.coverage('operating','2026-07-01','2026-10-31');
  for (const day of kind === 'recurring' ? ['2026-08-15','2026-09-15','2026-10-15'] : ['2026-10-15'])
    f.row('saved-'+day,'operating',9750,{day,direction,payee:'Supply vendor'});
  const ref=f.connection('operating','simplefin');
  f.run("UPDATE simplefin_account_assignments SET connection_id='fixture-connection',source_account_id=provider_account_id");
  const revision=SIMPLEFIN_POSTED_HISTORY_REVISION+'fixture-current';
  f.run(`INSERT INTO simplefin_sync_windows
    (item_ref,window_start,window_end,state,errlist_json,fetched_at,promoted_at,revision,staging_revision)
    VALUES ('operating','2026-07-01','2026-10-31','promoted','[]',?,?,?,?)`,STAMP,STAMP,revision,revision);
  f.run(`INSERT INTO simplefin_account_windows
    (tenant_id,item_ref,account_ref,window_start,window_end,revision,complete,recorded_at)
    VALUES ('primary','operating',?,'2026-07-01','2026-10-31',?,1,?)`,ref,revision,STAMP);
  f.run("UPDATE fin_account_coverage SET source_feed='bank-feed:operating'");
  let fallbacks=0;
  const ask=async (selectedQuestion=question)=>(await withLedgerAnswer({env:f.env,question:selectedQuestion,now:kind==='recurring'?NOW-86400000:NOW,
    grantScope:{all:true},scopePrincipalKind:'owner'},async()=>{
      fallbacks++; return Response.json({answer:null});
    })).json();
  const limited=await ask();
  assert.ok(f.calls.some(c=>c.sql.includes('FROM fin_accounts a')),'real coverage decision reached');
  const options={accountRef:ref,from:'2026-07-01',to:'2026-10-31',now:STAMP};
  const plan=await maintainSimpleFinCoverage(f.env,options);
  assert.equal(plan.blocked,false);
  assert.ok(plan.transaction_count>0,'nonempty independent comparison control');
  await maintainSimpleFinCoverage(f.env,{...options,dryRun:false,approve:plan.plan_hash,confirmSourceComparison:true});
  const green=await ask();
  assert.equal(green.ledger?.kind,kind,'exact independent comparison is the green peer');
  assert.equal(green.evidence_gate.complete,true);
  assert.equal(limited.ledger?.kind,kind,'unverified gross history cannot erase a saved positive observation');
  assert.equal(limited.ledger.complete,false);
  assert.equal(limited.evidence_gate.complete,false);
  assert.equal(limited.ledger.amount_basis,'observed_records');
  if(kind==='payment')assert.equal(limited.ledger.amount_minor,9750);
  if(kind==='largest'){assert.equal(limited.ledger.lead_rows[0].amount_minor,9750);assert.match(limited.answer,direction==='inflow'?/^\$97\.50 largest observed deposit/:/^\$97\.50 largest observed expense/);}
  if(kind==='recurring'){assert.equal(limited.ledger.monthly_total_minor,9750);assert.match(limited.answer,/^\$97\.50 estimated monthly recurring amount/);}
  const final=finalizeOwnerLedgerAnswer(limited);
  assert.ok(final.confidence.percent<90);
  assert.match(final.answer,/missing amounts are unknown/);
  assert.match(final.answer,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.equal(fallbacks,0,'no document or model substitute');
  if(kind==='payment') {
    f.run('UPDATE simplefin_coverage_reviews SET revoked_at=?',STAMP);
    const before=f.calls.length;
    const absent=await ask('Did a payment of $97.51 arrive around October 15, 2026?');
    assert.ok(f.calls.slice(before).some(c=>c.sql.includes('JOIN fin_transactions')),'absence decision actually reads the nonempty saved postings');
    assert.notEqual(absent.ledger?.found,false,'incomplete history cannot certify a missing payment');
    assert.equal(absent.gaps[0].reason,'coverage_review_required');
  }
});
