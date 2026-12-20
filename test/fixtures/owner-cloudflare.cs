using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Threading;

// Run the real launch gate and broker without starting the desktop or a provider.
internal static class OwnerProbe
{
    static readonly string Account = new string('a', 32);
    static readonly string Token = new string('!', 20);
    static readonly string[] Names = { "FB_TEST_MODE", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN" };
    static void Check(bool ok) { if (!ok) throw new InvalidDataException("fixture"); }
    static Dictionary<string,string> Launch(string scenario)
    {
        string[] values = { "1", Account, Token };
        switch (scenario) {
            case "missing-mode": values[0] = null; break;
            case "disabled": values[0] = "0"; break;
            case "missing-account": values[1] = null; break;
            case "wrong-account": values[1] = new string('b', 32); break;
            case "uppercase": values[1] = Account.ToUpperInvariant(); break;
            case "missing-token": values[2] = null; break;
            case "short": values[2] = new string('x', 19); break;
            case "long": values[2] = new string('x', 513); break;
            case "space": values[2] += " "; break;
            case "newline": values[2] += "\n"; break;
            case "unicode": values[2] += "\u00e9"; break;
            case "upper-bound": values[2] = new string('~', 512); break;
        }
        for (int i = 0; i < Names.Length; i++) Environment.SetEnvironmentVariable(Names[i], values[i]);
        var method = typeof(Program).GetMethod("TakeOwnerGrant", BindingFlags.NonPublic | BindingFlags.Static);
        try {
            return (Dictionary<string,string>)method.Invoke(null, new object[] { scenario != "non-owner" });
        } catch (TargetInvocationException error) {
            Check(error.InnerException is InvalidDataException);
            return null;
        } finally {
            foreach (var name in Names) Check(Environment.GetEnvironmentVariable(name) == null);
        }
    }

    static void ExercisePipe(Dictionary<string,string> grant, string[] args)
    {
        using (var broker = new SetupBroker(new string('1',32), "owner-fixture", new string('2',64), () => 1000))
        using (var kit = new NamedPipeClientStream(".", broker.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous)) {
            int prompts = 0;
            bool leak = false;
            broker.OwnerGrant = grant;
            broker.ControlChanged += frame => {
                string text = ControlJson.Utf8.GetString(ControlJson.Bytes(frame));
                if (text.Contains(Token) || text.Contains("ownerCloudflare") || text.Contains("grant")) leak = true;
            };
            broker.Prompt += request => {
                var reply = new Dictionary<string,object>(request.Frame);
                Check(!ControlJson.Utf8.GetString(ControlJson.Bytes(reply)).Contains(Token));
                Check(request.Key == new[]{"cloudflare.account","cloudflare.paid","creation.approve"}[prompts++]);
                reply.Remove("context");
                reply["type"] = "reply";
                reply["action"] = request.Key == "cloudflare.account" ? "submit" :
                    request.Key == "cloudflare.paid" ? "paid" : "approve";
                reply["value"] = request.Key == "cloudflare.account"
                    ? ControlJson.Object(((IList)request.Context["choices"])[0])["id"] : (object)true;
                Check(broker.Submit(new PromptReply(reply)));
            };
            broker.Start();
            broker.RegisterKit(ProcessIdentity.Read(Process.GetCurrentProcess().Id));
            kit.Connect(5000);
            using (var timeout = new CancellationTokenSource(5000)) {
                ControlFrame.Write(kit, ControlJson.Obj("v",2,"type","hello","run",broker.Run,"build",broker.Build,
                    "catalog",broker.Catalog,"producer","kit"), timeout.Token).GetAwaiter().GetResult();
                var ack = ControlFrame.Read(kit, timeout.Token).GetAwaiter().GetResult();
                Check(!ack.ContainsKey("ownerCloudflare") && !ack.ContainsKey("grant"));
            }
            var info = new ProcessStartInfo(args[1], "\"" + args[2] + "\" " + broker.PipeName + " " + args[0]) {
                UseShellExecute = false, RedirectStandardInput = true, CreateNoWindow = true
            };
            using (var child = Process.Start(info)) {
                broker.RegisterHandoff(ProcessIdentity.Read(child.Id), "cli");
                child.StandardInput.Close();
                Check(child.WaitForExit(30000) && child.ExitCode == 0);
            }
            Check(!leak && prompts == (args[0] == "allow" ? 3 : 0));
        }
    }

    public static int Main(string[] args)
    {
        try {
            var grant = Launch(args[0]);
            if (args.Length == 1) Check(grant == null);
            else if (args[0] == "upper-bound") Check(grant["token"].Length == 512);
            else { Check(grant != null); ExercisePipe(grant, args); }
            return 0;
        } catch { Console.Error.WriteLine("OWNER_FIXTURE_FAILED"); return 1; }
    }
}
