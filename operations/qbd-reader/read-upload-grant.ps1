# The sender supplies the locator on stdin and captures stdout in memory.
$ErrorActionPreference = 'Stop'
try {
    $target = [Console]::In.ReadToEnd()
    if ($target -cnotmatch '\A[A-Za-z0-9/_-]{1,160}\z') { throw 'Invalid locator' }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ReportUploadGrant {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr result);

    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr result);

    public static string Read(string target) {
        IntPtr result;
        if (!CredRead(target, 1, 0, out result)) throw new InvalidOperationException();
        try {
            var item = (Credential)Marshal.PtrToStructure(result, typeof(Credential));
            // The existing grant command emits 43 base64url characters.
            if (item.CredentialBlob == IntPtr.Zero ||
                (item.CredentialBlobSize != 86 && item.CredentialBlobSize != 88) ||
                (item.CredentialBlobSize == 88 && Marshal.ReadInt16(item.CredentialBlob, 86) != 0))
                throw new InvalidOperationException();
            return Marshal.PtrToStringUni(item.CredentialBlob, 43);
        } finally {
            CredFree(result);
        }
    }
}
'@
    $grant = [ReportUploadGrant]::Read($target)
    if ($grant -cnotmatch '\A[A-Za-z0-9_-]{43}\z') { throw 'Invalid upload grant' }
    [Console]::Out.Write($grant)
} catch {
    exit 1
}
