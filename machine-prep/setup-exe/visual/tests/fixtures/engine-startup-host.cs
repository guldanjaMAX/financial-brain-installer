using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class EngineStartupTest
{
    public static int Main(string[] args)
    {
        try { return Run(args[0], args[1], args[2]); }
        catch (Exception error) { Console.Error.WriteLine(error.GetBaseException().Message); return 2; }
    }

    private static int Run(string root, string kit, string toolDir)
    {
        var flow = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
            File.ReadAllText(Path.Combine(root, "ui", "flow.json")));
        string build = (string)flow["version"];
        string catalog;
        using (var sha = SHA256.Create())
        using (var stream = File.OpenRead(Path.Combine(root, "contracts", "setup-catalog-v2.json")))
            catalog = ControlJson.Hex(sha.ComputeHash(stream));
        var onboarding = new SetupOnboarding(build, catalog);
        PromptRequest pending = null;
        Action<object> receive = frame => {
            var value = (Dictionary<string, object>)frame;
            if ((string)value["type"] == "prompt") pending = new PromptRequest(value);
        };
        onboarding.Open(receive);
        onboarding.Submit(Approve(pending), receive);
        onboarding.Collect(ControlJson.Obj("schema", 2, "revision", 1, "displayName", "Fixture owner",
            "slug", "fixture-short", "ocr", false, "answerModel", "built-in", "folderSelection",
            ControlJson.Obj("mode", "skip")), null, receive);
        if (!onboarding.Submit(Approve(pending), receive)) throw new InvalidOperationException("STARTUP_REVIEW");
        var environment = onboarding.EngineEnvironment();
        using (var reached = new ManualResetEventSlim())
        using (var lost = new ManualResetEventSlim())
        {
            var surface = new ProviderSurface(null, () => DateTimeOffset.UtcNow);
            string operation = Guid.NewGuid().ToString("N");
            string binding = ControlJson.Binding(ControlJson.Obj("run", onboarding.Run, "operation", operation));
            surface.Register(new ProviderCapability(operation, "claude", binding, "browser",
                new Uri("https://claude.ai/"), null, DateTimeOffset.UtcNow.AddMinutes(5),
                (request, cancel) => { throw new InvalidOperationException("STARTUP_PROVIDER_FORBIDDEN"); },
                opensOwnBrowser: true));
            surface.Opening += request => {
                // The first synthetic status succeeds. Only the checked kit's second status can
                // request sign-in. The fixture leaves the broker's authorization pending.
                Console.WriteLine("BROKER " + request.Provider);
                reached.Set();
            };
            using (var broker = new SetupBroker(onboarding.Run, build, catalog,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), surface, onboarding.NextSequence))
            {
                broker.OperationAllowed = surface.CanOpen;
                broker.PromptAllowed = _ => false;
                broker.ControlChanged += frame => Console.WriteLine("BROKER " + (string)frame["type"]);
                broker.Paused += reason => { Console.WriteLine("BROKER " + reason); lost.Set(); };
                broker.Start();
                environment.Add("BRAIN_SETUP_SESSION", root);
                environment.Add("BRAIN_SETUP_OPTIONAL_LINKS", "1");
                environment.Add("BRAIN_SETUP_PARENT_PID", Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
                environment.Add("BRAIN_SETUP_CONTROL_PIPE", broker.PipeName);
                environment.Add("BRAIN_SETUP_PROVIDER_PIPE", broker.NavigationPipeName);
                environment.Add("BRAIN_SETUP_CLAUDE_OPERATION", operation);
                environment.Add("BRAIN_SETUP_CLAUDE_BINDING", binding);
                environment.Add("BRAIN_SETUP_TEST_KIT", kit);
                environment.Add("BRAIN_SETUP_TEST_TOOLS", toolDir);
                var engine = EngineSession.Start(new EngineLaunch {
                    ScriptPath = Path.Combine(root, "setup.ps1"), WorkingDirectory = root, Environment = environment,
                    RegisterKit = broker.RegisterKit, Pause = () => broker.Pause("control-lost"),
                    TerminalLost = () => broker.Pause("control-lost"),
                    ObserveTerminal = (_, output) => Console.Write(output)
                });
                Task finished = engine.DisposeAfterDrain();
                try {
                    if (WaitHandle.WaitAny(new[] { ((IAsyncResult)finished).AsyncWaitHandle, lost.WaitHandle, reached.WaitHandle }, 20000) != 2)
                        throw new InvalidOperationException("STARTUP_DID_NOT_REACH_BOUNDARY");
                    string progress = File.ReadAllText(Path.Combine(root, "events.jsonl"));
                    if (!progress.Contains("\"completed\":[\"tools\",\"kit\"]"))
                        throw new InvalidOperationException("STARTUP_KIT_HANDOFF_MISSING");
                    var elapsed = Stopwatch.StartNew();
                    if (WaitHandle.WaitAny(new[] { ((IAsyncResult)finished).AsyncWaitHandle, lost.WaitHandle }, 65000) != WaitHandle.WaitTimeout ||
                        engine.HasExited || broker.PauseReason != null || !broker.HandoffStarted)
                        throw new InvalidOperationException("STARTUP_LEASE_DROPPED");
                    Console.WriteLine("PASS real setup and kit held the control lease for " + elapsed.ElapsedMilliseconds + " ms");
                    return 0;
                } finally {
                    if (!finished.Wait(1000)) {
                        engine.RequestPause();
                        if (!finished.Wait(5000)) engine.StopAttachedProcess();
                    }
                    if (!finished.Wait(5000)) throw new InvalidOperationException("STARTUP_ENGINE_DRAIN");
                    Console.WriteLine("ENGINE_EXIT " + engine.ExitCode);
                }
            }
        }
    }

    private static PromptReply Approve(PromptRequest request)
    {
        var reply = new Dictionary<string, object>(request.Frame);
        reply.Remove("context");
        reply["type"] = "reply";
        reply["action"] = "approve";
        reply["value"] = true;
        return new PromptReply(reply);
    }
}
