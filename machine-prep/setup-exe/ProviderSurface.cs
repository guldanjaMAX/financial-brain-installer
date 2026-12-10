using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class ProviderOperation
{
    internal readonly Dictionary<string, object> Frame;
    internal string Operation { get { return (string)Frame["operation"]; } }
    internal string Provider { get { return (string)Frame["provider"]; } }
    internal string Mode { get { return (string)Frame["mode"]; } }
    internal string Binding { get { return (string)Frame["binding"]; } }

    internal ProviderOperation(Dictionary<string, object> frame)
    {
        ControlJson.Fields(frame, "v", "type", "run", "lease", "seq", "request", "operation", "provider", "binding", "mode");
        ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2) && ControlJson.Enum(frame["type"], "operation-open") &&
            ControlJson.Id(frame["run"]) && ControlJson.Id(frame["lease"]) && SetupCatalogue.Revision(frame["seq"]) &&
            ControlJson.Id(frame["request"]) && ControlJson.Id(frame["operation"]) && ControlJson.Digest(frame["binding"]) &&
            ControlJson.Enum(frame["provider"], "claude", "cloudflare", "google", "brain", "model") &&
            ControlJson.Enum(frame["mode"], "embedded", "browser") && (frame["provider"].ToString() != "google" || frame["mode"].ToString() == "browser"),
            "CONTROL_PROVIDER");
        Frame = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(frame)));
    }
    internal static bool KnownStatusOperation(object value) {
        return ControlJson.Enum(value, "setup", "tools", "choices", "claude", "doctor", "cloudflare", "creation",
            "smoke", "passkey", "model", "google", "connection", "sources", "answer", "help", "recovery");
    }
    internal static bool KnownReason(object value) {
        return ControlJson.Enum(value, "none", "awaiting-input", "awaiting-provider", "cancelled", "expired", "failed",
            "host-lost", "invalid", "offline", "setup-paused", "timed-out", "unavailable", "unverified",
            "callback-port-in-use", "wrong-account");
    }
}
internal sealed class VerifiedOperationResult
{
    internal readonly Dictionary<string, object> Frame;
    internal string Result { get { return (string)Frame["result"]; } }
    internal VerifiedOperationResult(ProviderOperation operation, string result, string reason)
    {
        ControlJson.Require(ControlJson.Enum(result, "verified", "cancelled", "expired", "failed") &&
            ProviderOperation.KnownReason(reason), "CONTROL_PROVIDER_RESULT");
        Frame = ControlJson.Obj("v", 2, "type", "operation-result", "run", operation.Frame["run"], "lease", operation.Frame["lease"],
            "request", operation.Frame["request"], "operation", operation.Operation, "binding", operation.Binding, "result", result, "reason", reason);
    }
    internal bool Matches(ProviderOperation operation) {
        return new[] { "run", "lease", "request", "operation", "binding" }.All(key => Object.Equals(operation.Frame[key], Frame[key]));
    }
}

