// Build from the same public Windows kit as WINTEST. The repository CLI
// is a different release and has no numbered setup-control client.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync, gzipSync} from 'node:zlib';
import {readZip, rewriteTar, writeZip} from '../source/setup-exe/client-archives.mjs';
import {inspectNpmArchiveBytes} from '../../../../operations/package-bundle-verifier.mjs';
import {deriveUpdateRuntimePayloadSha256} from '../../../../operations/update-preview.mjs';
import {createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes} from '../../../../scripts/runtime-identity-receipt.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const ci = import.meta.dirname;
const source = join(ci,'../source/setup-exe');
const packageName = 'brain-installer-0.4.48.tgz';
const identityName = 'brain-installer-0.4.48-runtime-identity.json';
function replaceOnce(text, anchor, replacement) {
  assert.equal(text.split(anchor).length, 2, 'OWNER_ANCHOR');
  return text.replace(anchor, () => replacement);
}

export function prepare(reference, output, sourceSha) {
  assert.equal(reference.length, 10221138);
  assert.equal(sha(reference),'71ebcf249e4ff205940760bedf1747fc8b180169146a3be762fbd1f6d6a2d86f');
  const entries = readZip(reference);
  const member = name => entries.find(entry => entry.name === name);
  const archive = member(packageName).data;
  const old = JSON.parse(member(identityName).data);
  assert.equal(sha(archive), old.package_sha256);
  const unpack = join(output,'runtime');
  mkdirSync(unpack);
  const pkg = join(unpack,'package');
  const run = (exe,args,options={}) => execFileSync(exe,args,{windowsHide:true,cwd:unpack,...options});
  run('tar.exe',['-xzf','-'],{input:archive});
  // The patch is consumed outside the caller's repository. Pin the resulting
  // bytes as well as the input and verify that the file inventory is unchanged.
  const {SystemRoot, PATH, TEMP, TMP} = process.env;
  run('git',['-c','core.autocrlf=false','apply','--no-index',join(ci,'owner-session.diff')],
    {cwd:pkg,stdio:'pipe',env:{SystemRoot,PATH,TEMP,TMP,GIT_CONFIG_GLOBAL:'NUL',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CEILING_DIRECTORIES:unpack}});
  const rewritten = rewriteTar(gunzipSync(archive),pkg);
  assert.equal(rewritten.changed,2);
  const next = gzipSync(rewritten.tar,{level:9});
  const {rows,packageJson} = inspectNpmArchiveBytes(next);
  assert.equal(rows.length,old.package_file_count);
  assert.equal(packageJson.name,'brain-installer');
  assert.equal(packageJson.version,'0.4.48');
  const receipt = createRuntimeIdentityReceipt({
    sourceSha, packageFilename:packageName, packageVersion:packageJson.version,
    packageBytes:next.length, packageFileCount:rows.length, packageSha256:sha(next),
    identityScheme:old.identity_scheme,
    runtimePayloadSha256:deriveUpdateRuntimePayloadSha256(rows.map(({path,bytes,sha256})=>({path,bytes,sha256}))),
  });
  const identity = runtimeIdentityReceiptBytes(receipt);
  let start = member('start.ps1').data.toString('utf8');
  for (const [before,after] of [[sha(member(identityName).data),sha(identity)],
    ...['source_sha','package_sha256','package_bytes','runtime_payload_sha256'].map(k=>[old[k],receipt[k]])])
    start = replaceOnce(start,String(before),String(after));
  member('start.ps1').data = Buffer.from(start);
  member(identityName).data = identity;
  member(packageName).data = next;
  const sums = entries.filter(e=>e.name!=='SHA256SUMS').map(e=>e.name).sort()
    .map(name=>sha(member(name).data)+'  '+name+'\n').join('');
  member('SHA256SUMS').data = Buffer.from(sums);
  const kit = writeZip(entries);
  assert.deepEqual(readZip(kit),entries,'OWNER_KIT_READBACK');

  // Generate a dedicated engine. A missing embedded kit must stop locally.
  // The standalone 0.4.36 download and TEST overlay are separate targets.
  const plan = JSON.parse(readFileSync(join(source,'engine-hooks.json')));
  let engine = readFileSync(join(source,'engine/setup.ps1'),'utf8');
  assert.equal(sha(engine),plan.files['setup.ps1'].sha256);
  const pins = {
    BundleUrl:"'https://financialbrain.ai/download/financial-brain-0.4.48-"+sha(kit).slice(0,16)+".zip'",
    BundleSha256:"'"+sha(kit)+"'", BundleBytes:kit.length,
    RuntimePackageFilename:"'"+packageName+"'", RuntimePackageSha256:"'"+sha(next)+"'",
    RuntimePackageBytes:next.length, RuntimeBuildTag:"'"+sourceSha+"'"
  };
  for (const [key,value] of Object.entries(pins)) {
    const prefix = '$script:'+key+' = ';
    const lines = engine.split('\n').filter(line=>line.startsWith(prefix));
    assert.equal(lines.length,1);
    engine = replaceOnce(engine,lines[0],prefix+value);
  }
  engine = engine.replaceAll('brain-installer-0.4.36', 'brain-installer-0.4.48');
  engine = replaceOnce(engine,"    Get-VerifiedDownload $script:BundleUrl $zip $script:BundleSha256 $script:BundleBytes @('financialbrain.ai')",[
    "    $zip=Join-Path (Split-Path $PSScriptRoot -Parent) 'owner-client.zip'",
    "    Assert-PlainPath $zip",
    "    if ((Get-Item -LiteralPath $zip).Length -ne $script:BundleBytes) { throw 'DOWNLOAD_SIZE' }",
    "    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $script:BundleSha256) { throw 'DOWNLOAD_HASH' }"
  ].join('\n'));
  for (const [file,spec] of Object.entries(plan.files)) {
    const bytes = file==='setup.ps1' ? Buffer.from(engine) : member(file).data;
    spec.sha256 = sha(bytes);
    const text = bytes.toString('utf8').replaceAll('\r\n','\n');
    for (const hook of spec.hooks)
      assert.equal(text.split(hook.anchor).length-1,hook.count,hook.id);
  }
  const hooks = JSON.stringify(plan,null,2)+'\n';
  for (const [name,data] of Object.entries({'owner-client.zip':kit,'setup.ps1':engine,'engine-hooks.json':hooks}))
    writeFileSync(join(output,name),data,{flag:'wx'});
  return {source_sha:sourceSha, package_sha256:sha(next), package_bytes:next.length,
    identity_sha256:sha(identity), zip_sha256:sha(kit), zip_bytes:kit.length,
    setup_sha256:sha(engine), hooks_sha256:sha(hooks)};
}

if (resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const pins = JSON.parse(readFileSync(join(ci,'owner-kit-pins.json')));
  const actual = prepare(readFileSync(process.argv[2]),resolve(process.argv[3]),pins.source_sha);
  assert.deepEqual(actual,pins,'OWNER_PINS');
}
