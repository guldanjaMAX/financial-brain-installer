'use strict';
// Offline conservative source gate, not a CSS layout engine. Check ALL authored
// sizes, including media rules and hidden content, so a later reveal is safe too.
// Relative sizes use the 16px lower bound; unresolved expressions fail closed.
const fs = require('node:fs');
const path = require('node:path');
const baseline = 16;
const units = { px: 1, rem: baseline, em: baseline, '%': baseline / 100,
  pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
const size = /^([+]?(?:\d*\.\d+|\d+\.?\d*))(px|rem|em|%|pt|pc|in|cm|mm|q)$/i;
function scanDeclarations(source, file = 'inline') {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
  const findings = [], declarations = [];
  for (const match of clean.matchAll(/(?:^|[;{])\s*(font-size|font)\s*:\s*([^;{}]+)/gi)) {
    const property = match[1].toLowerCase(), value = match[2].replace(/\s*!important\s*$/i, '').trim();
    const entry = { file, line: clean.slice(0, match.index).split('\n').length, property, value };
    declarations.push(entry);
    if (/^(inherit|unset)$/i.test(value)) continue;
    const token = property === 'font-size' ? value : value.split(/\s+/).find(part => size.test(part.split('/')[0]))?.split('/')[0];
    const parsed = token?.match(size);
    const px = parsed ? Number(parsed[1]) * units[parsed[2].toLowerCase()] : NaN;
    if (!Number.isFinite(px) || px < baseline) findings.push({ ...entry, px: Number.isFinite(px) ? px : null,
      reason: Number.isFinite(px) ? 'FONT_BELOW_16PX' : 'FONT_SIZE_UNRESOLVED' });
  }
  return { declarations, findings };
}
function scanInline(source, file) {
  const results = { declarations: [], findings: [] };
  // Include escaped attributes in JS/JSON templates as well as literal HTML.
  const decoded = source.replace(/\\(["'])/g, '$1');
  for (const match of decoded.matchAll(/\bstyle\s*=\s*(["'`])([\s\S]*?)\1/gi)) {
    const result = scanDeclarations(match[2], file);
    const offset = decoded.slice(0, match.index).split('\n').length - 1;
    for (const list of ['declarations', 'findings']) results[list].push(...result[list].map(row => ({ ...row, line: row.line + offset })));
    if (match[2].includes('${')) results.findings.push({ file, line: offset + 1, reason: 'DYNAMIC_INLINE_STYLE_UNRESOLVED' });
  }
  // Script-written sizes must be literal and meet the same minimum.
  for (const match of source.matchAll(/\.style\.fontSize\s*=\s*(["'`])([^"'`]+)\1|\.style\.setProperty\(\s*["']font-size["']\s*,\s*(["'`])([^"'`]+)\3/g)) {
    const result = scanDeclarations('font-size:' + (match[2] ?? match[4]), file);
    for (const list of ['declarations', 'findings']) results[list].push(...result[list]);
  }
  return results;
}
function check(root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..')) {
  const ui = path.join(root, 'ui'), css = fs.readFileSync(path.join(ui, 'app.css'), 'utf8');
  const result = scanDeclarations(css, 'ui/app.css');
  const files = fs.readdirSync(ui).filter(file => /\.(?:html|js|json)$/.test(file));
  for (const file of files) {
    const found = scanInline(fs.readFileSync(path.join(ui, file), 'utf8'), 'ui/' + file);
    for (const list of ['declarations', 'findings']) result[list].push(...found[list]);
  }
  // Establish the lower bound used for rem/em/% and inherited text explicitly.
  if (!/:root\s*\{[^}]*\bfont-size\s*:\s*16px\s*;/s.test(css))
    result.findings.push({ file: 'ui/app.css', line: 1, reason: 'EXPLICIT_16PX_ROOT_REQUIRED' });
  return { minimumPx: baseline, files: ['app.css', ...files], ...result };
}
module.exports = { scanDeclarations, scanInline, check };
if (require.main === module) {
  const result = check(process.argv[2]);
  for (const finding of result.findings) console.error(`${finding.file}:${finding.line} ${finding.reason} ${finding.value ?? ''}`);
  console.log(`FONT GATE: ${result.files.length} files; ${result.declarations.length} declarations checked; ${result.findings.length} findings`);
  process.exitCode = result.findings.length ? 1 : 0;
}