// Supplied by the reviewed native/product adapter. The broker cannot treat page signals as proof.
internal sealed class ProviderCapability
{
    internal readonly string Operation, Provider, Binding, Mode, View, AccountLabel;
    internal readonly Uri Origin;
    internal readonly HashSet<string> NavigationOrigins;
    internal readonly DateTimeOffset Deadline;
    internal readonly Func<ProviderOperation, CancellationToken, Task<VerifiedOperationResult>> Verify;
    internal readonly bool OpensOwnBrowser;
    internal ProviderCapability(string operation, string provider, string binding, string mode, Uri origin,
        IEnumerable<string> allowedNavigationOrigins, DateTimeOffset deadline,
        Func<ProviderOperation, CancellationToken, Task<VerifiedOperationResult>> verify, string view = null,
        bool opensOwnBrowser = false, string accountLabel = null)
    {
        if (!ControlJson.Id(operation) || !ControlJson.Digest(binding) || !ValidOrigin(origin) || verify == null ||
            !ControlJson.Enum(mode, "embedded", "browser") || (provider == "google" && mode != "browser") ||
            (view != null && !(provider == "cloudflare" && view == "plan")) ||
            (opensOwnBrowser && (provider != "claude" || mode != "browser")) ||
            (view != null && !(provider == "cloudflare" && view == "plan")) ||
            (accountLabel != null && (view != "plan" || !SetupCatalogue.Text(accountLabel))))
            throw new InvalidDataException("PROVIDER_CAPABILITY");
        Operation = operation; Provider = provider; Binding = binding; Mode = mode; Origin = origin; Deadline = deadline; Verify = verify;
        OpensOwnBrowser = opensOwnBrowser;
        View = view ?? (provider == "brain" ? "passkey" : provider);
        AccountLabel = accountLabel;
        NavigationOrigins = new HashSet<string>(StringComparer.Ordinal) { origin.GetLeftPart(UriPartial.Authority) };
        if (allowedNavigationOrigins == null) return;
        foreach (string entry in allowedNavigationOrigins) {
            Uri uri;
            if (!Uri.TryCreate(entry + "/", UriKind.Absolute, out uri) || !ValidOrigin(uri) ||
                entry != uri.GetLeftPart(UriPartial.Authority)) throw new InvalidDataException("PROVIDER_CAPABILITY");
            NavigationOrigins.Add(entry);
        }
    }
    private static bool ValidOrigin(Uri uri) {
        return ProviderSurface.ValidHttps(uri) && uri.AbsolutePath == "/" && uri.Query == "" && uri.Fragment == "";
    }
    internal bool Matches(ProviderOperation request) {
        return Operation == request.Operation && Provider == request.Provider && Binding == request.Binding && Mode == request.Mode;
    }
}

internal interface IProviderWindow
{
    Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken cancellation);
    void Finish(bool verified);
}
// Optional UI-only recovery. Approval proof remains the capability verifier's responsibility.
internal interface IProviderControls
{
    bool Control(string action);
}
internal sealed class ProviderSurface
{
    private readonly object gate = new object();
    private readonly Func<DateTimeOffset> now;
    private readonly IProviderWindow window;
    private readonly Dictionary<string, ProviderCapability> capabilities = new Dictionary<string, ProviderCapability>(StringComparer.Ordinal);
    private Active current;

    private sealed class Active
    {
        internal ProviderOperation Request;
        internal ProviderCapability Capability;
        internal bool NavigationClaimed;
        internal DateTimeOffset Deadline;
        internal readonly TaskCompletionSource<bool> Authorized = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly CancellationTokenSource Lifetime = new CancellationTokenSource();
        internal readonly TaskCompletionSource<bool> Opened = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
    }
    internal ProviderSurface(IProviderWindow window, Func<DateTimeOffset> clock) { this.window = window; now = clock; }

    internal void Register(ProviderCapability capability)
    {
        lock (gate) {
            ControlJson.Require(capabilities.Count < 16 && !capabilities.ContainsKey(capability.Operation), "PROVIDER_CAPABILITY");
            capabilities.Add(capability.Operation, capability);
        }
    }
    internal event Action<ProviderOperation> Opening;
    internal Func<bool> CloudflareCallbackReady;
    internal string CurrentView(ProviderOperation request)
    {
        lock (gate) return current != null && current.Request == request ? current.Capability.View : null;
    }
    internal bool Authorize(string operation)
    {
        lock (gate) return current != null && current.Request.Operation == operation && current.Authorized.TrySetResult(true);
    }
    internal bool CanOpen(ProviderOperation operation)
    {
        lock (gate) {
            ProviderCapability cap;
            return current == null && capabilities.TryGetValue(operation.Operation, out cap) && cap.Matches(operation);
        }
    }

