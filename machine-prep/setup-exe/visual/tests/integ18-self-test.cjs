'use strict';
// Offline source contracts. Windows companions execute the actual C# methods.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const native = read('source/setup-exe/NativeRecovery.cs');
const help = read('source/setup-exe/SetupHelp.cs');
test('real installed-brain producer reaches the older-page decision and specific instruction', () => {
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  const observer = read('source/setup-exe/engine-observer.ps1');
  assert.match(bridge, /throw 'INSTALLED_BRAIN_UNREADABLE'/, 'reached real producer');
  assert.match(observer, /'INSTALLED_BRAIN_UNREADABLE' \{ 'installed-brain' \}/);
  assert.match(help, /\{ "installed-brain", "failed review-install-record" \}/);
  const model = native.slice(native.indexOf('internal static RecoveryPage For('), native.indexOf('internal sealed class RecoveryPagePanel'));
  assert.ok(model.includes('page.Key = "older"'), 'reached older-page model');
  assert.match(model, /check == "installed-brain"/);
  assert.match(model, /page.Body = NativeRecovery.Instruction\("installed-brain"\)/);
  assert.match(model, /page.Primary = "Try again"; page.Link = "Get help"/);
  assert.match(native, /case "installed-brain": return "Setup found a previous Brain on this computer that it can't open";/);
});
test('typed installed-brain reason survives recovery validation and fallback mapping', () => {
  const reasons = help.slice(help.indexOf('internal static bool Reason('), help.indexOf('internal static bool Is('));
  assert.ok(reasons.includes('"control-lost"'), 'reached actual reason allowlist');
  assert.ok(reasons.includes('"installed-brain"'));
  const fallback = help.slice(help.indexOf('internal static SetupStop ForRecovery('));
  assert.match(fallback, /case "installed-brain": return Create\("prepare", "installed-brain", exit\);/);
});
test('blocked older page never claims the successful first-install rename happened', () => {
  const model = native.slice(native.indexOf('page.Key = "older"'), native.indexOf('page.Key = "browser"'));
  assert.ok(model.includes('page.Headline'), 'reached older-page copy');
  assert.doesNotMatch(model, /page\.(Body|Saved|Primary) = "[^"]*(?:set aside|renamed|Start fresh)/i);
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  assert.match(bridge, /process\.argv\[2\] !== 'first_brain'/);
  assert.match(bridge, /fs\.renameSync\(pointer, archive\)/);
  assert.match(bridge, /if \(\[string\]\$result\[0\] -ceq 'stale-pointer-set-aside'\)/);
});
test('combined web manifest readback matches every shipped asset', () => {
  const manifest = JSON.parse(read('ui-manifest.json'));
  assert.equal(manifest.schema, 1);
  const entries = Object.entries(manifest.files);
  assert.ok(entries.length >= 30, 'reached full manifest, not an empty plan');
  for (const [rel, expected] of entries) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'ui', rel))).digest('hex'), expected, rel);
  }
});
test('merged styles retain recovery and five trust items, and icon is a real build input', () => {
  const css = read('ui/app.css'), html = read('ui/index.html');
  assert.ok(css.includes('.recovery-page') && css.includes('.trust li') && css.includes('.trust svg'));
  const trust = html.match(/<ul class="trust"[^>]*>([\s\S]*?)<\/ul>/);
  assert.ok(trust, 'reached actual trust footer');
  assert.equal((trust[1].match(/<li>/g) || []).length, 5);
  assert.match(trust[1], /Read-only: your bank, Gmail, Outlook, calendars, Google Drive, OneDrive, SharePoint, Slack, HubSpot and QuickBooks\. Your system can never move money or change your email or files\./);
  assert.match(read('source/setup-exe/build.ps1'), /\/win32icon:'\+\(Join-Path \$PSScriptRoot 'brand\.ico'\)/);
  assert.match(read('source/setup-exe/VisualHost.cs'), /Icon = System\.Drawing\.Icon\.ExtractAssociatedIcon\(Application\.ExecutablePath\)/);
  const icon = fs.readFileSync(path.join(root, 'source/setup-exe/brand.ico'));
  assert.equal(icon.readUInt16LE(0), 0); assert.equal(icon.readUInt16LE(2), 1);
  const count = icon.readUInt16LE(4); assert.ok(count > 0);
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16;
    assert.ok(icon.readUInt32LE(offset + 8) > 0);
    assert.ok(icon.readUInt32LE(offset + 12) + icon.readUInt32LE(offset + 8) <= icon.length);
  }
});
test('existing native regression fixtures assert the approved recovery copy and control types', () => {
  const lost = read('tests/fixtures/control-lost-host.cs');
  assert.ok(lost.includes('Find(window, "RecoveryInstruction").Text'), 'reached existing visible instruction assertion');
  assert.match(lost, /RecoveryInstruction"\)\.Text == "Setup paused\. Try again, or review a help note with the team\."/);
  const audit = read('tests/install-audit-native-self-test.ps1');
  assert.ok(audit.includes('attempts == 2'), 'reached existing dispatch counter assertion');
  assert.match(audit, /label.Text == "Your browser didn't open"/);
  assert.match(audit, /button.Text == "Open sign-in page"/);
  assert.match(audit, /link.Text == "Copy sign-in link"/);
  assert.match(audit, /Click\(links.Single\(link => link.Text == "Cancel sign-in"\)\)/);
});
