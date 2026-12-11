import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';
import { buildConfiguredDailyPlan, reportAnticipatedCliFailure } from '../brain.mjs';
import { buildDailyRefreshDefinition } from '../operations/daily-refresh-scheduler.mjs';

for (const connected of [false, true]) test(`update checks a ${connected ? 'ready' : 'disconnected'} Microsoft source before pausing imports`, async t => {
  const f = updateFixture(t, { installedVersion: '0.4.46', throughSchema: 101, acceptanceOptions: { healthyRetrieval: true } });
  const manifest = f.manifest(), feed = join(f.root, 'synthetic-feed'); mkdirSync(feed);
  writeFileSync(join(feed, 'record.txt'), 'A synthetic record with enough text for a readable original.');
  manifest.corpora = { upload: { enabled: true, folders: [{ path: feed, source: 'fixture-documents', feed: true }] },
    microsoft: { enabled: true, source: 'microsoft' } };
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const beforeManifest = readFileSync(f.manifestPath, 'utf8');
  let plans = 0, probes = 0;
  Object.assign(f.options.dailyRefreshOptions, {
    principal: 'sid:S-1-5-21-fixture', localTimezone: 'UTC',
    planDailyRefresh: async input => { plans++; return planDailyRefresh(input); },
    probes: { microsoft: () => { probes++; return { connected, reason: 'Sign in to Microsoft to resume calendar refresh.' }; } },
  });
  const initialPlan = await buildConfiguredDailyPlan(manifest, f.manifestPath, f.options.dailyRefreshOptions);
  f.state().definition = buildDailyRefreshDefinition(initialPlan, f.options.dailyRefreshOptions.schedulerOptions);
  const beforeSchedule = JSON.stringify(f.state());
  let error; try { await f.run(); } catch (caught) { error = caught; }
  assert.ok(plans > 0 && probes > 0, 'the real load and daily planners inspected the configured source');
  if (!connected) {
    assert.ok(error, 'a source that prevents a runnable daily plan needs attention');
    assert.equal(f.events.includes('daily:false'), false, 'no working schedule was paused');
    assert.equal(f.events.some(event => event.startsWith('deploy:')), false, 'no remote upload was dispatched');
    assert.equal(f.writer.receipts.length, 0, 'no bookmark or remote work started');
    assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
    assert.equal(JSON.stringify(f.state()), beforeSchedule);
    const output = []; assert.equal(reportAnticipatedCliFailure(error, { write: line => output.push(line) }), true);
    assert.deepEqual(output, ['A source needs attention before this update can keep daily imports running; say "Help with my Brain" so I can fix that source and retry the update.']);
  } else {
    assert.ifError(error);
    assert.ok(f.events.includes('deploy:active') && f.events.includes('acceptance'), 'the green peer completes the actual update');
    assert.equal(f.state().enabled, true);
  }
});
