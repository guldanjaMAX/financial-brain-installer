// Disposable GitHub Windows runner only. No UAC changes, filtered admin tokens,
// third-party downloads, credential helpers, services or scheduled tasks.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

public static class HostedDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string reserved, desktop, title;
        public int x, y, width, height, charsX, charsY, fill, flags;
        public short show, reservedSize; public IntPtr reservedBytes, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION {
        public IntPtr process, thread; public int pid, tid;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcessWithLogonW(string user, string domain, string password, uint logonFlags,
        string application, StringBuilder command, uint creationFlags, IntPtr environment,
        string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetUserObjectInformationW(IntPtr handle, int kind, IntPtr buffer, uint size, out uint needed);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr OpenWindowStationW(string name, bool inherit, uint access);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseWindowStation(IntPtr handle);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr handle);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string className, string title);
    [DllImport("user32.dll", SetLastError=true)] static extern bool GetUserObjectSecurity(IntPtr handle, ref uint info, [Out] byte[] data, uint length, out uint needed);
    [DllImport("user32.dll", SetLastError=true)] static extern bool SetUserObjectSecurity(IntPtr handle, ref uint info, byte[] data);
    static void Check(bool ok, string stage) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), "E2E_NATIVE_" + stage);
    }
    public static string ObjectName(IntPtr handle) {
        if (handle == IntPtr.Zero) throw new InvalidOperationException("E2E_DESKTOP_HANDLE_UNAVAILABLE");
        uint needed; GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out needed);
        if (needed == 0 || needed > 4096) throw new InvalidOperationException("E2E_DESKTOP_NAME_UNAVAILABLE");
        IntPtr data = Marshal.AllocHGlobal((int)needed);
        try { Check(GetUserObjectInformationW(handle, 2, data, needed, out needed), "OBJECT_NAME"); return Marshal.PtrToStringUni(data); }
        finally { Marshal.FreeHGlobal(data); }
    }
    public static string Station() { return ObjectName(GetProcessWindowStation()); }
    public static string Desktop() { return ObjectName(GetThreadDesktop(GetCurrentThreadId())); }
    public static int Integrity(IntPtr process) {
        IntPtr token; Check(OpenProcessToken(process, 8, out token), "OPEN_TOKEN");
        try {
            int needed; GetTokenInformation(token, 25, IntPtr.Zero, 0, out needed); // TokenIntegrityLevel
            if (needed <= 0 || needed > 65536) throw new InvalidOperationException("E2E_TOKEN_LABEL_UNAVAILABLE");
            IntPtr data = Marshal.AllocHGlobal(needed);
            try {
                Check(GetTokenInformation(token, 25, data, needed, out needed), "TOKEN_INTEGRITY");
                string sid = new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value;
                return int.Parse(sid.Substring(sid.LastIndexOf('-') + 1), System.Globalization.CultureInfo.InvariantCulture);
            } finally { Marshal.FreeHGlobal(data); }
        } finally { CloseHandle(token); }
    }
    public static string ProcessSid(IntPtr process) {
        IntPtr token; Check(OpenProcessToken(process, 8, out token), "OPEN_IDENTITY_TOKEN");
        try { using (var identity = new WindowsIdentity(token)) { return identity.User.Value; } }
        finally { CloseHandle(token); }
    }
    public static byte[] Grant(IntPtr handle, string sid, int mask) {
        uint info = 4, needed; // DACL_SECURITY_INFORMATION only; preserve owner/SACL.
        GetUserObjectSecurity(handle, ref info, null, 0, out needed);
        if (needed == 0 || needed > 65536) throw new InvalidOperationException("E2E_DESKTOP_DACL_UNAVAILABLE");
        byte[] original = new byte[needed];
        Check(GetUserObjectSecurity(handle, ref info, original, needed, out needed), "READ_DACL");
        var sd = new RawSecurityDescriptor(original, 0);
        if (sd.DiscretionaryAcl == null) throw new InvalidOperationException("E2E_DESKTOP_NULL_DACL");
        // Keep existing denials ahead of the new account-specific allowance.
        sd.DiscretionaryAcl.InsertAce(sd.DiscretionaryAcl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
            mask, new SecurityIdentifier(sid), false, null));
        byte[] updated = new byte[sd.BinaryLength]; sd.GetBinaryForm(updated, 0);
        Check(SetUserObjectSecurity(handle, ref info, updated), "GRANT_DESKTOP");
        return original;
    }
    public static void Restore(IntPtr handle, byte[] original) {
        uint info = 4; Check(SetUserObjectSecurity(handle, ref info, original), "RESTORE_DACL");
    }
    public static int Launch(string user, string password, string executable, string arguments, string directory) {
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.desktop = @"winsta0\default";
        si.flags = 1; si.show = 0; // Hide console; UI forms explicitly show themselves.
        var command = new StringBuilder("\"" + executable + "\" " + arguments);
        if (command.Length >= 1024) throw new InvalidOperationException("E2E_LOGON_COMMAND_TOO_LONG");
        PROCESS_INFORMATION pi;
        // LOGON_WITH_PROFILE; NULL environment uses this user's profile, never the runner's secrets.
        Check(CreateProcessWithLogonW(user, Environment.MachineName, password, 1, executable,
            command, 0x08000000, IntPtr.Zero, directory, ref si, out pi), "CREATE_PROCESS_WITH_LOGON");
        try { return pi.pid; } finally { CloseHandle(pi.thread); CloseHandle(pi.process); }
    }
}