    internal async Task<VerifiedOperationResult> OpenAsync(ProviderOperation operation)
    {
        Active lease;
        lock (gate) {
            ProviderCapability cap;
            if (current != null || !capabilities.TryGetValue(operation.Operation, out cap) || !cap.Matches(operation))
                return new VerifiedOperationResult(operation, "failed", "unavailable");
            if (!cap.OpensOwnBrowser) capabilities.Remove(operation.Operation);
            lease = current = new Active { Request = operation, Capability = cap,
                Deadline = cap.OpensOwnBrowser ? now().AddMinutes(50) : cap.Deadline };
        }
        var deadline = lease.Deadline - now();
        var result = new VerifiedOperationResult(operation, "failed", "failed");
        try {
            if (deadline <= TimeSpan.Zero) return result = Expired(operation);
            if (deadline > TimeSpan.FromHours(1)) return result;
            var expiry = Task.Delay(deadline, lease.Lifetime.Token);
            if (Opening != null) Opening(operation);
            Task<bool> browserReady = lease.Capability.OpensOwnBrowser ? lease.Authorized.Task : lease.Opened.Task;
            await Task.WhenAny(expiry, browserReady).ConfigureAwait(false);
            lease.Lifetime.Token.ThrowIfCancellationRequested();
            if (!browserReady.IsCompleted || now() >= lease.Deadline) return result = Expired(operation);
            if (!await browserReady.ConfigureAwait(false)) return result;
            Task<VerifiedOperationResult> proof = lease.Capability.Verify(operation, lease.Lifetime.Token);
            await Task.WhenAny(expiry, proof).ConfigureAwait(false);
            lease.Lifetime.Token.ThrowIfCancellationRequested();
            if (!proof.IsCompleted || now() >= lease.Deadline) return result = Expired(operation);
            var candidate = await proof.ConfigureAwait(false);
            if (candidate != null && candidate.Matches(operation)) result = candidate;
            return result;
        } catch (OperationCanceledException) {
            return result = new VerifiedOperationResult(operation, "cancelled", "cancelled");
        } catch (Exception) { return result; }
        finally {
            lease.Lifetime.Cancel();
            lease.Authorized.TrySetCanceled();
            lock (gate) if (current == lease) current = null;
            window.Finish(result.Result == "verified");
        }
    }

    private static VerifiedOperationResult Expired(ProviderOperation operation)
    {
        return operation.Provider == "claude" ? new VerifiedOperationResult(operation, "failed", "timed-out") :
            new VerifiedOperationResult(operation, "expired", "expired");
    }

    internal Task NavigateAsync(ProviderOperation operation, string value) { return ActivateAsync(operation, value, false); }

    internal Task StartAsync(ProviderOperation operation) { return ActivateAsync(operation, null, true); }

    private async Task ActivateAsync(ProviderOperation operation, string value, bool wrangler)
    {
        Active lease;
        lock (gate) {
            ControlJson.Require(current != null && current.Request == operation && !current.NavigationClaimed &&
                !current.Capability.OpensOwnBrowser && (!wrangler || current.Capability.View == "cloudflare" && operation.Mode == "browser"), "PROVIDER_NAVIGATION");
            lease = current;
            lease.NavigationClaimed = true;
        }
        bool opened = false;
        try {
            Uri uri = null;
            string expected = lease.Capability.Origin.GetLeftPart(UriPartial.Authority);
            ControlJson.Require(wrangler || value != null && value.Length <= ControlJson.Limit && !value.Any(c => Char.IsWhiteSpace(c) || Char.IsControl(c) || c == '\\') &&
                Uri.TryCreate(value, UriKind.Absolute, out uri) && ValidHttps(uri) && value.StartsWith(expected + "/", StringComparison.Ordinal) &&
                uri.GetLeftPart(UriPartial.Authority) == expected, "PROVIDER_ORIGIN");
            await lease.Authorized.Task.ConfigureAwait(false);
            lease.Lifetime.Token.ThrowIfCancellationRequested();
            if (wrangler && CloudflareCallbackReady != null && !CloudflareCallbackReady())
                throw new InvalidOperationException("CLOUDFLARE_CALLBACK_UNAVAILABLE");
            await window.OpenAsync(uri, lease.Capability, lease.Lifetime.Token).ConfigureAwait(false);
            // A native cancel after the wait panel appears returns through the
            // control pipe. Let the authorized starter receive its open ack.
            if (!wrangler) lease.Lifetime.Token.ThrowIfCancellationRequested();
            opened = true;
        } finally { lease.Opened.TrySetResult(opened); }
    }

