using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

// Launch the same reviewed install script in an ordinary current-user process.
// Check the new process while it is suspended, before it can run any script.
public static class FinancialBrainDesktopBreakaway
{
    const int NoPackage = 15700;
    const uint CreateSuspended = 0x00000004;
    const uint ExtendedStartupInfoPresent = 0x00080000;
    const int DesktopAppPolicy = 0x00020012;
    const int EnableProcessTreeBreakaway = 0x01;
    const uint CreateUnicodeEnvironment = 0x00000400;
    const int UseStdHandles = 0x00000100;

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx
    {
        public StartupInfo Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, IntPtr currentDirectory,
        ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern int GetPackageFullName(IntPtr process, ref uint length, StringBuilder name);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static int Run(string application, string commandLine, string[] variables)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception();
        IntPtr attributes = Marshal.AllocHGlobal(size);
        IntPtr policy = Marshal.AllocHGlobal(sizeof(int));
        IntPtr environment = IntPtr.Zero;
        bool initialized = false;
        try
        {
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception();
            initialized = true;
            Marshal.WriteInt32(policy, EnableProcessTreeBreakaway);
            if (!UpdateProcThreadAttribute(attributes, 0, (IntPtr)DesktopAppPolicy,
                policy, (IntPtr)sizeof(int), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
            StartupInfoEx startup = new StartupInfoEx();
            startup.Attributes = attributes;
            startup.Info.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Info.Flags = UseStdHandles;
            startup.Info.Stdin = GetStdHandle(-10);
            startup.Info.Stdout = GetStdHandle(-11);
            startup.Info.Stderr = GetStdHandle(-12);
            if (variables != null)
            {
                Array.Sort(variables, StringComparer.OrdinalIgnoreCase);
                environment = Marshal.StringToHGlobalUni(String.Join("\0", variables) + "\0");
            }
            ProcessInformation child;
            if (!CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
                true, CreateSuspended | ExtendedStartupInfoPresent | CreateUnicodeEnvironment,
                environment, IntPtr.Zero, ref startup, out child))
                throw new Win32Exception();
            bool resumed = false;
            try
            {
                uint packageLength = 0;
                if (GetPackageFullName(child.Process, ref packageLength, null) != NoPackage) return -1;
                if (ResumeThread(child.Thread) == uint.MaxValue) throw new Win32Exception();
                resumed = true;
                if (WaitForSingleObject(child.Process, uint.MaxValue) != 0) return 1;
                int exitCode;
                return GetExitCodeProcess(child.Process, out exitCode) ? exitCode : 1;
            }
            finally
            {
                if (!resumed) TerminateProcess(child.Process, 1);
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(environment);
            Marshal.FreeHGlobal(policy);
            Marshal.FreeHGlobal(attributes);
        }
    }
}
