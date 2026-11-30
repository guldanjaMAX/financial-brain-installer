# Fakes only. The real C# onboarding, ConPTY owner and PS5.1 wire drive the joined kit functions.
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output,[switch]$PasskeyNow,[switch]$StageTwo,[switch]$PendingJourney)
$ErrorActionPreference='Stop'
if ($PendingJourney -and (-not $StageTwo -or $PasskeyNow)) { throw 'PENDING_JOURNEY_FIXTURE_MODE' }
$env:FIXTURE_PENDING_JOURNEY=if ($PendingJourney) { '1' } else { '0' }
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Root=(Resolve-Path -LiteralPath $Root).Path
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -Force -ItemType Directory -Path $Output
$source=Join-Path $Root 'source/setup-exe'
$engine=@'
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
try {
    . (Join-Path $env:FIXTURE_SOURCE 'visual-bridge.ps1')
    . (Join-Path $env:FIXTURE_SOURCE 'engine-observer.ps1')
    Assert-SetupControlLive
    . (Get-VisualEngineScript (Join-Path $env:FIXTURE_SOURCE 'engine/setup.ps1')) -FunctionsOnly
    $setup=(Get-Command Invoke-Setup).ScriptBlock
    function Read-Host { throw 'FIXTURE_CONSOLE_QUESTION' }
    function Pause { throw 'FIXTURE_CONSOLE_QUESTION' }
    function Show-YesNo { throw 'FIXTURE_NATIVE_QUESTION' }
    function Show-PasskeyChoice { throw 'FIXTURE_NATIVE_QUESTION' }
    function Select-SourceFolder { throw 'FIXTURE_NATIVE_PICKER' }
    function Start-Process { throw 'FIXTURE_EXTERNAL_PROCESS' }
    function Assert-Platform {}
    function Assert-SetupPins {}
    function Refresh-Path {}
    function Test-SetupPublisher { $true }
    function Get-NodeState { @{Ready=$true} }
    function Test-Git { $true }
    function Find-Claude { 'fixture-tool.exe' }
    function Ensure-ClaudeSignedIn {}
    function Get-ClientBundle { 'fixture-kit' }
    function Open-NumberOne {
        Invoke-FixtureNumbered
        if ($env:FIXTURE_STAGE_TWO -cne '1') {
            $null=Write-VisualEvent 'check' 'create'
            $null=Write-VisualEvent 'google' 'google'
            $null=Write-VisualEvent 'connect-claude' 'claude'
        }
    }
    function Invoke-FixtureNumbered {
        . (Get-VisualEngineScript (Join-Path $env:FIXTURE_KIT 'steps.ps1')) -StepsFunctionsOnly
        $script:Run=$env:BRAIN_SETUP_SESSION
        $script:Manifest=Join-Path $script:Run 'fixture.manifest.json'
        $script:Node=$env:FIXTURE_NODE
        $script:Brain=Join-Path $env:FIXTURE_VISUAL 'tests/fixtures/stage-two-product.mjs'
        $account='a'*32
        $script:FixtureIdentity='b'*64
        $state=Get-SetupReviewedChoices @{accountId=$account}
        $alternate=$env:FIXTURE_PASSKEY_NOW -ceq '1'
        if ($state.choices.displayName -cne 'Fixture owner' -or $state.choices.slug -cne 'fixture-short' -or
            $state.choices.ocr -isnot [bool] -or $state.choices.ocr -ne $alternate) { exit 12 }
        if ($alternate) {
            if ($state.choices.answerModel -cne 'paid-requested' -or $state.arguments.Count -ne 5) { exit 12 }
        } elseif ($state.choices.answerModel -cne 'built-in' -or $state.arguments.Count -ne 7 -or
            $state.arguments[6] -cne (Join-Path $env:BRAIN_SETUP_SESSION 'chosen-files')) { exit 12 }
        $script:SetupSavedState=$state
        $script:SetupSavedState.identity.manifestIdentity=$script:FixtureIdentity
        $script:FixtureTiming=0
        function Get-ReadinessSeconds { $script:FixtureTiming++; return $script:FixtureTiming }
        function Invoke-HealthCommand { return $true }
        if ($env:FIXTURE_STAGE_TWO -cne '1') {
            function Invoke-SmokeCommand { $script:SmokeRecorded=$true }
        }
        function Get-ProductPlan([string]$Intent) {
            if ($Intent -ceq 'first_brain') {
                return @{schema_version=5;mode='read_only_plan';manifest=@{exists=$false;record_state='not_created'};
                    routing=@{intent=$Intent;action='fresh_setup';status='fresh_setup_ready';issue_code=$null}}
            }
            return @{manifest=@{final_hostname='brain.example.invalid';final_hostname_invalid=$false;record_state='provisioned'}}
        }
        function Invoke-BrainCommand {}
        function Invoke-StageOneFixtureOperation([string]$Operation,$InputData) {
            switch -CaseSensitive ($Operation) {
                'stage-status' { return @{status='pending'} }
                'passkey-start' {
                    if (-not $alternate) { throw 'FIXTURE_DEFERRED_PASSKEY_INVOKED' }
                    $binding=Get-SetupBinding @{hostname='brain.example.invalid';accountId=$account;attempt=('8'*24)}
                    $null=Request-SetupAnswer 'passkey.start' @{hostname='brain.example.invalid';attempt=('8'*32)} 1 $binding
                    $returned=Open-SetupProvider ('9'*32) 'brain' $binding
                    if ($returned.result -cne 'verified') { throw 'FIXTURE_PASSKEY_RETURN' }
                    return @{status='verified';attempt=@{hostname='brain.example.invalid';accountId=$account;attempt='8'*24};
                        receipt=@{attempt='8'*24;rpId='brain.example.invalid';enrollment='verified';testSignIn='verified';
                        expiresAt=[DateTimeOffset]::UtcNow.AddMinutes(2).ToUnixTimeMilliseconds()}}
                }
                'model-status' { return @{status='pending'} }
                'model' {
                    if (-not $alternate) { throw 'FIXTURE_SKIPPED_MODEL_INVOKED' }
                    return @{status='configured';verified=$true;connectionRefreshRequired=$true}
                }
                'connection' {
                    $context=@{manifestIdentity=$script:FixtureIdentity;previewDigest=('c'*64);
                        summary=@(@{changeKind='replace';targetLabel='Fixture connection'})}
                    $digest=Get-SetupBinding $context
                    if (-not (Confirm-SetupAction 'connection.preview' $context 1 $digest) -or
                        -not (Confirm-SetupAction 'connection.replace' $context 1 $digest)) { throw 'FIXTURE_PREVIEW' }
                    return @{status='verified';manifestIdentity=$script:FixtureIdentity}
                }
                default { throw 'FIXTURE_PRODUCT_OPERATION' }
            }
        }
        $stageTwo=$env:FIXTURE_STAGE_TWO -ceq '1'
        if (-not $stageTwo) {
            Set-Item Function:Invoke-InstallerKitOperation (Get-Command Invoke-StageOneFixtureOperation).ScriptBlock
        }
        if ($stageTwo) {
            $script:SetupSavedChoices=$state.choices
            function Get-VisualGoogleClient { Join-Path $script:Run 'fixture-app.json' }
            [IO.File]::WriteAllText((Join-Path $script:Run 'START-READY.txt'),'Preparation completed; this is not setup or release acceptance.')
            Invoke-NumberedFlow 2 { param($number) Invoke-NumberedStage $number } { throw 'FIXTURE_OPEN_CONSOLE' }
        } else {
            $auth='d'*32
            $option='e'*32
            $accountContext=@{authAttempt=$auth;choices=@(@{id=$option;label='Fixture account';accountId=$account});page=1;totalPages=1}
            $accountReply=Request-SetupAnswer 'cloudflare.account' $accountContext 1 (Get-SetupBinding $accountContext)
            if ($accountReply.value -cne $option) { exit 13 }
            $operation=Open-SetupProvider ('f'*32) 'cloudflare' ('b'*64)
            if ($operation.result -cne 'verified') { exit 18 }
            $paid=@{accountId=$account;label='Fixture account';authAttempt=$auth;costRevision=(Get-SetupScopeDigest 'cost')}
            if (-not (Confirm-SetupAction 'cloudflare.paid' $paid 1 (Get-SetupBinding $paid) 'paid')) { exit 14 }
            $creation=@{accountId=$account;choicesDigest=$state.choicesDigest;scopeDigest=(Get-SetupScopeDigest 'choices')}
            if (-not (Confirm-SetupAction 'creation.approve' $creation 1 (Get-SetupBinding $creation))) { exit 15 }
            Finish-Creation
            Invoke-VisualConnectionStep
        }
        $expected=if ($alternate) { 'done' } else { 'later' }
        if ((Get-PasskeyState $script:Run) -cne $expected -or
            -not (Test-Path (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt')) -or
            -not (Test-Path (Join-Path $script:Run 'SMOKE-DONE.txt'))) { exit 16 }
    }
    Confirm-WindowsReady 'node' 'fixture-installer.msi'
    & $setup
    Write-SetupStatus 'setup' 'verified' 'none' ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    exit 0
} catch {
    [IO.File]::WriteAllText((Join-Path $env:BRAIN_SETUP_SESSION 'probe-error.txt'),$_.Exception.Message)
    exit 17
}
'@
$fixture=Join-Path $Output 'engine-fixture.ps1'
[IO.File]::WriteAllText($fixture,$engine,[Text.UTF8Encoding]::new($false))
Copy-Item -LiteralPath (Join-Path $Root 'ui') -Destination $Output -Recurse -Force
Copy-Item -LiteralPath (Join-Path $source 'engine-hooks.json') -Destination $Output
$harness=@'
using System;
using System.Collections.Generic;
using System.Collections;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class JoinFixture
{
    private static int count;
    private static readonly List<object> frames = new List<object>();
    private sealed class FixtureProviderWindow : IProviderWindow
    {
        internal Action Cancel;
        internal int CallbackOpens, VerifiedReturns;
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken token)
        {
            if (uri == null && capability.Provider == "cloudflare") {
                if (++CallbackOpens == 1) Task.Delay(150).ContinueWith(_ => Cancel());
                return Task.FromResult(0);
            }
            if (!new[] { "provider.example.invalid", "brain.example.invalid", "accounts.google.com", "dash.cloudflare.com" }.Contains(uri.Host))
                throw new InvalidOperationException("fixture-provider");
            return Task.FromResult(0);
        }
        public void Finish(bool verified) { if (verified) VerifiedReturns++; }
    }
    private static void Check(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException(name);
        count++;
        Console.WriteLine("PASS " + name);
    }
    private static void Record(object frame) { lock (frames) frames.Add(frame); }
    private static PromptReply Reply(PromptRequest prompt, string action, object value)
    {
        var reply = new Dictionary<string, object>(prompt.Frame);
        reply.Remove("context");
        reply["type"] = "reply";
        reply["action"] = action;
        reply["value"] = value;
        return new PromptReply(reply);
    }
    internal static int Main(string[] args)
    {
        try {
            var visual = args[0];
            var output = args[1];
            var alternate = args[3] == "now";
            var stageTwo = args.Length > 4;
            var contractPath = Path.Combine(visual, "contracts");
            var catalog = ControlJson.Parse(File.ReadAllText(Path.Combine(contractPath, "setup-catalog-v2.json")));
            var wire = ControlJson.Parse(File.ReadAllText(Path.Combine(contractPath, "setup-control-v2.json")));
            var flow = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(visual, "ui", "flow.json")));
            string catalogHash;
            using (var digest = System.Security.Cryptography.SHA256.Create())
                catalogHash = ControlJson.Hex(digest.ComputeHash(File.ReadAllBytes(Path.Combine(contractPath, "setup-catalog-v2.json"))));
            var declined = new SetupOnboarding("fixture-build", catalogHash);
            PromptRequest denied = null;
            declined.Open(frame => {
                var shape = (Dictionary<string, object>)frame;
                if ((string)shape["type"] == "prompt") denied = new PromptRequest(shape);
            });
            Check(!declined.Submit(Reply(denied, "decline", null), _ => {}) && !declined.CanPickFolder && !declined.Approved,
                "welcome-decline-never-allows-launch");
            var owner = new SetupOnboarding("fixture-build", catalogHash);
            PromptRequest pending = null;
            Action<object> send = frame => {
                Record(frame);
                var shape = frame as Dictionary<string, object>;
                if (shape != null && (string)shape["type"] == "prompt") pending = new PromptRequest(shape);
            };
            Record(owner.Boot(flow, catalog, wire));
            Record(new { type = "ui-ready", uiVersion = "2", catalog = catalogHash });
            owner.Open(send);
            var welcome = Reply(pending, "approve", true);
            Record(welcome.Frame);
            Check(!owner.Submit(welcome, send) && owner.CanPickFolder, "welcome-opens-choices-without-starting-engine");
            FolderSelection selected = null;
            if (!alternate) {
                var directory = Directory.CreateDirectory(Path.Combine(output, "chosen-files")).FullName;
                selected = FolderSelection.Select(directory, 1);
                var request = Guid.NewGuid().ToString("N");
                Record(new { type = "folder-select", request = request, revision = 1 });
                Record(new { type = "folder-result", run = owner.Run, request = request, revision = 1,
                    selectionId = selected.Id, label = selected.Label, outcome = "selected" });
            }
            var choices = ControlJson.Obj("schema", 2, "revision", 1, "displayName", "Fixture owner",
                "slug", "fixture-short", "ocr", alternate, "answerModel", alternate ? "paid-requested" : "built-in",
                "folderSelection", alternate ? ControlJson.Obj("mode", "skip") :
                    ControlJson.Obj("mode", "selected", "selectionId", selected.Id));
            Record(ControlJson.Obj("type", "collect", "revision", 1, "choices", choices));
            owner.Collect(choices, selected, send);
            Check(!owner.Submit(welcome, send) && !owner.Approved, "stale-approval-cannot-start-engine");
            var review = Reply(pending, "approve", true);
            Record(review.Frame);
            Check(owner.Submit(review, send) && owner.NextSequence == 3, "review-approves-exact-choices-and-allocates-next-sequence");
            var environment = owner.EngineEnvironment();
            environment["BRAIN_SETUP_SESSION"] = output;
            environment["BRAIN_NO_WRANGLER_LOGIN"] = "1";
            environment["FIXTURE_PASSKEY_NOW"] = alternate ? "1" : "0";
            environment["FIXTURE_SOURCE"] = Path.Combine(visual, "source", "setup-exe");
            environment["FIXTURE_KIT"] = Path.Combine(visual, "tests", "fixtures", "engine");
            environment["FIXTURE_VISUAL"] = visual;
            environment["FIXTURE_STAGE_TWO"] = stageTwo ? "1" : "0";
            bool pendingJourney = Environment.GetEnvironmentVariable("FIXTURE_PENDING_JOURNEY") == "1";
            environment["FIXTURE_PENDING_JOURNEY"] = pendingJourney ? "1" : "0";
            if (stageTwo) environment["FIXTURE_NODE"] = args[4];
            var providerWindow = new FixtureProviderWindow();
            var surface = new ProviderSurface(providerWindow, () => DateTimeOffset.UtcNow);
            providerWindow.Cancel = surface.Cancel;
            var operation = new String('f', 32);
            if (!stageTwo) surface.Register(new ProviderCapability(operation, "cloudflare", new String('b', 64), "browser",
                new Uri("https://provider.example.invalid/"), null, DateTimeOffset.UtcNow.AddMinutes(1),
                (requestFrame, token) => Task.FromResult(new VerifiedOperationResult(requestFrame, "verified", "none")), "plan"));
            if (alternate && !stageTwo) {
                string passkeyBinding = ControlJson.Binding(ControlJson.Obj("hostname", "brain.example.invalid",
                    "accountId", new String('a', 32), "attempt", new String('8', 24)));
                surface.Register(new ProviderCapability(new String('9', 32), "brain", passkeyBinding, "browser",
                    new Uri("https://provider.example.invalid/"), null, DateTimeOffset.UtcNow.AddMinutes(1),
                    (requestFrame, token) => Task.FromResult(new VerifiedOperationResult(requestFrame, "verified", "none"))));
            }
            surface.Opening += requested => {
                var view = surface.CurrentView(requested);
                Record(new { type = "operations", run = owner.Run, allowedOperations = new[] {
                    new { operation = requested.Operation, view = view, provider = requested.Provider, mode = requested.Mode }
                } });
                if (view == "plan" || view == "google" || view == "cloudflare") {
                    Record(new { type = "view", run = owner.Run, key = view + "-open", workTick = 1 });
                    Record(new { type = "provider-open", operation = requested.Operation });
                }
                Record(requested.Frame);
                if (!surface.Authorize(requested.Operation)) throw new InvalidOperationException("fixture-authorization");
                if (requested.Operation == operation || !stageTwo)
                    surface.NavigateAsync(requested, "https://provider.example.invalid/").GetAwaiter().GetResult();
            };
            using (var broker = new SetupBroker(owner.Run, "fixture-build", catalogHash,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), surface, owner.NextSequence)) {
                environment["BRAIN_SETUP_CONTROL_PIPE"] = broker.PipeName;
                if (stageTwo) environment["BRAIN_SETUP_PROVIDER_PIPE"] = broker.NavigationPipeName;
                broker.OperationAllowed = surface.CanOpen;
                broker.ControlChanged += frame => {
                    Record(frame);
                    var record = (Dictionary<string, object>)frame;
                    if (record["type"].Equals("answer-preview")) {
                        if (pending == null || pending.Key != "answer.check") throw new InvalidOperationException("fixture-answer");
                        var reply = Reply(pending, "matched", true);
                        Record(reply.Frame);
                        if (!broker.Submit(reply)) throw new InvalidOperationException("fixture-answer-match");
                    }
                };
                var keys = new List<string>();
                broker.Prompt += prompt => {
                    keys.Add(prompt.Key);
                    Record(prompt.Frame);
                    PromptReply reply;
                    switch (prompt.Key) {
                        case "cloudflare.account":
                            if (stageTwo && ((IList)prompt.Context["choices"]).Count > 1) {
                                reply = Reply(prompt, "switch", null); break;
                            }
                            var selectedAccount = ControlJson.Object(((IList)prompt.Context["choices"])[0]);
                            reply = Reply(prompt, "submit", selectedAccount["id"]); break;
                        case "cloudflare.paid":
                            if (stageTwo) {
                                string request = (string)prompt.Frame["request"];
                                var plans = broker.CloudflareUpgrade(request);
                                Check(plans.AbsoluteUri == "https://dash.cloudflare.com/?to=/" + (string)prompt.Context["accountId"] + "/workers/plans" &&
                                    broker.CloudflareUpgrade(new String('0', 32)) == null, "upgrade-binds-exact-account-and-current-prompt");
                                Record(new { type = "cloudflare-upgrade", request = request });
                            }
                            reply = Reply(prompt, "paid", true); break;
                        case "passkey.choice": reply = Reply(prompt, alternate ? "open" : "later", null); break;
                        case "passkey.start": reply = Reply(prompt, "open", null); break;
                        case "answer.check": pending = prompt; return;
                        default: reply = Reply(prompt, "approve", true); break;
                    }
                    Record(reply.Frame);
                    if (!broker.Submit(reply)) throw new InvalidOperationException("fixture-reply");
                };
                broker.Start();
                var terminalText = new StringBuilder();
                var hidden = EngineSession.Start(new EngineLaunch {
                    ScriptPath = args[2], WorkingDirectory = output, Environment = environment, RegisterKit = broker.RegisterKit,
                    Pause = () => broker.Pause("control-lost"), TerminalLost = () => broker.Pause("control-lost"),
                    ObserveTerminal = (terminal, chunk) => { if (stageTwo) terminalText.Append(chunk); }
                });
                if (!hidden.DisposeAfterDrain().Wait(TimeSpan.FromSeconds(25))) {
                    hidden.RequestPause();
                    throw new TimeoutException("fixture-engine");
                }
                Check(hidden.HasExited && hidden.ExitCode == 0 && broker.Completed, "one-hidden-conpty-engine-verifies-and-exits");
                if (stageTwo) {
                    var controlsOnly = Regex.Replace(terminalText.ToString(),
                        @"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)", "");
                    Check(String.IsNullOrWhiteSpace(controlsOnly.Replace("\0", "")), "zero-printable-console-output");
                }
                string expected = "windows.ready,cloudflare.account," + (stageTwo ? "cloudflare.account," : "") +
                    "cloudflare.paid,creation.approve,smoke.approve,host.approve,passkey.choice" +
                    (alternate ? ",passkey.start" : "") + ",connection.preview,connection.replace" +
                    (stageTwo ? ",source.review" + (pendingJourney ? "" : ",answer.check") : "");
                Check(String.Join(",", keys) == expected, "all-engine-questions-correlated-without-console-or-native-question");
            }
            Check(File.Exists(Path.Combine(output, "PASSKEY-DONE.txt")) == alternate &&
                File.Exists(Path.Combine(output, "PASSKEY-LATER.txt")) == !alternate,
                alternate ? "passkey-now-requires-attempt-bound-enrollment-and-test-sign-in" : "passkey-later-keeps-completion-pending");
            Check(Directory.GetFiles(output, "*.reply.json").Length == 0, "zero-disk-replies");
            if (stageTwo) {
                var projected = frames.OfType<Dictionary<string, object>>().ToArray();
                Check(providerWindow.CallbackOpens == 5 && providerWindow.VerifiedReturns == (alternate ? 4 : 3),
                    "only-verified-callbacks-request-return");
                Check(projected.Any(frame => frame["type"].Equals("operation-result") && frame["reason"].Equals("callback-port-in-use")) &&
                    projected.Any(frame => frame["type"].Equals("operation-result") && frame["reason"].Equals("timed-out")) &&
                    projected.Any(frame => frame["type"].Equals("operation-result") && frame["reason"].Equals("cancelled")),
                    "callback-conflict-timeout-and-cancel-retry-within-setup");
                if (pendingJourney) {
                    var finish = projected.Single(frame => frame["type"].Equals("installation-finish"));
                    Check(finish["answerReceipt"] == null && finish["files"].Equals("loading") &&
                        finish["connection"].Equals("verified") &&
                        !projected.Any(frame => frame["type"].Equals("finish-ready")),
                        "pending-first-files-and-answer-reach-native-finish-without-false-proof");
                } else {
                    Check(projected.Count(frame => frame["type"].Equals("finish-ready")) == 1, "one-finish-after-checked-answer-and-reopen");
                }
                Check(projected.Count(frame => frame["type"].Equals("operation-open") &&
                    frame["provider"].Equals("google")) == 1, "one-numbered-google-authorization");
                Check(projected.All(frame => !frame.ContainsKey("uri")), "provider-navigation-never-enters-page-frames");
            }
            File.WriteAllText(Path.Combine(output, "page-frames.json"), new JavaScriptSerializer().Serialize(frames));
            Console.WriteLine("SUMMARY " + count + "/" + count + " stage one fixture checks passed");
            return 0;
        } catch (Exception error) {
            Console.WriteLine("FAIL " + error.Message);
            foreach (var frame in frames.OfType<Dictionary<string, object>>().Take(30)) {
                Console.WriteLine(String.Join(" ", new[] { "type", "key", "result", "reason" }.Where(frame.ContainsKey)
                    .Select(key => Convert.ToString(frame[key]))));
            }
            return 1;
        }
    }
}
'@
$sourceFile=Join-Path $Output 'stage-one-fixture.cs'
$exe=Join-Path $Output 'stage-one-fixture.exe'
[IO.File]::WriteAllText($sourceFile,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$files=@('SetupOnboarding.cs','SetupBroker.cs','ProviderSurface.cs','ConPtyEngine.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=$null
& $csc /nologo /target:exe /platform:x64 "/out:$exe" /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll $sourceFile @files
if ($global:LASTEXITCODE -ne 0) { exit 1 }
$global:LASTEXITCODE=$null
$arm=if ($PasskeyNow) { 'now' } else { 'later' }
$fixtureArguments=@($Root,$Output,$fixture,$arm)
if ($StageTwo) { $fixtureArguments+=@((Get-Command node.exe -CommandType Application).Source) }
& $exe @fixtureArguments
exit $global:LASTEXITCODE
