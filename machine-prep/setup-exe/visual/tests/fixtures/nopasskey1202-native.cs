// The wrapper inserts unchanged production methods. Every external boundary is inert.
using System;
using System.Collections.Generic;
using System.Collections;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
/* CONTROL_JSON */
static class SetupCatalogue {
    internal static bool Hostname(object value) {
        return value is string && System.Text.RegularExpressions.Regex.IsMatch((string)value,
            @"\A(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z");
    }
}
sealed class ProviderOperation { internal string Provider="brain", Operation="operation", Binding="binding", Mode="browser"; }
sealed class VerifiedOperationResult { }
sealed class ProviderCapability {
    internal Uri Origin;
    internal ProviderCapability(string op, string provider, string binding, string mode, Uri origin, object unused,
        DateTimeOffset deadline, Func<ProviderOperation,CancellationToken,Task<VerifiedOperationResult>> verify,
        string view, string accountLabel=null) { Origin=origin; }
}
sealed class ProviderSurface {
    internal List<ProviderCapability> Registered=new List<ProviderCapability>();
    internal void Register(ProviderCapability capability) { Registered.Add(capability); }
/* VALID_HTTPS */
}
public sealed class NoPasskeyBrokerProbe {
    readonly object gate=new object();
    bool listening, paused;
    object active, pending;
    string approvedHostname, passkeyHost, passkeyBinding, cloudflarePlanAccount, cloudflarePlanUri, cloudflarePlanLabel;
    readonly ProviderSurface provider=new ProviderSurface();
    static string CloudflarePlanAddress(string account) { return "https://dash.cloudflare.com/?to=/"+account+"/workers/plans"; }
/* BIND_FINISHED */
/* REGISTER_BROWSER */
    static void Check(bool result, string code) { if (!result) throw new Exception("NOPASSKEY_NATIVE_"+code); }
    static void Reject(Action action, string code) {
        bool reached=false; try { action(); } catch (System.IO.InvalidDataException) { reached=true; }
        Check(reached, code);
    }
    public static int Run() {
        int checks=0;
        foreach (string address in new[]{"http://brain.example.invalid/","https://other.example.invalid/path",
            "https://brain.example.invalid/#enroll=fixture","https://brain.example.invalid/?other=fixture",
            "https://brain.example.invalid:444/","https://user@brain.example.invalid/"}) {
            var probe=new NoPasskeyBrokerProbe();
            Reject(()=>probe.BindFinishedBrain(new Uri(address)),"invalid-address");checks++;
            Check(probe.approvedHostname==null,"rejected-bind-preserves-state");checks++;
        }
        foreach (string state in new[]{"listening","paused","active","pending","bound"}) {
            var probe=new NoPasskeyBrokerProbe();probe.listening=state=="listening";probe.paused=state=="paused";
            if (state=="active") probe.active=new object(); if (state=="pending") probe.pending=new object();
            if (state=="bound") probe.approvedHostname="other.example.invalid";
            Reject(()=>probe.BindFinishedBrain(new Uri("https://brain.example.invalid/")),"late-bind");checks++;
        }
        foreach (string mode in new[]{"unbound","wrong-host","wrong-binding","embedded","valid"}) {
            var probe=new NoPasskeyBrokerProbe();
            if (mode!="unbound") probe.BindFinishedBrain(new Uri("https://brain.example.invalid/"));
            probe.passkeyHost=mode=="wrong-host"?"other.example.invalid":"brain.example.invalid";
            probe.passkeyBinding="binding";
            var request=new ProviderOperation();
            if (mode=="wrong-binding") request.Binding="other";
            if (mode=="embedded") request.Mode="embedded";
            if (mode!="valid") {
                Reject(()=>probe.RegisterProductBrowser(request),mode);checks++;
                Check(probe.provider.Registered.Count==0,"no-capability-after-reject");checks++;
            } else {
                var proof=probe.RegisterProductBrowser(request);
                Check(proof!=null && probe.provider.Registered.Count==1,"bound-registration");checks++;
                Check(probe.provider.Registered[0].Origin.AbsoluteUri=="https://brain.example.invalid/","exact-origin");checks++;
                Reject(()=>probe.RegisterProductBrowser(request),"single-use-approval");checks++;
                Check(probe.provider.Registered.Count==1,"no-replay-capability");checks++;
            }
        }
        return checks; // 29 decisions; actual production bind and browser registration.
    }
}
