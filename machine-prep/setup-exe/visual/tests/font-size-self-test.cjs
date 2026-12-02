'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scanDeclarations, scanInline, check } = require('./check-font-sizes.cjs');
test('all shipped CSS and inline font sizes meet the signed 16px render minimum', () => {
  const result = check();
  assert.ok(result.files.includes('app.js') && result.files.includes('setup-forms.js') && result.files.includes('index.html'));
  assert.ok(result.declarations.length >= 15, 'reached real authored font declarations');
  assert.deepEqual(result.findings, []);
});
test('small pixel, shorthand, relative and media-rule regressions fail after reaching each declaration', () => {
  for (const source of ['p{font-size:15.99px}', 'p{font:600 12px/1.5 sans-serif}', 'p{font-size:.9rem}',
    'p{font-size:.8em}', 'p{font-size:80%}', '@media(max-height:620px){p{font-size:11px}}',
    'p{font-size:var(--small)}', 'p{font-size:clamp(12px,1vw,20px)}']) {
    const result = scanDeclarations(source);
    assert.equal(result.declarations.length, 1, source + ' decision reached');
    assert.equal(result.findings.length, 1, source);
  }
  const safe = scanDeclarations('p{font-size:16px} h1{font:600 2rem/1.2 sans-serif} input{font:inherit}');
  assert.equal(safe.declarations.length, 3);
  assert.deepEqual(safe.findings, []);
});
test('small inline styles and script-written sizes fail without a browser', () => {
  for (const source of ['<span style="font-size:12px">Text</span>', '<span style="color:red;font:12px sans-serif">Text</span>',
    '<span style=\\"font-size:12px\\">Text</span>', "node.style.fontSize = '12px'", "node.style.setProperty('font-size', '12px')"]) {
    const result = scanInline(source, 'fixture');
    assert.equal(result.declarations.length, 1, 'inline font decision reached');
    assert.equal(result.findings.length, 1);
  }
  const safe = scanInline('<span style="font-size:1rem">Text</span>', 'fixture');
  assert.equal(safe.declarations.length, 1);
  assert.deepEqual(safe.findings, []);
});
