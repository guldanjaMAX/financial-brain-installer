// "is my brain up to date" said "Everything is up to date" while a newer program was out, and only told
// the owner to go and check on the computer. The phone answer knew it already.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const page = release => ({ schema_version: 1, channel: 'stable', release, published_at: '2026-12-22', update_url: 'https://financialbrain.ai/update',
  claude_prompt: 'Open https://financialbrain.ai/update, read the whole page, and help me safely update my Financial Brain.', changes: ['Small repairs.'], released_connectors: ['Gmail'],
  installer: { url: `https://github.com/guldanjaMAX/financial-brain-installer/releases/download/v${release}/brain-installer-${release}.tgz`, sha256: 'a'.repeat(64), bytes: 1000000 },
  proof: { automated_release_suite: 'passed', live_client_acceptance: 'required' } });

async function brain(t, answer) {
  const asked = [];
  const f = await ownerApp(t, { now: NOW, env: { BRAIN_VERSION: '0.4.82' }, web: url => {
    asked.push(url);
    return url === 'https://financialbrain.ai/update/manifest.json' ? answer() : null;
  } });
  f.source('gmail', 'gmail');
  return { ...f, asked };
}

test('a newer program is named near the top, with the one step for it', async t => {
  const f = await brain(t, () => Response.json(page('0.4.83')));
  const said = await f.tool('ask', { question: 'is my brain up to date' }), lines = said.split('\n').filter(Boolean);
  const line = 'Version 0.4.83 is ready. Your Brain runs version 0.4.82. Type "Update my Brain" in Claude Code for desktop.';
  assert.equal(f.asked.length, 1);
  assert.equal(said.split(line).length, 2);
  assert.doesNotMatch(said, /Everything is up to date|Nothing needs you/);
  assert.ok(lines.indexOf(line) > 0 && lines.indexOf(line) < 4, said);
  assert.doesNotMatch(said, /To check for a newer one/);
  // One question about the mail alone asks no web page.
  const before = f.asked.length;
  await f.tool('ask', { question: 'is my email up to date' });
  assert.equal(f.asked.length, before);
});

test('the newest program is called the newest, and an unreachable page changes nothing', async t => {
  let page_ = () => Response.json(page('0.4.82'));
  const f = await brain(t, () => page_());
  assert.match(await f.tool('ask', { question: 'is my brain up to date' }), /Your Brain program is version 0\.4\.82, the newest one\./);
  page_ = () => new Response('', { status: 503 });
  const said = await f.tool('ask', { question: 'is my brain up to date' });
  assert.match(said, /Your Brain program is version 0\.4\.82\. To check for a newer one, say "Update my Brain" on your computer\./);
  assert.doesNotMatch(said, /newest one|newer version of your Brain program is ready|is ready|Everything is up to date/);
});

test('a held, candidate, malformed or future release cannot announce an update', async t => {
  let answer;
  const f = await brain(t, () => Response.json(answer));
  const pending = release_state => ({ schema_version: 2, release_state, available: false, release: null,
    published_at: null, installer: null, update_url: page('0.4.83').update_url, changes: [],
    held_reason: 'Awaiting checks', proof: { archive_release_gate: 'not_passed', automated_release_suite: 'pending', live_client_acceptance: 'required' } });
  for (answer of [pending('candidate'), pending('held'), { ...page('0.4.83'), installer: null },
    { ...page('0.4.83'), published_at: '2026-12-24' }, { ...page('0.4.83'), published_at: '2026-02-30' }]) {
    const before = f.asked.length;
    const said = await f.tool('ask', { question: 'is my brain up to date' });
    assert.equal(f.asked.length, before + 1, 'checked the release channel');
    assert.match(said, /Your Brain program is version 0\.4\.82\. To check for a newer one/);
    assert.doesNotMatch(said, /0\.4\.83|is ready|the newest one|Everything is up to date/);
  }
});
