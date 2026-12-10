using Microsoft.Win32.SafeHandles;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

internal sealed class EngineLaunch
{
#if SETUP_TEST
    internal TestEngineDiagnostics TestDiagnostics;
#endif
    internal string ScriptPath, WorkingDirectory;
    internal IDictionary<string, string> Environment;
    internal Action<ProcessIdentity> RegisterKit;
    internal Action Pause;
    // Only a reviewed native semantic adapter may use these hooks. Production has no generic input.
    internal Action<EngineTerminal, string> ObserveTerminal;
    internal Action<char[], int> CaptureTerminal;
    internal Action<int> ProcessCreated;
    internal Action<int> ProcessExited;
    internal Action<int?> TerminalDrained;
    // Opt in only for disposable preparation, never creation or background loading.
    internal bool KillOwnedProcessesOnClose;
    internal Action TerminalLost;
    // The early installer must prove that every child exited before serial fallback.
    internal bool RetainOwnedProcessExitProof;
    internal bool BelowNormalPriority;
}

internal sealed class EngineTerminal
{
    private readonly Stream input;
    private readonly Decoder decoder = new UTF8Encoding(false).GetDecoder();
    private readonly char[] characters = new char[4096];
    private readonly Action<EngineTerminal, string> observe;
    private readonly Action<char[], int> capture;
    private volatile bool paused;

    internal EngineTerminal(Stream input, Action<EngineTerminal, string> observe, Action<char[], int> capture = null)
    {
        this.input = input;
        this.observe = observe;
        this.capture = capture;
    }

    internal void Pause() { paused = true; }

    internal void Decode(byte[] bytes, int length, bool flush)
    {
        int used = decoder.GetChars(bytes, 0, length, characters, 0, flush);
        try {
            if (used != 0 && capture != null) capture(characters, used);
            if (!paused && used != 0 && observe != null) observe(this, new string(characters, 0, used));
        } finally { Array.Clear(characters, 0, used); }
    }

    internal void SendReviewedInput(string value)
    {
        if (paused || observe == null) throw new InvalidOperationException("ENGINE_INPUT_PAUSED");
        byte[] bytes = new UTF8Encoding(false, true).GetBytes(value);
        try {
            if (bytes.Length < 1 || bytes.Length > 512) throw new InvalidOperationException("ENGINE_INPUT_LENGTH");
            input.Write(bytes, 0, bytes.Length);
            input.Flush();
        } finally { Array.Clear(bytes, 0, bytes.Length); }
    }
}

internal sealed class EngineSession
{
    private const uint ExtendedStartupInfoPresent = 0x00080000, CreateUnicodeEnvironment = 0x400, CreateSuspended = 0x4;
    private const uint StartfUseStdHandles = 0x100, StartfUseShowWindow = 0x1;
    private const uint JobObjectLimitKillOnJobClose = 0x2000;
    private static readonly IntPtr PseudoConsoleAttribute = new IntPtr(0x00020016);
    private static readonly string[] BaseEnvironment = {
        "OS", "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE",
        "HOME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "ProgramFiles",
        "ProgramFiles(x86)", "ProgramW6432", "PROCESSOR_ARCHITECTURE", "PSModulePath",
        // Windows credential protection (DPAPI bridge) requires USERNAME; jaytest4 stopped at TOOLS_FAILED without it (11-30).
        "USERNAME", "USERDOMAIN", "COMPUTERNAME", "BRAIN_NO_WRANGLER_LOGIN",
        // Only the prepared proxy context, never NODE_OPTIONS or provider credentials.
        "BRAIN_SETUP_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
        "npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy"
    };
    private IntPtr pseudoConsole, processHandle;
    private SafeFileHandle processJob;
    private bool ownedExited;
    private readonly object processGate = new object();
    private FileStream input, output;
    private EngineTerminal terminal;
    private Task drain, finished;
    private Action pause;
    private Action<int> processExited;
    private bool killOwnedProcessesOnClose, retainOwnedProcessExitProof;
    private int pauseIssued, exitCode;
    private volatile bool exited, exitVerified;

