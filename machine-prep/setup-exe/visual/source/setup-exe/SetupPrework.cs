using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

// Convenience actions only. This service cannot approve billing, consent or a passkey.
// The page supplies an action ID, never a URL, command, path or credential.
internal sealed class SetupPrework
{
    private readonly string run;
    private readonly Func<Task<string>> helloCheck;
    private readonly Action<string> open;
    private readonly HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
    private string stage = "none", scope = Guid.NewGuid().ToString("N"), account, hello = "unknown";
    private string busyScope;
    internal int Decisions { get; private set; }

    internal SetupPrework(string run, Func<Task<string>> helloCheck, Action<string> open)
    { this.run = run; this.helloCheck = helloCheck; this.open = open; }

    private static string Value(Dictionary<string, object> frame, string key)
    { object value; return frame.TryGetValue(key, out value) ? value as string : null; }
    private static bool Id(string value)
    { return value != null && Regex.IsMatch(value, "\\A[a-f0-9]{32}\\z"); }
    private static bool Stage(string value)
    {
        switch (value) {
            case "passkey.choice": case "passkey.start": case "cloudflare.paid":
            case "claude-open": case "claude-wait": case "cloudflare-open": case "cloudflare-wait":
            case "google-open": case "google-wait": return true;
            default: return false;
        }
    }
    internal object Observe(Dictionary<string, object> frame)
    {
        string type = Value(frame, "type"), next = null;
        if (type == "prompt") next = Value(frame, "key");
        else if (type == "view") next = Value(frame, "key");
        else if (type == "operation-open") next = Value(frame, "provider") + "-wait";
        else if (type == "consumed" || type == "operation-result" || type == "host-lost" || type == "finish-ready") next = "none";
        else if (type == "event") {
            object data;
            var progress = frame.TryGetValue("event", out data) ? data as Dictionary<string, object> : null;
            if (progress != null && Value(progress, "step") == "stop") next = "none";
        }
        if (next == null) return null;
        stage = Stage(next) ? next : "none";
        scope = Guid.NewGuid().ToString("N");
        seen.Clear(); account = null; hello = "unknown";
        if (stage == "cloudflare.paid") {
            object context;
            var fields = frame.TryGetValue("context", out context) ? context as Dictionary<string, object> : null;
            account = fields == null ? null : Value(fields, "accountId");
            if (!Id(account)) stage = "none";
        }
        return Offer(null, "idle");
    }
    private object Offer(string request, string result)
    {
        return new { type = "prework-offer", run = run, scope = scope, stage = stage,
            hello = hello, request = request, result = result };
    }
    private bool Allowed(string action)
    {
        if (stage == "passkey.choice" || stage == "passkey.start") return action == "hello-check" || action == "pin-enroll" || action == "pin-settings";
        if (stage == "cloudflare.paid") return (action == "workers-upgrade" || action == "cloudflare-security") && Id(account);
        if (stage == "claude-open" || stage == "claude-wait") return action == "claude-plans" || action == "claude-account";
        if (stage == "cloudflare-open" || stage == "cloudflare-wait") return action == "cloudflare-create" || action == "cloudflare-security";
        if (stage == "google-open" || stage == "google-wait") return action == "google-create" || action == "google-security";
        return false;
    }
    internal async Task<object> ActAsync(Dictionary<string, object> frame)
    {
        Decisions++;
        string action = Value(frame, "action"), request = Value(frame, "request"), approvedScope = scope;
        if (frame.Count != 5 || Value(frame, "type") != "prework-action" || Value(frame, "run") != run ||
            Value(frame, "scope") != scope || !Id(request) || !Allowed(action) || busyScope == scope || seen.Contains(request) || seen.Count >= 128) return null;
        seen.Add(request); // Consume before awaiting or launching. Replay cannot repeat a launch.
        string result = "opened";
        if (action == "hello-check") {
            string checkedState;
            busyScope = approvedScope;
            try { checkedState = await helloCheck(); } catch { checkedState = "check-error"; }
            finally { if (busyScope == approvedScope) busyScope = null; }
            if (scope != approvedScope) return null;
            hello = checkedState == "ready" || checkedState == "needs-pin" || checkedState == "unavailable" ? checkedState : "check-error";
            result = "checked";
        } else {
            string target;
            switch (action) {
                case "pin-enroll": target = "ms-settings:signinoptions-launchpinenrollment"; hello = "unknown"; break;
                case "pin-settings": target = "ms-settings:signinoptions"; hello = "unknown"; break;
                case "workers-upgrade": target = "https://dash.cloudflare.com/?to=/" + account + "/workers/plans"; break;
                case "claude-plans": target = "https://claude.com/pricing"; break;
                case "claude-account": target = "https://claude.ai/"; break;
                case "cloudflare-create": target = "https://dash.cloudflare.com/sign-up"; break;
                case "cloudflare-security": target = "https://dash.cloudflare.com/profile/authentication"; break;
                case "google-create": target = "https://accounts.google.com/signup"; break;
                case "google-security": target = "https://myaccount.google.com/security"; break;
                default: return null;
            }
            try { open(target); } catch { result = "open-failed"; }
        }
        return scope == approvedScope ? Offer(request, result) : null;
    }

    internal static void OpenOfficialPage(string target)
    {
        using (var process = Process.Start(new ProcessStartInfo(target) { UseShellExecute = true })) { }
    }
    internal static async Task<string> CheckHelloAsync()
    {
        // Reflect WinRT so the .NET Framework launcher keeps its reviewed compiler inputs.
        // This only checks availability. Windows owns PIN entry; no credential is requested.
        try {
            Type verifier = Type.GetType("Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType=WindowsRuntime", true);
            Type availability = Type.GetType("Windows.Security.Credentials.UI.UserConsentVerifierAvailability, Windows.Security.Credentials.UI, ContentType=WindowsRuntime", true);
            object operation = verifier.GetMethod("CheckAvailabilityAsync").Invoke(null, null);
            Type extensions = Assembly.Load("System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089").GetType("System.WindowsRuntimeSystemExtensions", true);
            MethodInfo bridge = null;
            foreach (var method in extensions.GetMethods()) {
                var arguments = method.GetParameters();
                if (method.Name == "AsTask" && method.IsGenericMethodDefinition && method.GetGenericArguments().Length == 1 &&
                    arguments.Length == 1 && arguments[0].ParameterType.Name == "IAsyncOperation`1") { bridge = method; break; }
            }
            if (bridge == null) return "check-error";
            var task = (Task)bridge.MakeGenericMethod(availability).Invoke(null, new[] { operation });
            if (await Task.WhenAny(task, Task.Delay(3000)) != task) return "check-error";
            await task;
            string result = Convert.ToString(task.GetType().GetProperty("Result").GetValue(task, null));
            switch (result) {
                case "Available": return "ready";
                case "NotConfiguredForUser": return "needs-pin";
                case "DeviceNotPresent": case "DisabledByPolicy": return "unavailable";
                default: return "check-error";
            }
        } catch { return "check-error"; }
    }
}
