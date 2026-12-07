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
    const uint CreateBreakawayFromJob = 0x01000000;
    const int AccessDenied = 5;
    const int UseStdHandles = 0x00000100;
    const int ExtendedJobLimits = 9;
    const uint KillOnJobClose = 0x00002000;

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

    [StructLayout(LayoutKind.Sequential)]
    struct BasicJobLimits
    {
        public long ProcessUserTime, JobUserTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits
    {
        public BasicJobLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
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
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref JobLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static int Run(string application, string commandLine, string[] variables)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception();
        IntPtr attributes = Marshal.AllocHGlobal(size);
        IntPtr policy = Marshal.AllocHGlobal(sizeof(int));
        IntPtr environment = IntPtr.Zero;
        IntPtr job = IntPtr.Zero;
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
            uint flags = CreateSuspended | ExtendedStartupInfoPresent | CreateUnicodeEnvironment;
            // Some assistant hosts allow leaving their job. Request it so
            // their limits do not follow the verified desktop breakaway.
            if (!CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
                true, flags | CreateBreakawayFromJob, environment, IntPtr.Zero, ref startup, out child))
            {
                int error = Marshal.GetLastWin32Error();
                if (error != AccessDenied) throw new Win32Exception(error);
                if (!CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
                    true, flags, environment, IntPtr.Zero, ref startup, out child)) throw new Win32Exception();
            }
            bool resumed = false;
            try
            {
                uint packageLength = 0;
                if (GetPackageFullName(child.Process, ref packageLength, null) != NoPackage) return -1;
                // A closed assistant shell must release the update lock and
                // stop its npm/updater descendants before a fresh attempt.
                job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
                if (job == IntPtr.Zero) throw new Win32Exception();
                JobLimits limits = new JobLimits();
                limits.Basic.Flags = KillOnJobClose;
                if (!SetInformationJobObject(job, ExtendedJobLimits, ref limits, Marshal.SizeOf(typeof(JobLimits))) ||
                    !AssignProcessToJobObject(job, child.Process)) throw new Win32Exception();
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
            if (job != IntPtr.Zero) CloseHandle(job);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(environment);
            Marshal.FreeHGlobal(policy);
            Marshal.FreeHGlobal(attributes);
        }
    }
}
