import test from 'node:test';
import assert from 'node:assert/strict';
import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { reportAnticipatedCliFailure, renderCliCommands } from '../brain.mjs';
import { STORAGE_FULL } from '../worker/src/lib/storage.js';

for (const stage of ['migration','history']) test('storage full after pause preserves update recovery during '+stage, async t => {
  const f = updateFixture(t,{installedVersion:PREVIOUS_VERSION,acceptanceOptions:{healthyRetrieval:true}});
  const opts = f.options.upgradeOptions, query = opts.d1Query, deploy = opts.cmdDeploy;
  let uploads = 0, hits = 0, logged = 0;
  const full = () => { hits++; throw new Error('D1_ERROR: Exceeded maximum DB size'); };
  opts.cmdDeploy = async (...args) => { const r = await deploy(...args); uploads++; return r; };
  opts.d1Query = async (a,d,sql,params) => {
    if (/INSERT INTO upgrade_runs/i.test(sql) && params.includes('failed')) logged++;
    if (stage === 'history' && uploads && /^\s*(INSERT|UPDATE)/i.test(sql) && !hits) full();
    const r = await query(a,d,sql,params);
    return {...r,meta:{...r.meta,size_after:9_990_000_000}};
  };
  if (stage === 'migration') opts.cmdMigrate = full;
  let failure;
  try { await f.run(); } catch (e) { failure = e; }
  assert.ok(uploads > 0 && hits > 0 && failure);
  const lines = [];
  assert.ok(reportAnticipatedCliFailure(failure,{write:line=>lines.push(line)}));
  const copy = lines.join('\n');
  assert.ok(copy.includes(STORAGE_FULL));
  assert.ok(copy.includes(renderCliCommands('run brain update once more')));
  assert.ok(copy.includes('recovery bookmark'));
  if (stage === 'migration') assert.match(copy,/writes may still be paused/);
  assert.match(failure.message,/D1 recovery bookmark/);
  assert.equal(logged,1);
});
