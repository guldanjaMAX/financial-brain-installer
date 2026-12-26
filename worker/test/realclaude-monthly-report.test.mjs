// "make my monthly report" got "Saved reports run from your computer" and nothing else, although
// every figure of the month is in the Brain. Only a saved layout needs the computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

test('a plain monthly report is made in the chat, for the last full month on the owner\'s own calendar', async t => {
  const f = await ownerApp(t, { now: Date.parse('2026-12-23T17:30:00Z') });
  const HERE = /I can make your monthly report here\. .*make it now and do not ask what to show\. Use the money tools for November 2026, the last full month: what came in and what was spent, for each business or person and all together, what is left, any refund of the month on its own line \(spending is counted before refunds\), and how far the bank rows reach\. brain_money_overview and one brain_money_query for the month hold all of this\. The owner waits for each further query/;
  for (const args of [{ about: 'run_report' }, { about: 'run_report', name: 'monthly report' }, { about: 'run_report', name: 'last month' }, { about: 'list_reports' }]) {
    const said = await f.tool('brain_status', args);
    assert.match(said, HERE, JSON.stringify(args));
    // A saved layout is still on the computer, and the owner hears how to run it there.
    assert.match(said, /Saved reports run from your computer\./);
    assert.doesNotMatch(said, /tell me what you want to see/);
  }
  assert.match((await f.tools()).find(tool => tool.name === 'brain_status').description, /make my monthly report, run my PFS \(run_report\)/);

  f.now(Date.parse('2027-01-01T06:30:00Z')); // Still December 31 in Phoenix.
  assert.match(await f.tool('brain_status', { about: 'run_report' }), /November 2026, the last full month/);
  f.now(Date.parse('2027-01-01T08:00:00Z'));
  assert.match(await f.tool('brain_status', { about: 'run_report' }), /December 2026, the last full month/);
});

test('a report the owner saved under a name still runs from the computer', async t => {
  const f = await ownerApp(t, { now: Date.parse('2026-12-23T17:30:00Z') });
  const said = await f.tool('brain_status', { about: 'run_report', name: 'PFS' });
  assert.match(said, /Saved reports run from your computer\. .*Run my PFS/);
  assert.match(said, /I can also work out the numbers here right now/);
  assert.doesNotMatch(said, /make your monthly report here|monthly report can be made/);
});

test('a connection that may not see money is not told to use the money tools', async t => {
  const f = await ownerApp(t, { now: Date.parse('2026-12-23T17:30:00Z'), scope: 'technician' });
  for (const about of ['run_report', 'list_reports']) {
    const said = await f.tool('brain_status', { about });
    assert.match(said, /Saved reports run from your computer./);
    assert.doesNotMatch(said, /make your monthly report here|monthly report can be made|money tools/);
  }
});