    internal bool HasExited { get { return exited; } }
    // The terminal may still be draining after the engine and its helpers exit.
    // A job assigned before ResumeThread also includes helpers without a broker lease.
    internal bool HasOwnedProcessesExited {
        get {
            lock (processGate) {
                if (ownedExited) return true;
                if (!exited || !exitVerified || processJob == null || processJob.IsInvalid) return false;
                var accounting = new JobAccounting();
                if (!QueryInformationJobObject(processJob, 1, ref accounting, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero) ||
                    accounting.ActiveProcesses != 0) return false;
                ownedExited = true;
                processJob.Dispose();
                return true;
            }
        }
    }
    internal bool HasLiveOwnedProcesses {
        get {
            lock (processGate) {
                if (ownedExited) return false;
                if (processHandle != IntPtr.Zero && WaitForSingleObject(processHandle, 0) == 258) return true;
                if (processJob == null || processJob.IsInvalid || processJob.IsClosed) return false;
                var accounting = new JobAccounting();
                return QueryInformationJobObject(processJob, 1, ref accounting,
                    Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero) && accounting.ActiveProcesses > 0;
            }
        }
    }
    internal bool HasDrained { get { return finished != null && finished.IsCompleted; } }
    internal int ExitCode {
        get { if (!exited) throw new InvalidOperationException("ENGINE_RUNNING"); return exitCode; }
    }

