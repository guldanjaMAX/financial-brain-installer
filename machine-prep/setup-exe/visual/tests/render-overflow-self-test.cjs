'use strict';
// Source regression only. Browser geometry is checked by render-emulator.mjs on MAIN.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
assert.ok(root, 'INSTALLER_REVIEW_ROOT must identify the visual source tree');

test('the real shared trust footer can wrap its enlarged text at the phone viewport', () => {
  const page = fs.readFileSync(path.join(root, 'ui/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
  const footer = page.match(/<footer>([\s\S]*?)<\/footer>/)?.[1];
  assert.ok(footer, 'reached shipped footer');
  const badges = [...footer.matchAll(/<li>([\s\S]*?)<\/li>/g)];
  assert.equal(badges.length, 5, 'reached all five real trust items');
  assert.ok(badges.some(([, html]) => html.replace(/<[^>]+>/g, '').trim().length > 50),
    'reached the real long badge, rather than an empty fixture');
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const rule = rules.find(([, selector]) => selector.trim() === '.trust li')?.[2];
  assert.ok(rule, 'reached shipped trust-item style');
  assert.match(rule, /font-size:\s*16px\s*;/, 'retain 16px accessibility floor');
  assert.match(rule, /white-space:\s*normal\s*;/,
    'RENDER_LAYOUT_INVALID overflow: 16px trust text needs wrapping at 390px');
  assert.match(css, /p, li, dt, dd, label, button, a\s*\{\s*overflow-wrap:\s*anywhere;/,
    'long words can shrink as well as wrapping at spaces');
});