    internal bool Control(string operation, string request, string binding, string action)
    {
        lock (gate) {
            if (current == null || current.Request.Operation != operation || current.Request.Binding != binding ||
                !Object.Equals(current.Request.Frame["request"], request) || current.Request.Mode != "browser" ||
                current.Lifetime.IsCancellationRequested || now() >= current.Deadline) return false;
            if (action == "cancel") { current.Lifetime.Cancel(); return true; }
            if (!ControlJson.Enum(action, "copy-link", "reopen")) return false;
            var controls = window as IProviderControls;
            return controls != null && controls.Control(action);
        }
    }

    internal void Cancel()
    {
        Active lease;
        lock (gate) lease = current;
        if (lease != null) lease.Lifetime.Cancel();
    }
    internal static bool ValidHttps(Uri uri)
    {
        return uri != null && uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttps && uri.UserInfo.Length == 0 &&
            uri.Port == 443 && !uri.IsLoopback && uri.IdnHost != "setup.invalid" && SetupCatalogue.Hostname(uri.IdnHost);
    }
}

internal sealed class SetupForeground
{
    private readonly Action restore, flash;
    private readonly Func<bool> request;
    private int attempted;
    internal SetupForeground(Action restore, Func<bool> request, Action flash) { this.restore = restore; this.request = request; this.flash = flash; }
    internal void AfterVerified()
    {
        if (Interlocked.Exchange(ref attempted, 1) != 0) return;
        restore();
        if (!request()) flash();
    }
    internal static SetupForeground ForWindow(Form form)
    {
        return new SetupForeground(
            () => { if (form.WindowState == FormWindowState.Minimized) ShowWindow(form.Handle, 9); },
            () => SetForegroundWindow(form.Handle),
            () => {
                var info = new Flash { Size = (uint)Marshal.SizeOf(typeof(Flash)), Window = form.Handle, Flags = 2, Count = 3 };
                FlashWindowEx(ref info);
            });
    }
    [StructLayout(LayoutKind.Sequential)] private struct Flash { internal uint Size; internal IntPtr Window; internal uint Flags, Count, Timeout; }
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool FlashWindowEx(ref Flash info);
}

// ShellExecute can wait for a new Windows browser profile. Keep that wait off
// the UI thread, on an STA thread, and reuse an in-flight request on repeat clicks.
internal sealed class BrowserDispatch
{
    private readonly object gate = new object();
    private readonly Func<Uri, bool> launch;
    private Task<bool> pending;
    internal BrowserDispatch(Func<Uri, bool> launch) { this.launch = launch; }
    internal bool IsPending { get { lock (gate) return pending != null && !pending.IsCompleted; } }
    internal Task<bool> OpenAsync(Uri uri)
    {
        lock (gate) {
            if (pending != null && !pending.IsCompleted) return pending;
            var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            pending = done.Task;
            var thread = new Thread(() => {
                try { done.TrySetResult(launch(uri)); }
                catch { done.TrySetResult(false); } // Never expose the private URL in an error.
            }) { IsBackground = true };
            try { thread.SetApartmentState(ApartmentState.STA); thread.Start(); }
            catch { done.TrySetResult(false); }
            return pending;
        }
    }
}