    internal static string SystemPowerShell {
        get { return Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"); }
    }

    internal static IDictionary<string, string> NarrowEnvironment()
    {
        var result = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (string name in BaseEnvironment) {
            string value = Environment.GetEnvironmentVariable(name);
            if (value != null) result[name] = value;
        }
        if (Environment.GetEnvironmentVariable("BRAIN_SETUP_PROXY") != "v1") {
            // A direct context must preserve the original ambient-environment boundary.
            foreach (string name in new[] { "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
                "npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy" }) result.Remove(name);
        }
        // PowerShell supplies its default system/user module path. An ambient override can load unrelated code.
        result.Remove("PSModulePath");
        return result;
    }

    internal static EngineSession Start(EngineLaunch launch)
    {
        if (launch == null || !Path.IsPathRooted(launch.ScriptPath) || !File.Exists(launch.ScriptPath)) {
            if (launch != null && launch.TerminalDrained != null) launch.TerminalDrained(null);
            throw new InvalidOperationException("ENGINE_SOURCE");
        }
        return StartAttached(SystemPowerShell, ScriptArguments(launch.ScriptPath, "Bypass"), launch);
    }

    internal static string[] ScriptArguments(string script, string executionPolicy)
    {
        // Invoke the same file under normal policy enforcement. The command boundary
        // can report a typed policy refusal even when no line of the file could run.
        string path = Path.GetFullPath(script).Replace("'", "''");
        string command = "try { & '" + path + "'; exit $LASTEXITCODE } " +
            "catch [System.Management.Automation.PSSecurityException] { " +
            "[Console]::WriteLine('Engine stop launcher powershell-policy -'); exit 1 }";
        return new[] { "-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", executionPolicy,
            "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(command)) };
    }

    internal static EngineSession StartAttached(string executable, IEnumerable<string> arguments, EngineLaunch launch)
    {
        try { return StartAttachedCore(executable, arguments, launch); }
        catch { if (launch != null && launch.TerminalDrained != null) launch.TerminalDrained(null); throw; }
    }

    private static EngineSession StartAttachedCore(string executable, IEnumerable<string> arguments, EngineLaunch launch)
    {
        if (!Environment.Is64BitProcess || !SupportedWindows()) throw new InvalidOperationException("ENGINE_WINDOWS_BUILD");
        if (launch == null || !Path.IsPathRooted(executable) || !File.Exists(executable) || !Path.IsPathRooted(launch.WorkingDirectory) ||
            !Directory.Exists(launch.WorkingDirectory)) throw new InvalidOperationException("ENGINE_SOURCE");
#if SETUP_TEST
        if (launch.TestDiagnostics != null) {
            var diagnostics = launch.TestDiagnostics;
            var capture = launch.CaptureTerminal;
            var onExit = launch.ProcessExited;
            launch.CaptureTerminal = (text, count) => {
                diagnostics.Append(text, count);
                if (capture != null) capture(text, count);
            };
            launch.ProcessExited = code => {
                diagnostics.NoteExit(code);
                if (onExit != null) onExit(code);
            };
        }
#endif
        var session = new EngineSession { pause = launch.Pause, processExited = launch.ProcessExited,
            killOwnedProcessesOnClose = launch.KillOwnedProcessesOnClose,
            retainOwnedProcessExitProof = launch.RetainOwnedProcessExitProof };
        try {
            session.CreateConsole();
            session.terminal = new EngineTerminal(session.input, launch.ObserveTerminal, launch.CaptureTerminal);
            session.drain = Task.Factory.StartNew(() => session.Drain(launch.TerminalLost), CancellationToken.None,
                TaskCreationOptions.LongRunning, TaskScheduler.Default);
            session.Launch(executable, arguments, launch);
            session.finished = Task.Factory.StartNew(() => session.WaitAndClose(launch.TerminalDrained), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            return session;
        } catch {
            if (launch.KillOwnedProcessesOnClose) session.StopOwnedProcesses();
            if (session.processHandle != IntPtr.Zero) {
                // Only a child that failed to enter host ownership can reach this path.
                TerminateProcess(session.processHandle, 125);
            }
            session.CloseNative();
            throw;
        }
    }

    internal void StopAttachedProcess()
    {
        lock (processGate) {
            if (!exited && processHandle != IntPtr.Zero) TerminateProcess(processHandle, 125);
        }
    }

    internal void StopOwnedProcesses()
    {
        lock (processGate) {
            if (processJob != null && !processJob.IsInvalid && !processJob.IsClosed)
                TerminateJobObject(processJob, 125);
        }
    }

    internal void RequestPause()
    {
        if (Interlocked.Exchange(ref pauseIssued, 1) != 0) return;
        terminal.Pause();
        if (pause != null) pause();
    }

    // Safe to call repeatedly and from the UI. The waiter owns the handles until it caches the exit code.
    internal Task DisposeAfterDrain() { return finished; }

    private void CreateConsole()
    {
        SafeFileHandle consoleIn, hostIn, hostOut, consoleOut;
        Check(CreatePipe(out consoleIn, out hostIn, IntPtr.Zero, 0));
        using (consoleIn) {
            try { input = new FileStream(hostIn, FileAccess.Write, 1); }
            catch { hostIn.Dispose(); throw; }
            Check(CreatePipe(out hostOut, out consoleOut, IntPtr.Zero, 0));
            using (consoleOut) {
                try { output = new FileStream(hostOut, FileAccess.Read, 4096); }
                catch { hostOut.Dispose(); throw; }
                Marshal.ThrowExceptionForHR(CreatePseudoConsole(new Coord { X = 132, Y = 40 }, consoleIn, consoleOut, 0, out pseudoConsole));
            }
        }
    }

    private void Launch(string executable, IEnumerable<string> arguments, EngineLaunch launch)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) throw new InvalidOperationException("ENGINE_STARTUP_ATTRIBUTES");
        IntPtr list = Marshal.AllocHGlobal(size);
        IntPtr environment = IntPtr.Zero;
        bool initialized = false;
        try {
            Check(InitializeProcThreadAttributeList(list, 1, 0, ref size));
            initialized = true;
            Check(UpdateProcThreadAttribute(list, 0, PseudoConsoleAttribute, pseudoConsole, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            var start = new StartupInfoEx { Attributes = list };
            start.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            start.Startup.Flags = StartfUseStdHandles | StartfUseShowWindow;
            start.Startup.ShowWindow = 0; // SW_HIDE; ConPTY still supplies all three TTY handles.
            var command = new StringBuilder(QuoteArgument(executable));
            foreach (string argument in arguments) command.Append(' ').Append(QuoteArgument(argument));
            environment = Marshal.StringToHGlobalUni(EnvironmentBlock(launch.Environment));
            ProcessInfo created;
            Check(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false,
                ExtendedStartupInfoPresent | CreateUnicodeEnvironment | CreateSuspended, environment, launch.WorkingDirectory, ref start, out created));
            processHandle = created.Process;
            int processId = checked((int)created.ProcessId);
            try {
                // The default job only observes. Disposable warmup jobs are held by
                // the engine itself, so its death closes the last handle and stops
                // just that warmup tree, including descendants without a lease.
                processJob = CreateJobObjectW(IntPtr.Zero, null);
                Check(!processJob.IsInvalid);
                if (killOwnedProcessesOnClose) {
                    var limits = new JobLimits();
                    limits.Basic.LimitFlags = JobObjectLimitKillOnJobClose;
                    if (launch.BelowNormalPriority) {
                        limits.Basic.LimitFlags |= 0x20; // JOB_OBJECT_LIMIT_PRIORITY_CLASS
                        limits.Basic.PriorityClass = 0x4000; // BELOW_NORMAL_PRIORITY_CLASS
                    }
                    Check(SetInformationJobObject(processJob, 9, ref limits, Marshal.SizeOf(typeof(JobLimits))));
                }
                Check(AssignProcessToJobObject(processJob, processHandle));
                if (launch.ProcessCreated != null) launch.ProcessCreated(processId);
                if (launch.RegisterKit != null) launch.RegisterKit(ProcessIdentity.Read(processId, processHandle));
                Check(ResumeThread(created.Thread) != UInt32.MaxValue);
            } finally { CloseHandle(created.Thread); }
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
        }
    }

    internal static string QuoteArgument(string value)
    {
        if (value == null || value.IndexOf('\0') >= 0) throw new InvalidOperationException("ENGINE_ARGUMENT");
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value) {
            if (character == '\\') { slashes++; continue; }
            quoted.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            quoted.Append(character);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static string EnvironmentBlock(IDictionary<string, string> additions)
    {
        var values = new SortedDictionary<string, string>(NarrowEnvironment(), StringComparer.OrdinalIgnoreCase);
#if SETUP_TEST
        TestSetup.AddEngineEnvironment(values);
#endif
        if (additions != null) {
            foreach (var item in additions) {
                if (String.IsNullOrEmpty(item.Key) || item.Key.IndexOfAny(new[] { '=', '\0' }) >= 0 ||
                    item.Value == null || item.Value.IndexOf('\0') >= 0) throw new InvalidOperationException("ENGINE_ENV");
                values[item.Key] = item.Value;
            }
        }
        var block = new StringBuilder();
        foreach (var item in values) block.Append(item.Key).Append('=').Append(item.Value).Append('\0');
        return block.Append('\0').ToString();
    }

    private void Drain(Action lost)
    {
        byte[] bytes = new byte[4096];
        try {
            int read;
            while ((read = output.Read(bytes, 0, bytes.Length)) != 0) {
                try { terminal.Decode(bytes, read, false); }
                catch {
                    terminal.Pause();
                    if (lost != null) lost();
                }
                Array.Clear(bytes, 0, read);
            }
            terminal.Decode(bytes, 0, true);
        } catch (IOException) {
            if (!exited && lost != null) lost();
        } finally { Array.Clear(bytes, 0, bytes.Length); }
    }

    private void WaitAndClose(Action<int?> terminalDrained)
    {
        int? observedExit = null;
        try {
            int code;
            uint wait = WaitForSingleObject(processHandle, UInt32.MaxValue);
            exitVerified = wait == 0;
            if (exitVerified && GetExitCodeProcess(processHandle, out code)) observedExit = code;
            exitCode = observedExit ?? 125;
        } finally {
            exited = true;
            // An inherited pipe/ConPTY handle may outlive the engine. Revoke its
            // grant before waiting for terminal drain, independently of helpers.
            try { if (exitVerified && processExited != null) processExited(exitCode); }
            finally {
                try { CloseNative(); }
                finally { if (terminalDrained != null) terminalDrained(observedExit); }
            }
        }
    }


    private void CloseNative()
    {
        if (killOwnedProcessesOnClose && !retainOwnedProcessExitProof && processJob != null) processJob.Dispose();
        try {
            if (pseudoConsole != IntPtr.Zero) {
                ClosePseudoConsole(pseudoConsole);
                pseudoConsole = IntPtr.Zero;
            }
            if (drain != null) drain.GetAwaiter().GetResult();
        } finally {
            if (output != null) output.Dispose();
            if (input != null) input.Dispose();
            lock (processGate) {
                if (processHandle != IntPtr.Zero) { CloseHandle(processHandle); processHandle = IntPtr.Zero; }
            }
        }
    }

    private static bool SupportedWindows()
    {
        var version = new OsVersion { Size = Marshal.SizeOf(typeof(OsVersion)) };
        return RtlGetVersion(ref version) == 0 && version.Major >= 10 && version.Build >= 17763;
    }

    private static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }

    [StructLayout(LayoutKind.Sequential)] private struct Coord { public short X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct OsVersion
    {
        public int Size, Major, Minor, Build, Platform;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, StdIn, StdOut, StdErr;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobAccounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobBasicLimits {
        public long ProcessUserTime, JobUserTime;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobIoCounters {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits {
        public JobBasicLimits Basic;
        public JobIoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("ntdll.dll")] private static extern int RtlGetVersion(ref OsVersion version);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr attributes, uint size);
    [DllImport("kernel32.dll")] private static extern int CreatePseudoConsole(Coord size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll")] private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr security, IntPtr threadSecurity,
        bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(SafeFileHandle job, uint exit);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(SafeFileHandle job, int information, ref JobAccounting accounting, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(SafeFileHandle job, int information, ref JobLimits limits, int length);
}

