param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path (Resolve-Path $Root).Path 'source/setup-exe'
if (!(Test-Path -LiteralPath (Join-Path $source 'SetupBroker.cs'))) {
    'FAIL TARGET: same-user control broker'
    exit 1
}
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Force -Path $Output
$vectorPath=Join-Path $Root 'contracts/vectors.json'
if ($env:BRAIN_SETUP_TEST_VECTORS) { $vectorPath=$env:BRAIN_SETUP_TEST_VECTORS }
$vectorPath=(Resolve-Path -LiteralPath $vectorPath).Path
$harness=@'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

internal static class ControlHarness
{
    private const string Build = "fixture-build";
    private static readonly string Run = new string('1',32), Catalog = new string('2',64), Binding = new string('3',64);
    private static readonly string Request = new string('4',32);
    private static int failed;

    private static void Check(string name, bool value)
    {
        if (!value) failed++;
        Console.WriteLine((value ? "PASS " : "FAIL ") + name);
    }
    private static SetupBroker Broker(ProviderSurface surface = null)
    {
        return new SetupBroker(Run, Build, Catalog, () => 10000, surface);
    }
    private static NamedPipeClientStream Connect(string name)
    {
        var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        pipe.Connect(2500);
        return pipe;
    }
    private static Dictionary<string,object> Read(NamedPipeClientStream pipe)
    {
        using (var timeout = new CancellationTokenSource(2500))
        using (timeout.Token.Register(pipe.Dispose)) return ControlFrame.Read(pipe, timeout.Token).GetAwaiter().GetResult();
    }
    private static void Write(NamedPipeClientStream pipe, Dictionary<string,object> frame)
    {
        using (var timeout = new CancellationTokenSource(2500))
        using (timeout.Token.Register(pipe.Dispose)) ControlFrame.Write(pipe, frame, timeout.Token).GetAwaiter().GetResult();
    }
    private static Dictionary<string,object> Hello(string run, string role)
    {
        return ControlJson.Obj("v", 2, "type", "hello", "run", run, "build", Build, "catalog", Catalog, "producer", role);
    }
    private static string Handshake(NamedPipeClientStream pipe, string role = "kit", long expected = 1)
    {
        Write(pipe, Hello(Run, role));
        var ack = Read(pipe);
        if (!Object.Equals(ack["type"], "hello-ack") || !ControlJson.Integer(ack["nextSeq"], expected, expected))
            throw new InvalidOperationException("FIXTURE_HELLO");
        return (string)ack["lease"];
    }
    private static bool Denied(string pipeName, string run, string role)
    {
        using (var client = Connect(pipeName)) {
            try { Write(client, Hello(run, role)); Read(client); return false; }
            catch (IOException) { return true; }
            catch (ObjectDisposedException) { return false; }
        }
    }
    private static Dictionary<string,object> Prompt(string lease, string key = "setup.ocr", string request = null, long seq = 1)
    {
        return ControlJson.Obj("v", 2, "type", "prompt", "run", Run, "lease", lease, "seq", seq, "request", request ?? Request,
            "key", key, "revision", 1, "binding", Binding, "context", ControlJson.Obj("costRevision", Binding));
    }
    private static PromptReply Reply(string lease, string key = "setup.ocr", string binding = null, string run = null, object value = null)
    {
        return new PromptReply(ControlJson.Obj("v", 2, "type", "reply", "run", run ?? Run, "lease", lease, "seq", 1, "request", Request,
            "key", key, "revision", 1, "binding", binding ?? Binding, "action", "submit", "value", value ?? false));
    }
    private static void Consume(NamedPipeClientStream client, string lease, string outcome = "accepted")
    {
        Write(client, ControlJson.Obj("v", 2, "type", "consumed", "run", Run, "lease", lease, "seq", 1, "request", Request, "outcome", outcome));
    }
    private static bool Closed(NamedPipeClientStream client)
    {
        try { Read(client); return false; }
        catch (IOException) { return true; }
        catch (ObjectDisposedException) { return false; }
    }
    private static ProcessIdentity Identity() { return ProcessIdentity.Read(Process.GetCurrentProcess().Id); }
    private static Process Child(params string[] args)
    {
        string exe = typeof(ControlHarness).Assembly.Location;
        return Process.Start(new ProcessStartInfo(exe, String.Join(" ", args)) { UseShellExecute = false, CreateNoWindow = true });
    }
    private static void VerifiedPipe(string scratch)
    {
        using (var broker = Broker())
        using (var prompt = new ManualResetEvent(false))
        using (var consumed = new ManualResetEvent(false))
        using (var paused = new ManualResetEvent(false)) {
            int prompts = 0, acks = 0;
            broker.Prompt += item => { Interlocked.Increment(ref prompts); prompt.Set(); };
            broker.PromptConsumed += () => { Interlocked.Increment(ref acks); consumed.Set(); };
            broker.Paused += reason => paused.Set();
            broker.Start();
            Check("unregistered_same_user_peer_denied", Denied(broker.PipeName, Run, "kit"));
            broker.RegisterKit(Identity());
            Check("registered_pid_wrong_session_denied", Denied(broker.PipeName, new string('8',32), "kit"));
            Check("registered_pid_forged_role_denied", Denied(broker.PipeName, Run, "cli"));
            using (var impostor = Child("deny", broker.PipeName)) {
                Check("different_real_pid_wrong_producer_denied", impostor.WaitForExit(4500) && impostor.ExitCode == 0);
            }
            using (var client = Connect(broker.PipeName)) {
                string lease = Handshake(client);
                Check("verified_pid_and_creation_time_receives_lease", ControlJson.Id(lease));
                Write(client, Prompt(lease));
                bool visible = prompt.WaitOne(2500);
                Check("prompt_one_pending", visible && prompts == 1);
                Write(client, ControlJson.Obj("v", 2, "type", "heartbeat", "run", Run, "lease", lease, "tick", 5));
                Write(client, ControlJson.Obj("v", 2, "type", "status", "run", Run, "lease", lease, "operation", "choices",
                    "state", "waiting", "reason", "awaiting-input", "workTick", 6));
                bool statusReached = SpinWait.SpinUntil(() => broker.LatestStatus() != null, 2500);
                Check("changed_binding_rejected", !broker.Submit(Reply(lease, binding: Catalog)));
                Check("changed_key_rejected", !broker.Submit(Reply(lease, key: "setup.name")));
                Check("wrong_run_reply_rejected", !broker.Submit(Reply(lease, run: Catalog.Substring(0, 32))));
                Check("explicit_false_once_no_default", broker.Submit(Reply(lease)) && !broker.Submit(Reply(lease)) &&
                    Object.Equals(Read(client)["value"], false));
                Check("status_preserves_pending_and_no_early_ack", statusReached && prompts == 1 && acks == 0 &&
                    broker.LatestStatus() != null && Object.Equals(broker.LatestStatus()["state"], "waiting"));
                Consume(client, lease);
                var grant = Read(client);
                Check("consumed_grants_one_sequence", Object.Equals(grant["type"], "lease-ready") &&
                    ControlJson.Integer(grant["nextSeq"], 2, 2) && consumed.WaitOne(2500) && acks == 1);
                Write(client, Prompt(lease, request: Request, seq: 2));
                Check("replayed_request_rejected", Closed(client) && paused.WaitOne(2500) && prompts == 1 && acks == 1);
            }
        }
    }

