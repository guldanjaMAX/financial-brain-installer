'use strict';
// 18r (founder 12-02): centred welcome, "How can we help?" for owner-opened Get help,
// and a congratulations finish once the first answer is checked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));

const help = { open: true, state: 'draft', noteVersion: 1, certificate: false };
const title = state => forms.renderHelp(state).match(/<h1 id="help-title"[^>]*>([^<]*)</)[1];

test('Get help opened by the owner offers help; "Setup needs attention" only when Setup stopped', () => {
  assert.equal(title({ help, view: 'choices' }), 'How can we help?');
  assert.equal(title({ help, pending: { key: 'setup.welcome' } }), 'How can we help?');
  for (const state of [{ fault: 'lost' }, { view: 'paused' }, { view: 'native-recovery' }, { view: 'provider-paused' },
    { pending: { key: 'help.send' } }])
    assert.equal(title({ help, ...state }), 'Setup needs attention', JSON.stringify(state));
  assert.equal(title({ help: { ...help, certificate: true }, view: 'choices' }), 'Request certificate');
  const panel = forms.renderHelp({ help, view: 'choices' });
  for (const kept of [/data-action="send-help"/, /data-action="setup-open-folder"/, /Send help note/]) assert.match(panel, kept);
});

test('the finish congratulates only with a checked first answer, and the burst is decoration only', () => {
  assert.equal(flow.solo.finish.title, forms.celebrateTitle);
  assert.equal(flow.screens.done.title, forms.celebrateTitle);
  assert.equal(flow.solo.finish.now, forms.celebrateLine);
  const mark = forms.finishMark(true);
  assert.match(mark, /^<div class="done-celebrate" aria-hidden="true">/);
  assert.doesNotMatch(mark.replace(/<[^>]+>/g, ''), /\S/, 'no text inside the celebration');
  assert.equal(forms.finishMark(false), '<div class="finish-pending-mark" aria-hidden="true"></div>');
  assert.doesNotMatch(forms.finishMark(false), /<svg/, 'pending header has no completion icon');
  assert.doesNotMatch(mark, /style=/, 'CSP: no inline styles');
  // Pieces are invisible unless the animation runs; reduced motion and forced colours hide them.
  assert.match(css, /\.done-confetti i \{[^}]*opacity: 0;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.done-celebrate \.done-mark, \.done-celebrate \.check-path, \.done-celebrate::after \{ animation: none; \}\s*\.done-confetti \{ display: none; \}/);
});

test('the welcome is one centred block with centred trust lines', () => {
  assert.match(css, /#screen \.welcome-page \.screen-content \{ max-inline-size: none; margin-inline: auto; \}/);
  assert.match(css, /\.welcome-hero \{ grid-template-columns: minmax\(0, var\(--welcome-lead\)\) minmax\(0, var\(--welcome-side\)\); justify-content: center;/);
  assert.match(css, /body:has\(\.welcome-page\) \.trust \{ justify-content: center; text-align: center; \}/);
});
