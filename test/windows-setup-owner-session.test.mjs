import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('Windows owner Cloudflare session', {skip:process.platform !== 'win32'}, async t => {
  const source = fileURLToPath(new URL('../machine-prep/setup-exe/visual/source/setup-exe/', import.meta.url));
  const fixture = name => fileURLToPath(new URL('./fixtures/owner-cloudflare.' + name, import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'owner-probe-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const launcher = join(source,'VisualLauncher.cs');
  const pin = '554606bdffe1e5d590ad6b21269a34449ca172e2db38c4797a90a4ed5f45bcd6';
  const text = readFileSync(launcher,'utf8');
  assert.equal(text.split(pin).length,2);
  // Compile both the production source and a disposable copy pinned to a
  // synthetic account. No live identifier or credential is a test input.
  const synthetic = join(dir,'VisualLauncher.cs');
  writeFileSync(synthetic,text.replace(pin,createHash('sha256').update('a'.repeat(32)).digest('hex')));
  const csc = join(process.env.WINDIR,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  function run(file,args) {
    const child = spawnSync(file,args,{windowsHide:true,encoding:'utf8',timeout:45000});
    assert.equal(child.status,0,child.error?.message ?? child.stdout + child.stderr);
    assert.equal(child.stderr,'');
    assert.equal(child.stdout,'');
  }
  function compile(file,name) {
    const exe = join(dir,name + '.exe');
    run(csc,['/nologo','/warn:0','/platform:x64','/define:EMBEDDED_OWNER_KIT','/main:OwnerProbe','/out:'+exe,
      ...['System.Windows.Forms','System.Drawing','System.Web.Extensions','System.IO.Compression'].map(n=>'/r:'+n+'.dll'),
      ...['ConPtyEngine','SetupBroker','ProviderSurface','SetupHelp','NativeRecovery'].map(n=>join(source,n+'.cs')),
      file,fixture('cs')]);
    return exe;
  }
  const actual = compile(launcher,'actual');
  const probe = compile(synthetic,'fixture');
  await t.test('deny synthetic account against production launcher pin',()=>run(actual,['production-pin']));
  for (const scenario of ['missing-mode','disabled','missing-account','wrong-account','uppercase','missing-token',
    'short','long','space','newline','unicode','non-owner'])
    await t.test('deny ' + scenario,()=>run(probe,[scenario]));
  await t.test('allow upper-bound',()=>run(probe,['upper-bound',process.execPath,fixture('mjs')]));
  // The Windows client is a separate numbered kit. The signing build supplies
  // the verified, unpacked owner package, never the repository's unrelated CLI.
  const skip = process.env.OWNER_SESSION_PACKAGE ? false : 'requires the embedded owner package';
  for (const scenario of ['allow','runtime-pin','wrong-read','provider-error'])
    await t.test(scenario === 'allow' ? 'allow pinned account through broker and numbered setup' : 'deny ' + scenario, {skip},
      ()=>run(probe,[scenario,process.execPath,fixture('mjs')]));
});