    private static void NegativeFrame(string name, Action<NamedPipeClientStream,string> send, bool visibleBefore)
    {
        using (var broker = Broker())
        using (var ready = new ManualResetEvent(false))
        using (var paused = new ManualResetEvent(false)) {
            int shown = 0, accepted = 0;
            broker.Prompt += item => { Interlocked.Increment(ref shown); ready.Set(); };
            broker.PromptConsumed += () => Interlocked.Increment(ref accepted);
            broker.Paused += reason => paused.Set();
            broker.RegisterKit(Identity());
            broker.Start();
            using (var client = Connect(broker.PipeName)) {
                string lease = Handshake(client);
                if (visibleBefore) {
                    Write(client, Prompt(lease));
                    if (!ready.WaitOne(2500)) throw new InvalidOperationException("FIXTURE_PROMPT");
                }
                send(client, lease);
                Check(name, Closed(client) && paused.WaitOne(2500) && shown == (visibleBefore ? 1 : 0) && accepted == 0);
            }
        }
    }
    private static void HostLoss()
    {
        using (var broker = Broker())
        using (var shown = new ManualResetEvent(false)) {
            broker.Prompt += question => shown.Set();
            broker.RegisterKit(Identity());
            broker.Start();
            using (var client = Connect(broker.PipeName)) {
                string lease = Handshake(client);
                Write(client, Prompt(lease));
                bool pending = shown.WaitOne(2500);
                broker.Pause("active-close");
                Check("ui_loss_zero_reply_and_retired_lease", pending && Closed(client) && !broker.Submit(Reply(lease)));
            }
        }
        using (var bytes = new MemoryStream()) {
            var terminal = new EngineTerminal(bytes, (source, line) => { });
            terminal.Pause();
            try { terminal.SendReviewedInput("\r"); Check("pause_writes_no_enter", false); }
            catch (InvalidOperationException) { Check("pause_writes_no_enter", bytes.Length == 0); }
        }
    }
    private static void Raw(NamedPipeClientStream client, string text)
    {
        byte[] bytes = ControlJson.Utf8.GetBytes(text);
        byte[] size = BitConverter.GetBytes(bytes.Length);
        client.Write(size, 0, size.Length);
        client.Write(bytes, 0, bytes.Length);
        client.Flush();
    }
    private static byte[] Unhex(string value)
    {
        byte[] bytes = new byte[value.Length / 2];
        for (int index = 0; index < bytes.Length; index++) bytes[index] = Convert.ToByte(value.Substring(index * 2, 2), 16);
        return bytes;
    }
    private static void Vectors(string path)
    {
        var vectors = ControlJson.Parse(File.ReadAllText(path), 65536);
        foreach (Dictionary<string,object> v in (IList)vectors["bindings"]) {
            byte[] result = ControlJson.Bytes(v["input"]);
            Check("vector_binding_" + v["id"], ControlJson.Utf8.GetString(result) == (string)v["canonical"] &&
                ControlJson.Hex(result) == (string)v["utf8Hex"] && ControlJson.Binding(v["input"]) == (string)v["sha256"]);
        }
        foreach (Dictionary<string,object> v in (IList)vectors["frames"]) {
            using (var stream = new MemoryStream(Unhex((string)v["frameHex"]))) {
                var actual = ControlFrame.Read(stream, CancellationToken.None).GetAwaiter().GetResult();
                Check("vector_frame_" + v["id"], stream.Position == stream.Length && ControlJson.Same(actual, v["message"]));
            }
        }
        foreach (Dictionary<string,object> v in (IList)vectors["rejectedFrames"]) {
            bool denied = false;
            using (var stream = new MemoryStream(Unhex((string)v["frameHex"]))) {
                try { ControlFrame.Read(stream, CancellationToken.None).GetAwaiter().GetResult(); denied = stream.Position != stream.Length; }
                catch (Exception e) { denied = e is InvalidDataException || e is EndOfStreamException || e is System.Text.DecoderFallbackException; }
            }
            Check("vector_reject_" + v["id"], denied);
        }
    }

private sealed class FakeWindow : IProviderWindow
    {
        internal int Opens, Restores, Requests, Flashes, Finishes;
        internal readonly SetupForeground Foreground;
        internal FakeWindow(bool canFocus) {
            Foreground = new SetupForeground(() => Restores++, () => { Requests++; return canFocus; }, () => Flashes++);
        }
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken cancellation) {
            Opens++;
            return Task.FromResult(true);
        }
        public void Finish(bool verified) {
            Finishes++;
            if (verified) { Foreground.AfterVerified(); Foreground.AfterVerified(); }
        }
    }
    private static ProviderOperation Operation {
        get {
            return new ProviderOperation(ControlJson.Obj("v", 2, "type", "operation-open", "run", Run, "lease", new string('5',32),
                "seq", 1, "request", Request, "operation", new string('6',32), "provider", "google", "binding", Binding, "mode", "browser"));
        }
    }
    private static void Provider(string result, bool allowFocus, bool misbound = false)
    {
        var window = new FakeWindow(allowFocus);
        var clock = DateTimeOffset.UtcNow;
        var surface = new ProviderSurface(window, () => clock);
        var request = Operation;
        var proof = new TaskCompletionSource<VerifiedOperationResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        int checks = 0;
        surface.Register(new ProviderCapability(request.Operation, "google", request.Binding, "browser",
            new Uri("https://provider.example.invalid/"), null, clock.AddSeconds(result == "expired" ? -1 : 5),
            (item, token) => { Interlocked.Increment(ref checks); return proof.Task; }));
        Check("provider_gate_" + result + (misbound ? "_misbound" : ""), surface.CanOpen(request));
        var task = surface.OpenAsync(request);
        if (result != "expired") {
            var opening = surface.NavigateAsync(request, "https://provider.example.invalid/consent");
            if (!opening.IsCompleted && window.Opens == 0 && surface.Authorize(request.Operation)) opening.GetAwaiter().GetResult();
            else throw new InvalidOperationException("FIXTURE_OPEN");
            SpinWait.SpinUntil(() => checks == 1, 2500);
            if (result == "verified" && !misbound) Check("navigation_close_title_no_authority", !task.IsCompleted && window.Opens == 1 && checks == 1);
            if (result == "cancelled") surface.Cancel();
            else if (misbound) {
                var changed = Operation;
                changed.Frame["binding"] = Catalog;
                proof.SetResult(new VerifiedOperationResult(changed, "verified", "none"));
            } else proof.SetResult(new VerifiedOperationResult(request, result, result == "verified" ? "none" : "failed"));
        }
        if (!task.Wait(3000)) throw new InvalidOperationException("FIXTURE_PROVIDER_TIMEOUT");
        var actual = task.Result;
        Check("provider_result_" + result + (misbound ? "_misbound" : ""), actual.Result == (misbound ? "failed" : result) &&
            actual.Matches(request) && window.Finishes == 1 && (result != "expired" ? window.Opens == 1 && checks == 1 : checks == 0 && window.Opens == 0));
        if (result == "verified" && !misbound) Check("foreground_denied_restores_once_and_flashes", window.Restores == 1 && window.Requests == 1 && window.Flashes == 1);
        else Check("unverified_does_not_request_foreground_" + result + (misbound ? "_misbound" : ""), window.Requests == 0 && window.Flashes == 0);
    }

    private static void ProviderPipe()
    {
        var window = new FakeWindow(true);
        var clock = DateTimeOffset.UtcNow;
        var surface = new ProviderSurface(window, () => clock);
        var request = Operation;
        surface.Register(new ProviderCapability(request.Operation, "google", request.Binding, "browser",
            new Uri("https://provider.example.invalid/"), null, clock.AddSeconds(8),
            (item, token) => Task.FromResult(new VerifiedOperationResult(item, "verified", "none"))));
        using (var broker = Broker(surface))
        using (var pending = new ManualResetEvent(false)) {
            broker.OperationAllowed = surface.CanOpen;
            surface.Opening += item => pending.Set();
            broker.RegisterKit(Identity());
            broker.Start();
            using (var client = Connect(broker.PipeName)) {
                string lease = Handshake(client);
                request.Frame["lease"] = lease;
                Write(client, request.Frame);
                bool openReached = pending.WaitOne(2500);
                Check("provider_operation_reserved_on_real_control_pipe", openReached && window.Opens == 0);
                if (!openReached) return;
                using (var fakePeer = Connect(broker.NavigationPipeName)) {
                    Check("private_navigation_rejects_unregistered_pid", Closed(fakePeer) && window.Opens == 0);
                }
                string eventName = @"Local\setup-nav-" + Guid.NewGuid().ToString("N");
                using (var begin = new EventWaitHandle(false, EventResetMode.ManualReset, eventName))
                using (var child = Child("navigate", broker.NavigationPipeName, eventName, request.Operation)) {
                    try {
                        broker.RegisterNavigationPeer(ProcessIdentity.Read(child.Id));
                        bool approved = surface.Authorize(request.Operation);
                        begin.Set();
                        Check("registered_navigation_peer_receives_only_open_ack", approved && child.WaitForExit(4500) && child.ExitCode == 0);
                        var result = Read(client);
                        Check("control_pipe_returns_correlated_result_without_uri", Object.Equals(result["result"], "verified") &&
                            Object.Equals(result["request"], Request) && Object.Equals(result["binding"], Binding) && !result.ContainsKey("uri"));
                        Consume(client, lease);
                        var next = Read(client);
                        Check("provider_consumed_advances_once", ControlJson.Integer(next["nextSeq"], 2, 2) && window.Opens == 1 &&
                            window.Restores == 1 && window.Requests == 1 && window.Flashes == 0);
                    } finally { if (!child.HasExited) child.Kill(); }
                }
            }
        }
    }

    private static void Recovery()
    {
        using (var broker = Broker())
        using (var paused = new ManualResetEvent(false)) {
            string reason = null;
            broker.Paused += value => { reason = value; paused.Set(); };
            broker.RegisterKit(Identity());
            broker.Start();
            Check("unconnected_producer_hits_real_negotiation_deadline", paused.WaitOne(11500) && reason == "startup-timeout");
        }
        foreach (string reason in new[] { "startup-timeout", "runtime-missing", "malformed-message", "sdk-load-failed", "normal-user-required" }) {
            var owner = new HostOwnership();
            Check("recovery_" + reason, owner.Recover() && !owner.TryStart(true, true) && owner.AllowClose() &&
                NativeRecovery.Instruction(reason).Length > 30);
        }
        var real = new HostOwnership();
        Check("ready_zero_unreviewed_zero_preflight_failed_zero", !real.TryStart(true, true) && real.Ready() &&
            !real.TryStart(false, true) && !real.TryStart(true, false));
        Check("reviewed_starts_exactly_once", real.TryStart(true, true) && !real.TryStart(true, true));
        Check("active_close_holds_engine_and_disallows_second_start", !real.AllowClose() && real.Active && !real.TryStart(true, true));
        real.Exited();
        Check("child_exit_releases_close_and_still_disallows_second_start", real.AllowClose() && !real.TryStart(true, true));
    }

    private static void Handoff()
    {
        using (var broker = Broker()) {
            // Use separate event handles so the real child cannot send hello before host registration.
            string beginName = @"Local\setup-handoff-" + Guid.NewGuid().ToString("N");
            string endName = @"Local\setup-handoff-" + Guid.NewGuid().ToString("N");
            string ackName = @"Local\setup-handoff-" + Guid.NewGuid().ToString("N");
            using (var begin = new EventWaitHandle(false, EventResetMode.ManualReset, beginName))
            using (var end = new EventWaitHandle(false, EventResetMode.ManualReset, endName))
            using (var ack = new EventWaitHandle(false, EventResetMode.ManualReset, ackName)) {
                var parent = Identity();
                broker.RegisterKit(parent);
                broker.Start();
                using (var kit = Connect(broker.PipeName)) {
                    string firstLease = Handshake(kit);
                    using (var child = Child("handoff", broker.PipeName, beginName, endName, ackName)) {
                        try {
                            broker.RegisterHandoff(ProcessIdentity.Read(child.Id), "cli");
                            begin.Set();
                            bool accepted = ack.WaitOne(3000);
                            Check("registered_child_ancestry_handoff", accepted && Closed(kit));
                            broker.ReturnLease(parent);
                            using (var returned = Connect(broker.PipeName)) {
                                string reassigned = Handshake(returned);
                                Check("returned_parent_has_fresh_lease", reassigned != firstLease);
                            }
                        } finally {
                            end.Set();
                            if (!child.WaitForExit(5000)) child.Kill();
                        }
                    }
                }
            }
        }
    }

    public static int Main(string[] args)
    {
        if (args[0] == "deny") return Denied(args[1], Run, "kit") ? 0 : 1;
        if (args[0] == "navigate") {
            using (var begin = EventWaitHandle.OpenExisting(args[2])) {
                if (!begin.WaitOne(5000)) return 2;
                using (var pipe = Connect(args[1])) {
                    Write(pipe, ControlJson.Obj("v", 2, "type", "navigate", "run", Run, "operation", args[3], "provider", "google",
                        "uri", "https://provider.example.invalid/consent"));
                    var ack = Read(pipe);
                    return ack.Count == 4 && Object.Equals(ack["type"], "opened") && Object.Equals(ack["operation"], args[3]) ? 0 : 2;
                }
            }
        }
        if (args[0] == "handoff") {
            using (var begin = EventWaitHandle.OpenExisting(args[2]))
            using (var end = EventWaitHandle.OpenExisting(args[3]))
            using (var ack = EventWaitHandle.OpenExisting(args[4])) {
                if (!begin.WaitOne(5000)) return 2;
                using (var pipe = Connect(args[1])) {
                    Handshake(pipe, "cli");
                    ack.Set();
                    return end.WaitOne(7000) ? 0 : 3;
                }
            }
        }
        try {
            Vectors(args[0]);
            VerifiedPipe(args[1]);
            NegativeFrame("wire_duplicate_key", (client, lease) => Raw(client, "{\"v\":2,\"\\u0076\":2}"), false);
            NegativeFrame("wire_bounded_frame_16385", (client, lease) => client.Write(new byte[] { 1, 64, 0, 0 }, 0, 4), false);
            NegativeFrame("second_prompt_while_pending", (client, lease) => Write(client, Prompt(lease, request: Run)), true);
            NegativeFrame("consumed_before_reply", (client, lease) => Consume(client, lease), true);
            HostLoss();
            Handoff();
            Recovery();
            Provider("verified", false);
            Provider("cancelled", true);
            Provider("expired", true);
            Provider("failed", true);
            Provider("verified", true, true);
            ProviderPipe();
        } catch (Exception exception) {
            Check("harness_" + exception.GetType().Name + "_" + (exception.TargetSite == null ? "unknown" : exception.TargetSite.Name), false);
        }
        return failed == 0 ? 0 : 1;
    }
}
'@
$fixtureCs=Join-Path $Output 'control-harness.cs'
$exe=Join-Path $Output 'control-harness.exe'
[IO.File]::WriteAllText($fixtureCs,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=0
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixtureCs @sources
if ($global:LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE' }
$global:LASTEXITCODE=0
& $exe $vectorPath $Output
exit $global:LASTEXITCODE