internal sealed class FolderSelection
{
    internal readonly string Id = Guid.NewGuid().ToString("N");
    internal readonly string Path, Label;
    internal readonly long Revision;
    private readonly string identity;
    private FolderSelection(string path, long revision) {
        Path = path; Label = System.IO.Path.GetFileName(path); Revision = revision;
        identity = ReadIdentity();
    }
    internal static FolderSelection Select(string path, long revision)
    {
        return new FolderSelection(System.IO.Path.GetFullPath(path).TrimEnd('\\'), revision);
    }
    internal string Revalidate()
    {
        if (ReadIdentity() != identity) throw new InvalidDataException("FOLDER_IDENTITY_CHANGED");
        return identity;
    }
    private string ReadIdentity()
    {
        CloudSourcePolicy.RequireSubfolder(Path);
        var directory = new DirectoryInfo(Path);
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string documents = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        if (!SetupCatalogue.Text(Label) || directory.Parent == null || !IsDirectoryPath(Path) || IsAncestor(Path, profile) ||
            IsAncestor(Path, documents)) throw new InvalidDataException("FOLDER_SCOPE");
        using (var entries = directory.EnumerateFileSystemInfos().GetEnumerator()) entries.MoveNext();
        using (var file = OpenFolder(Path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            FolderInfo info;
            if (file.IsInvalid || !GetFileInformationByHandle(file, out info) || !IsDirectory(file, info.Attributes))
                throw new InvalidDataException("FOLDER_IDENTITY");
            string fileId = info.Volume.ToString("x8") + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8");
            return ControlJson.Binding(ControlJson.Obj("path", Path, "fileId", fileId));
        }
    }

    internal static bool IsDirectoryPath(string path)
    {
        try {
            // Check parents before asking Windows to inspect anything below them.
            var parents = new Stack<DirectoryInfo>();
            for (var folder = new DirectoryInfo(path); folder != null; folder = folder.Parent) parents.Push(folder);
            foreach (var folder in parents) {
                uint attributes = (uint)File.GetAttributes(folder.FullName);
                if ((attributes & 0x10) == 0) return false;
                if ((attributes & 0x400) != 0) {
                    using (var handle = OpenFolder(folder.FullName, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
                        if (handle.IsInvalid || !IsDirectory(handle, attributes)) return false;
                }
            }
            return true;
        } catch (IOException) { return false; }
          catch (UnauthorizedAccessException) { return false; }
    }

    private static bool IsDirectory(Microsoft.Win32.SafeHandles.SafeFileHandle file, uint attributes)
    {
        if ((attributes & 0x10) == 0) return false;
        if ((attributes & 0x400) == 0) return true;
        AttributeTag info;
        // IO_REPARSE_TAG_CLOUD and CLOUD_1 through CLOUD_F represent the directory itself.
        // Junctions, symbolic links and other reparse types remain outside the source boundary.
        return GetFileInformationByHandleEx(file, 9, out info, 8) && (info.Attributes & 0x10) != 0 &&
            (info.Tag & 0xFFFF0FFFu) == 0x9000001Au;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTag { internal uint Attributes, Tag; }
    [StructLayout(LayoutKind.Sequential)]
    private struct FolderInfo {
        internal uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern Microsoft.Win32.SafeHandles.SafeFileHandle OpenFolder(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, out FolderInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(Microsoft.Win32.SafeHandles.SafeFileHandle file,
        int informationClass, out AttributeTag info, uint size);

    internal static bool IsAncestor(string selected, string path)
    {
        return !String.IsNullOrEmpty(path) && (path.Equals(selected, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(selected + "\\", StringComparison.OrdinalIgnoreCase));
    }
}


// Shared by source selection, saved-choice revalidation and the engine guard.
// Inspect local provider metadata and file attributes only; never hydrate file contents.
public static class CloudSourcePolicy
{
    private static string Full(string path) {
        string full = System.IO.Path.GetFullPath(path);
        return full.Length == System.IO.Path.GetPathRoot(full).Length ? full : full.TrimEnd('\\', '/');
    }
    private static string NamedService(string path)
    {
        string name = System.IO.Path.GetFileName(Full(path));
        if (name.Equals("Dropbox", StringComparison.OrdinalIgnoreCase) || name.StartsWith("Dropbox (", StringComparison.OrdinalIgnoreCase)) return "Dropbox";
        if (name.Equals("OneDrive", StringComparison.OrdinalIgnoreCase) || name.StartsWith("OneDrive - ", StringComparison.OrdinalIgnoreCase)) return "OneDrive";
        if (name.Equals("Google Drive", StringComparison.OrdinalIgnoreCase) || name.Equals("My Drive", StringComparison.OrdinalIgnoreCase)) return "Google Drive";
        if (name.Equals("iCloud Drive", StringComparison.OrdinalIgnoreCase) || name.Equals("iCloudDrive", StringComparison.OrdinalIgnoreCase)) return "iCloud Drive";
        if (name.Equals("Box", StringComparison.OrdinalIgnoreCase)) return "Box";
        return null;
    }
    private static string Setting(string key, string name)
    {
        try { return Microsoft.Win32.Registry.GetValue(key, name, null) as string; }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (System.Security.SecurityException) { return null; }
    }
    private static IEnumerable<KeyValuePair<string, string>> ConfiguredRoots()
    {
        var roots = new List<KeyValuePair<string, string>>();
        foreach (string variable in new[] { "OneDrive", "OneDriveConsumer", "OneDriveCommercial" })
            roots.Add(new KeyValuePair<string, string>("OneDrive", Environment.GetEnvironmentVariable(variable)));
        foreach (string account in new[] { "Personal" }.Concat(Enumerable.Range(1, 9).Select(i => "Business" + i)))
            roots.Add(new KeyValuePair<string, string>("OneDrive", Setting(@"HKEY_CURRENT_USER\Software\Microsoft\OneDrive\Accounts\" + account, "UserFolder")));
        foreach (string key in new[] { @"HKEY_LOCAL_MACHINE\Software\Policies\Google\DriveFS", @"HKEY_CURRENT_USER\Software\Google\DriveFS", @"HKEY_LOCAL_MACHINE\Software\Google\DriveFS" }) {
            string mount = Setting(key, "DefaultMountPoint");
            if (String.IsNullOrWhiteSpace(mount)) continue;
            mount = Environment.ExpandEnvironmentVariables(mount);
            if (mount.Length == 1) mount += @":\";
            if (mount.Length == 2 && mount[1] == ':') mount += @"\";
            roots.Add(new KeyValuePair<string, string>("Google Drive", mount));
            roots.Add(new KeyValuePair<string, string>("Google Drive", System.IO.Path.Combine(mount, "My Drive")));
        }
        foreach (string variable in new[] { "APPDATA", "LOCALAPPDATA" }) {
            string home = Environment.GetEnvironmentVariable(variable);
            if (String.IsNullOrEmpty(home)) continue;
            string file = System.IO.Path.Combine(home, @"Dropbox\info.json");
            try {
                if (!File.Exists(file) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
                using (var reader = new StreamReader(file)) {
                    var buffer = new char[16385]; int count = reader.ReadBlock(buffer, 0, buffer.Length);
                    if (count == buffer.Length) continue;
                    var info = new System.Web.Script.Serialization.JavaScriptSerializer { MaxJsonLength = buffer.Length, RecursionLimit = 8 }
                        .DeserializeObject(new string(buffer, 0, count)) as Dictionary<string, object>;
                    if (info == null) continue;
                    foreach (string account in new[] { "personal", "business" }) {
                        object entry, value;
                        if (!info.TryGetValue(account, out entry)) continue;
                        var fields = entry as Dictionary<string, object>;
                        if (fields != null && fields.TryGetValue("path", out value))
                            roots.Add(new KeyValuePair<string, string>("Dropbox", value as string));
                    }
                }
            } catch (IOException) { }
              catch (UnauthorizedAccessException) { }
              catch (ArgumentException) { }
              catch (InvalidOperationException) { }
        }
        // Windows publishes relocated sync roots even when the provider is signed out.
        string sid;
        using (var identity = System.Security.Principal.WindowsIdentity.GetCurrent()) sid = identity.User.Value;
        try {
            using (var manager = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager")) {
                if (manager != null) foreach (string provider in manager.GetSubKeyNames()) {
                    string service = provider.StartsWith("Dropbox", StringComparison.OrdinalIgnoreCase) ? "Dropbox" :
                        provider.StartsWith("OneDrive", StringComparison.OrdinalIgnoreCase) ? "OneDrive" :
                        provider.StartsWith("Google", StringComparison.OrdinalIgnoreCase) ? "Google Drive" :
                        provider.StartsWith("iCloud", StringComparison.OrdinalIgnoreCase) ? "iCloud Drive" :
                        provider.StartsWith("Box", StringComparison.OrdinalIgnoreCase) ? "Box" : null;
                    if (service != null) roots.Add(new KeyValuePair<string, string>(service,
                        Setting(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\" + provider + @"\UserSyncRoots", sid)));
                }
            }
        } catch (IOException) { }
          catch (UnauthorizedAccessException) { }
          catch (System.Security.SecurityException) { }
        return roots;
    }
    public static string RootService(string path) { return RootService(path, ConfiguredRoots()); }
    internal static string RootService(string path, IEnumerable<KeyValuePair<string, string>> roots)
    {
        string full = Full(path);
        foreach (var root in roots) {
            if (String.IsNullOrWhiteSpace(root.Value)) continue;
            try { if (full.Equals(Full(root.Value), StringComparison.OrdinalIgnoreCase)) return root.Key; }
            catch (ArgumentException) { }
            catch (NotSupportedException) { }
        }
        return NamedService(full);
    }
    public static string RootMessage(string service) { return "Please choose one folder inside " + service + ", not the whole " + service + "."; }
    public static void RequireSubfolder(string path)
    {
        string service = RootService(path);
        if (service != null) throw new InvalidDataException(RootMessage(service));
    }
    public static bool CanSuggestDocuments(string path)
    {
        // Redirected Documents is a valid home for the Brain's own files, never an implicit source.
        var roots = ConfiguredRoots().ToArray();
        for (var folder = new DirectoryInfo(path); folder != null; folder = folder.Parent)
            if (RootService(folder.FullName, roots) != null) return false;
        return true;
    }
    internal static bool MostlyOnlineOnly(IEnumerable<uint> attributes)
    {
        int files = 0, online = 0;
        foreach (uint value in attributes.Take(512)) {
            files++;
            if ((value & (0x00400000u | 0x00001000u | 0x00040000u)) != 0) online++;
        }
        return files != 0 && online > files / 2;
    }
    public static bool MostlyOnlineOnly(string path) { return MostlyOnlineOnly(SampleAttributes(path)); }
    private static IEnumerable<uint> SampleAttributes(string path)
    {
        var pending = new Queue<string>(); pending.Enqueue(path);
        int files = 0, directories = 0;
        while (pending.Count != 0 && files < 512 && directories++ < 128) {
            string folder = pending.Dequeue();
            // A streaming metadata walk, bounded even when a folder contains thousands of subfolders.
            using (var entries = new DirectoryInfo(folder).EnumerateFileSystemInfos().GetEnumerator()) {
                int seen = 0;
                while (seen++ < 1024 && files < 512 && entries.MoveNext()) {
                    var entry = entries.Current; uint value = (uint)entry.Attributes;
                    if ((value & 0x10) != 0) {
                        if (pending.Count < 128 && ((value & 0x400) == 0 || FolderSelection.IsDirectoryPath(entry.FullName)))
                            pending.Enqueue(entry.FullName);
                    } else { files++; yield return value; }
                }
            }
        }
    }
}
