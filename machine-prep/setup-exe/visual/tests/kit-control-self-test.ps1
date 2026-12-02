param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
# Keep the existing offline fixture independent of this PC's proxy/PAC settings.
$env:BRAIN_SETUP_PROXY='direct'
if (-not $Root -or -not $Output) { throw 'FIXTURE_PATHS_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root)
$null=New-Item -ItemType Directory -Force -Path $Output
$Output=(Resolve-Path -LiteralPath $Output).Path

if ($env:BRAIN_KIT_WRITE_NODE_TEST -ceq '1') {
    # Generate the optional, dependency-free Node fixture in the isolated output directory.
    $nodeFixture=@'
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.env.BRAIN_KIT_TEST_ROOT);
const source = fs.readFileSync(path.join(root, 'steps.ps1'), 'utf8');
const wrapper = source.match(/\$script:FirstFilesRunner = @'\r?\n([\s\S]*?)\r?\n'@/)[1];

const productSource = `
export function createNumberedInstallerSession(control) {
  globalThis.fixture.control = control;
  return {
    async ready() { globalThis.fixture.calls.push('lease'); },
    async returnToKit() { globalThis.fixture.calls.push('return'); },
    close() { globalThis.fixture.calls.push('close'); },
  };
}
export async function runNumberedKitSetup(request) {
  globalThis.fixture.calls.push('numbered');
  globalThis.fixture.request = request;
  if (globalThis.fixture.failSetup) throw Error('FIXTURE_DENIED');
}
export async function runCliCommandWithCredentialBoundary(_command, run) { return run(); }
export async function cmdSetupInteractive(record, options) {
  globalThis.fixture.calls.push('standalone');
  if (globalThis.fixture.folder) await options.setupOptions.cmdIngest(record);
}
export async function cmdIngest(_record, options) { globalThis.fixture.ingest = options.flags; }
export function closePromptsForTesting() {}
`;

async function run(options = {}) {
  const directory = fs.mkdtempSync(path.join(__dirname, 'fixture-'));
  const product = path.join(directory, 'product.mjs');
  const record = path.join(directory, 'fixture-record.json');
  const folder = options.folder ? path.join(directory, 'records') : '';
  if (folder) fs.mkdirSync(folder);
  fs.writeFileSync(product, productSource);
  const choice = {schema:2, revision:1, displayName:'Fixture owner', slug:'fixture-brain', ocr:false,
    folderSelection:folder ? {mode:'selected', selectionId:'c'.repeat(32)} : {mode:'skip'}, answerModel:'built-in'};
  const control = {build:'fixture-build'};
  const kit = {choices:choice, deferGoogle:true, choicesDigest:'a'.repeat(64), control};
  options.change?.(kit);
  const state = globalThis.fixture = {...options, calls:[], folder};
  const inputs = ['node','runner','wrapper',product,'setup',record,'-',folder || '-','15'];
  if (!options.standalone) inputs.push('--kit-options',Buffer.from(JSON.stringify(kit)).toString('base64'));
  const fakeProcess = {
    argv:inputs, env:{USERPROFILE: options.broad ? folder : __dirname},
    stdin:{async *[Symbol.asyncIterator]() { yield Buffer.from(options.gate ?? '1'); }},
  };
  const log = console.log, info = console.info, warn = console.warn, error = console.error;
  console.log = console.info = console.warn = console.error = () => {};
  try {
    await new Function('process', 'return ' + wrapper)(fakeProcess);
    return {...state, exit:fakeProcess.exitCode || 0};
  } finally {
    console.log = log; console.info = info; console.warn = warn; console.error = error;
    delete globalThis.fixture;
    for (const file of [product,record,path.join(directory,'FIRST-FILES-BATCH-DONE.txt')]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    if (folder) fs.rmdirSync(folder);
    fs.rmdirSync(directory);
  }
}

test('numbered setup forwards exact reviewed choices including OCR false', async () => {
  const f = await run();
  assert.deepEqual(f.calls,['lease','numbered','return','close']);
  assert.equal(f.request.flags.name,'Fixture owner');
  assert.equal(f.request.flags.slug,'fixture-brain');
  assert.equal(f.request.kit.choices.ocr,false);
  assert.deepEqual(f.control,{build:'fixture-build'});
  assert.equal(f.exit,0);
});
test('numbered setup defers both early connector routes', async () => {
  const f = await run();
  assert.equal(f.request.kit.deferGoogle,true);
  assert.equal(f.request.flags['no-connect'],true);
});
test('numbered setup requires the parent handoff grant', async () => {
  const f = await run({gate:''});
  assert.deepEqual(f.calls,[]);
  assert.equal(f.exit,1);
});
test('a failed numbered setup cannot return a healthy lease', async () => {
  const f = await run({failSetup:true});
  assert.deepEqual(f.calls,['lease','numbered','close']);
  assert.equal(f.exit,1);
});
test('a private folder is validated and forwarded for the later reviewed load', async () => {
  const f = await run({folder:true});
  assert.equal(f.request.flags.path,f.folder);
  assert.equal(f.ingest,undefined);
});
test('a folder inconsistent with the reviewed choice cannot acquire a lease', async () => {
  const f = await run({folder:true,change(kit) { kit.choices.folderSelection={mode:'skip'}; }});
  assert.deepEqual(f.calls,[]);
  assert.equal(f.exit,1);
});
test('the whole profile cannot be forwarded to the numbered setup child', async () => {
  const f = await run({folder:true,broad:true});
  assert.deepEqual(f.calls,[]);
  assert.equal(f.exit,1);
});
test('a missing explicit OCR choice cannot acquire a lease', async () => {
  const f = await run({change(kit) { delete kit.choices.ocr; }});
  assert.deepEqual(f.calls,[]);
  assert.equal(f.exit,1);
});
test('standalone initial folder load retains the 200-file cap', async () => {
  const f = await run({standalone:true,folder:true});
  assert.deepEqual(f.calls,['standalone']);
  assert.equal(f.ingest.path,f.folder);
  assert.equal(f.ingest.limit,'200');
});
'@
    [IO.File]::WriteAllText((Join-Path $Output 'kit-inline.test.cjs'),$nodeFixture,[Text.UTF8Encoding]::new($false))
    return
}
$env:HOME=$Output
$env:USERPROFILE=$Output
$env:LOCALAPPDATA=$Output
$env:TEMP=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_LAUNCHCTL=Join-Path $Output 'fixture-launchctl'
$env:BRAIN_ADMIN_KEY_FILE=Join-Path $Output 'fixture-admin-path'
$env:BRAIN_SETUP_SESSION=$null
$source=Join-Path $Root 'machine-prep/setup-exe/visual/source/setup-exe'
$helper=Join-Path $source 'setup-control.ps1'
$script:baseline=-not (Test-Path -LiteralPath $helper)
$script:pass=0; $script:fail=0
function Check($condition) { if (-not $condition) { throw 'ASSERTION' } }
function Case([string]$Name,[scriptblock]$Run) {
    try { & $Run; $script:pass++; Write-Output "PASS $Name" }
    catch { $script:fail++; Write-Output "FAIL $Name $($_.Exception.Message)" }
}
function Expect-Stop([scriptblock]$Run,[string]$Code) {
    try { & $Run | Out-Null } catch { Check ($_.Exception.Message -ceq $Code); return }
    throw 'EXPECTED_STOP'
}
. (Join-Path $source 'visual-bridge.ps1')
. (Join-Path $source 'engine-observer.ps1')
$setup=Join-Path $Root 'machine-prep/setup-exe/setup.ps1'
$env:BRAIN_SETUP_SESSION=$source
$env:BRAIN_SETUP_CONTROL_PIPE='fixture-pipe'
$env:BRAIN_SETUP_CONTROL_RUN='a'*32
$env:BRAIN_SETUP_CONTROL_BUILD='fixture-build'
$env:BRAIN_SETUP_CONTROL_CATALOG='b'*64
$env:BRAIN_SETUP_SCOPE_DIGESTS='{"welcome":"'+('c'*64)+'","choices":"'+('d'*64)+'","cost":"'+('e'*64)+'"}'
. (Get-VisualEngineScript $setup) -FunctionsOnly
function Write-VisualEvent { }
function Assert-Platform { }
function Assert-SetupPins { }
function Refresh-Path { }
function Get-VerifiedDownload { }
function Get-WorkFolder { $Output }
function Assert-PlainPath { }
function Test-SetupPublisher { $true }
function Assert-SetupControlLive { }
function Get-NodeState { $script:launches++; @{Ready=$true; Present=$true; Major=24} }
function Test-Git { $true }
function Find-Claude { 'fixture-process' }
function Ensure-ClaudeSignedIn { }
function Get-ClientBundle { $Output }
function Open-NumberOne { $script:handoffs++ }
function Start-Process {
    param($FilePath,$ArgumentList,$Verb,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
    if ($NoNewWindow) { $script:probes++; throw [ComponentModel.Win32Exception]::new(740) }
    $script:launches++
    @{ExitCode=0}
}
function Show-YesNo { $script:native++; $script:allow }
function Confirm-VisualAction { $script:typed++; $script:allow }
function Confirm-SetupAction {
    param($Key,$Context,$Revision,$Binding,$Action)
    $script:typed++
    $script:lastKey=$Key
    $script:lastContext=$Context
    $script:allow
}
function Reset($Allow) { $script:allow=$Allow; $script:native=0; $script:typed=0; $script:launches=0; $script:downloads=0; $script:probes=0; $script:handoffs=0; $script:lastKey='' }
Case 'welcome visual grants one approval' {
    Reset $true
    Invoke-Setup 6>$null
    Check ($script:typed -eq 1 -and $script:native -eq 0 -and $script:handoffs -eq 1)
}
Case 'welcome visual decline reaches original stop' {
    Reset $false
    Expect-Stop { Invoke-Setup 6>$null } 'PREPARATION_NOT_APPROVED'
    Check ($script:typed -eq 1 -and $script:native -eq 0 -and $script:launches -eq 0)
}
Case 'welcome standalone asks once' {
    Reset $true
    $env:BRAIN_SETUP_SESSION=$null
    try {
        & {
            . $setup -FunctionsOnly
            function Show-YesNo { $script:native++; $true }
            function Assert-Platform { }
            function Assert-SetupPins { }
            function Refresh-Path { }
            function Get-NodeState { @{Ready=$true} }
            function Test-Git { $true }
            function Find-Claude { 'fixture-process' }
            function Ensure-ClaudeSignedIn { }
            function Get-ClientBundle { $Output }
            function Open-NumberOne { $script:handoffs++ }
            Invoke-Setup 6>$null
        }
    } finally { $env:BRAIN_SETUP_SESSION=$source }
    Check ($script:typed -eq 0 -and $script:native -eq 1 -and $script:handoffs -eq 1)
}
foreach ($tool in @('node','git')) {
    Case "$tool visual readiness grants one approval" {
        Reset $true
        if ($tool -ceq 'node') { $null=Install-Node 6>$null } else { Install-Git 6>$null }
        Check ($script:typed -eq 1 -and $script:native -eq 0 -and $script:launches -eq 1)
        Check ($script:lastKey -ceq 'windows.ready' -and $script:lastContext.tool -ceq $tool)
    }
    Case "$tool visual readiness decline blocks elevation" {
        Reset $false
        $script:Next=''
        Expect-Stop {
            if ($tool -ceq 'node') { Install-Node 6>$null } else { Install-Git 6>$null }
        } 'WINDOWS_NOT_READY'
        Check ($script:typed -eq 1 -and $script:native -eq 0 -and $script:launches -eq 0 -and $script:Next)
    }
    Case "$tool standalone readiness asks once" {
        Reset $true
        try { & {
            $env:BRAIN_SETUP_SESSION=$null
            . $setup -FunctionsOnly
            function Show-YesNo { $script:native++; $true }
            function Save-Https { throw 'FIXTURE_NETWORK_DENIED' }
            function Get-VerifiedDownload { $script:downloads++; }
            function Get-WorkFolder { $Output }
            function Assert-PlainPath { }
            function Refresh-Path { }
            if ($tool -ceq 'node') { $null=Install-Node 6>$null } else { Install-Git 6>$null }
        } } finally { $env:BRAIN_SETUP_SESSION=$source }
        Check ($script:typed -eq 0 -and $script:native -eq 1 -and $script:launches -eq 1 -and $script:downloads -eq 1)
    }
}
$env:BRAIN_SETUP_SESSION=$null
. (Join-Path $Root 'steps.ps1') -StepsFunctionsOnly
$script:Run=$Output
$script:Manifest=Join-Path $Output 'fixture-manifest.json'
$script:Brain=Join-Path $Output 'fixture-product.mjs'
$folder=Join-Path $Output 'fixture-folder'
$null=New-Item -ItemType Directory -Force -Path $folder
Case 'broad folder reaches guard' {
    Expect-Stop { Assert-FirstFilesFolder $Output 6>$null } 'FIRST_FILES_FOLDER_TOO_BROAD'
    Check ($script:Reached.Contains('first-files-folder-guard'))
}
Case 'unreadable or missing folder reaches guard' {
    Expect-Stop { Assert-FirstFilesFolder (Join-Path $Output 'fixture-missing') 6>$null } 'FIRST_FILES_FOLDER_TOO_BROAD'
}
Case 'selected local folder preserves seven arguments' {
    $arguments=New-SetupArguments $script:Manifest $folder
    Check ($arguments.Count -eq 7 -and $arguments[6] -ceq $folder)
}
Case 'Google opens once through supplied scoped connector' {
    $script:connected=0; $script:provided=0
    function Install-GoogleClient { $script:provided++; Join-Path $Output 'fixture-app' }
    function Confirm-Private { }
    function Show-YesNo { $true }
    $env:BRAIN_SETUP_SESSION=$null
    Invoke-GoogleStep $Output {
        param($Call)
        $script:connected++
        Check ($Call -contains '--client-json' -and $Call -contains '--scopes' -and $Call -contains 'drive,gmail,calendar')
    }
    Check ($script:connected -eq 1 -and $script:provided -eq 1)
}
Case 'inline options preserve explicit false and defer early Google' {
    Check (-not $script:baseline)
    $choices=@{schema=2;revision=1;displayName='Fixture owner';slug='fixture-brain';ocr=$false;folderSelection=@{mode='skip'};answerModel='built-in'}
    $script:SetupSavedChoices=$choices
    $script:SetupSavedState=@{arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create');
        choicesDigest=('b'*64);folderIdentity=$null}
    $env:BRAIN_SETUP_SESSION=$source
    $arguments=Get-FirstFilesProcessArguments 'setup' ''
    $position=[Array]::IndexOf($arguments,'--kit-options')
    Check ($position -ge 0)
    $payload=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($arguments[$position+1])) | ConvertFrom-Json
    Check ($payload.choices.ocr -is [bool] -and -not $payload.choices.ocr -and $payload.deferGoogle)
    Check ($payload.arguments.Count -eq 5 -and $payload.arguments[1] -ceq $script:Manifest)
}

if (-not $script:baseline) {
    . $helper
    $env:BRAIN_SETUP_SESSION=$source
    Case 'unverified Windows publisher cannot elevate' {
        Reset $true
        function Test-SetupPublisher { $false }
        function Confirm-SetupAction { $script:typed++; $true }
        Expect-Stop { Install-Node 6>$null } 'WINDOWS_NOT_READY'
        Check ($script:typed -eq 1 -and $script:native -eq 0 -and $script:launches -eq 0)
    }
    Case 'reviewed step observer anchors parse' {
        Check ((Get-VisualEngineScript (Join-Path $Root 'steps.ps1')) -is [scriptblock])
    }
    Case 'rebased start matches its pin and a changed copy is rejected' {
        $start=Join-Path $Root 'start.ps1'
        Check ((Get-VisualEngineScript $start) -is [scriptblock])
        $changed=Join-Path $Output 'start.ps1'
        Copy-Item -LiteralPath $start -Destination $changed
        [IO.File]::AppendAllText($changed,"# fixture drift")
        Expect-Stop { Get-VisualEngineScript $changed } 'VISUAL_ENGINE_SOURCE_CHANGED'
    }
    Case 'strict framing rejects duplicate keys and non-integer numbers' {
        Expect-Stop { ConvertFrom-SetupJson '{"v":2,"\u0076":2}' } 'SETUP_CONTROL_JSON_INVALID'
        Expect-Stop { ConvertFrom-SetupJson '{"v":2.0}' } 'SETUP_CONTROL_JSON_INVALID'
        Expect-Stop { ConvertFrom-SetupJson '{"v":2,"value":"\ud800"}' } 'SETUP_CONTROL_JSON_INVALID'
    }
    Case 'canonical Unicode and control escaping' {
        $obj=[ordered]@{z=$true;b=@($false,$null);a=([string][char]0x00E9+[char]1)}
        $expected='{"a":"'+[char]0x00E9+'\u0001","b":[false,null],"z":true}'
        Check ((ConvertTo-SetupCanonical $obj) -ceq $expected)
    }
    Case 'native wire only approves exactly correlated and acknowledged reply' {
        $null=Remove-Item Function:\Confirm-SetupAction
        . $helper
        $binding='f'*64

        Add-Type -ReferencedAssemblies @('System.dll','System.Core.dll','System.Web.Extensions.dll') -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Web.Script.Serialization;

public static class KitWireFixture {
    static Dictionary<string,object> Read(Stream pipe, JavaScriptSerializer json) {
        var reader = new BinaryReader(pipe, Encoding.UTF8, true);
        int count = reader.ReadInt32();
        if (count < 2 || count > 16384) throw new Exception("FIXTURE_FRAME");
        byte[] body = reader.ReadBytes(count);
        if (body.Length != count) throw new Exception("FIXTURE_EOF");
        return json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(body));
    }
    static void Send(Stream pipe, JavaScriptSerializer json, object message) {
        byte[] body = Encoding.UTF8.GetBytes(json.Serialize(message));
        var writer = new BinaryWriter(pipe, Encoding.UTF8, true);
        writer.Write(body.Length);
        writer.Write(body);
        writer.Flush();
    }
    public static Task<string> Serve(string name, string arm) {
        var pipe = new NamedPipeServerStream(name, PipeDirection.InOut);
        return Task.Run(() => {
            using (pipe) {
                pipe.WaitForConnection();
                var json = new JavaScriptSerializer();
                var hello = Read(pipe, json);
                if (!Equals(hello["type"], "hello") || !Equals(hello["producer"], "kit")) throw new Exception("FIXTURE_HELLO");
                string lease = new string('c', 32);
                Send(pipe, json, new { v=2, type="hello-ack", run=hello["run"], build=hello["build"], catalog=hello["catalog"], lease=lease, nextSeq=7 });
                var prompt = Read(pipe, json);
                if (!Equals(prompt["key"], "folder.include") || !Equals(prompt["seq"], 7)) throw new Exception("FIXTURE_PROMPT");
                if (arm == "eof") return "prompt";
                var reply = new Dictionary<string,object>(prompt);
                reply.Remove("context");
                reply["type"] = "reply";
                reply["action"] = arm == "decline" ? "decline" : "approve";
                reply["value"] = arm == "decline" ? null : (object)true;
                if (arm == "wrong-binding") reply["binding"] = new string('a', 64);
                Send(pipe, json, reply);
                var ack = Read(pipe, json);
                if (!Equals(ack["type"], "consumed") || !Equals(ack["request"], prompt["request"])) throw new Exception("FIXTURE_CONSUMED");
                if (arm == "approve" || arm == "decline") {
                    Send(pipe, json, new { v=2, type="lease-ready", run=prompt["run"], lease=lease, nextSeq=8 });
                }
                return "prompt:" + ack["outcome"];
            }
        });
    }
}
'@
        foreach ($arm in @('approve','decline','wrong-binding','eof','ack-loss')) {
            $env:BRAIN_SETUP_CONTROL_PIPE='kit-fixture-'+[Guid]::NewGuid().ToString('N')
            $server=[KitWireFixture]::Serve($env:BRAIN_SETUP_CONTROL_PIPE,$arm)
            try {
                $script:SetupWireFailed=$false
                $context=@{selectionId=('d'*32);includesSubfolders=$true}
                if ($arm -cin @('approve','decline')) {
                    $result=Confirm-SetupAction 'folder.include' $context 1 $binding
                    Check ($result -eq ($arm -ceq 'approve'))
                } else { Expect-Stop { Confirm-SetupAction 'folder.include' $context 1 $binding } 'SETUP_CONTROL_PAUSED' }
                Check ($server.Wait(5000))
                $expected=switch ($arm) {
                    'approve' {'prompt:accepted'} 'decline' {'prompt:declined'}
                    'wrong-binding' {'prompt:invalid'} 'ack-loss' {'prompt:accepted'} 'eof' {'prompt'}
                }
                Check ($server.Result -ceq $expected)
            } finally { Close-SetupControl }
        }
    }
    Case 'reparse folder is rejected before inclusion' {
        $junction=Join-Path $Output ('fixture-link-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Junction -Path $junction -Target $folder
        try { Expect-Stop { Assert-FirstFilesFolder $junction 6>$null } 'FIRST_FILES_FOLDER_TOO_BROAD' }
        finally { (Get-Item -LiteralPath $junction -Force).Delete() }
    }
    Case 'visual numbered Google invokes the same supplied connector once' {
        $script:calls=0
        $script:SetupSavedState=@{identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}}
        function Get-VisualGoogleClient { Join-Path $script:Run 'kit\google-desktop-client.json' }
        Save-Stage 'NUMBER-2-DONE.txt'
        function Invoke-InstallerKitOperation {
            param($Operation,$InputData)
            if ($Operation -ceq 'stage-status') { return @{status='pending'} }
            Check ($Operation -ceq 'google' -and $InputData.scopes -ceq 'drive,gmail,calendar' -and
                $InputData.clientPath.EndsWith('kit\google-desktop-client.json'))
            $script:calls++
            @{status='verified';scopes='drive,gmail,calendar'}
        }
        Invoke-NumberedStage 3 6>$null
        Check ($script:calls -eq 1 -and $script:Reached.Contains('google-approval'))
    }
    Case 'denied Google callback cannot save completion' {
        $script:Run=Join-Path $Output ('fixture-google-'+[Guid]::NewGuid().ToString('N'))
        $null=New-Item -ItemType Directory -Path $script:Run
        Save-Stage 'NUMBER-2-DONE.txt'
        $script:calls=0
        function Get-VisualGoogleClient { Join-Path $script:Run 'kit\google-desktop-client.json' }
        function Invoke-InstallerKitOperation {
            param($Operation,$InputData)
            if ($Operation -ceq 'google') { $script:calls++ }
            @{status='cancelled'}
        }
        Expect-Stop { Invoke-NumberedStage 3 6>$null } 'GOOGLE_CONNECT_FAILED'
        Check ($script:calls -eq 1 -and -not (Test-Path -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')))
    }
}
Write-Output "TOTAL pass=$script:pass fail=$script:fail"
if ($script:fail) { exit 1 }
