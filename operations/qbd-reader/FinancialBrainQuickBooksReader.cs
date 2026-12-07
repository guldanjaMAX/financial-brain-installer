// Financial Brain QuickBooks Reader (read-only).
// The ONLY process that calls the QuickBooks Desktop SDK for the read-only reader pilot. QuickBooks judges the
// publisher of the process that makes the COM calls, so these bytes are what gets Authenticode-signed.
// The PowerShell reader keeps query planning, spool and proof logic and hands this process one request file at a
// time over stdin. Protocol (ASCII lines):
//   start:  FinancialBrainQuickBooksReader.exe --company <file.qbw> --spool <private dir> [--allow-proof-write]
//   out:    READY {"readOnly":true,"preferencesObeyed":true,"unattendedRequired":true,"personalDataNotNeeded":true,"companyFileVerified":true}
//   in:     <spool>\rq-NNNNN.xml<TAB><spool>\rs-NNNNN.xml     out: OK
//   in:     END (or end of input)                              -> EndSession, CloseConnection, exit 0
//   error:  ERR <CODE> 0x<HRESULT>, exit 1. Never prints SDK or company contents.
// Build: csc /platform:x86 (QBXMLRP2 is a 32-bit in-process server). C# 5 only (framework csc).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using ITypeInfo = System.Runtime.InteropServices.ComTypes.ITypeInfo;
using ITypeLib = System.Runtime.InteropServices.ComTypes.ITypeLib;
using TYPEATTR = System.Runtime.InteropServices.ComTypes.TYPEATTR;
using TYPEKIND = System.Runtime.InteropServices.ComTypes.TYPEKIND;
using VARDESC = System.Runtime.InteropServices.ComTypes.VARDESC;
using VARKIND = System.Runtime.InteropServices.ComTypes.VARKIND;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Xml;

[assembly: AssemblyTitle("Financial Brain QuickBooks Reader (read-only)")]
[assembly: AssemblyDescription("Financial Brain QuickBooks Reader (read-only)")]
[assembly: AssemblyCompany("Financial Brain LLC")]
[assembly: AssemblyProduct("Financial Brain QuickBooks Reader (read-only)")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Financial Brain LLC")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]
[assembly: ComVisible(false)]

[ComImport, Guid("00020400-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IReaderDispatch {
    void GetTypeInfoCount(out uint count);
    void GetTypeInfo(uint index, uint locale, out ITypeInfo info);
}

// QBXMLRP2's AuthPreferences answers IDispatch with the RequestProcessor type info, so late binding fails.
// Bind IAuthPreferences by vtable (field-proven 12-04).
[ComImport, Guid("4277578A-9687-4EBC-8586-1CA4759B17C3"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
internal interface IReaderAuthPreferences {
    [return: MarshalAs(UnmanagedType.VariantBool)] bool WasAuthPreferencesObeyed([MarshalAs(UnmanagedType.BStr)] string ticket);
    [return: MarshalAs(UnmanagedType.VariantBool)] bool GetIsReadOnly([MarshalAs(UnmanagedType.BStr)] string ticket);
    void PutIsReadOnly([MarshalAs(UnmanagedType.VariantBool)] bool value);
    int GetUnattendedModePref([MarshalAs(UnmanagedType.BStr)] string ticket);
    void PutUnattendedModePref(int value);
    int GetPersonalDataPref([MarshalAs(UnmanagedType.BStr)] string ticket);
    void PutPersonalDataPref(int value);
}

internal sealed class ReaderFailure : Exception {
    internal readonly string Code; internal readonly int HResult2;
    internal ReaderFailure(string code) : base(code) { Code = code; HResult2 = 0; }
    internal ReaderFailure(string code, int hresult) : base(code) { Code = code; HResult2 = hresult; }
}

internal static class Reader {
    internal const string AppName = "Financial Brain QuickBooks Reader (read-only)";
    internal const string Version = "1.0.0";
    private const int MaxBytes = 2000000;
    private const int ConnectionLocalQbd = 1;      // same values as the reviewed PowerShell caller
    private const int FileModeDoNotCare = 2;
    private static readonly HashSet<string> Queries = new HashSet<string>(new string[] {
        "CompanyQueryRq", "GeneralSummaryReportQueryRq", "GeneralDetailReportQueryRq", "CheckQueryRq", "DepositQueryRq",
        "BillQueryRq", "InvoiceQueryRq", "JournalEntryQueryRq", "CreditCardChargeQueryRq", "ReceivePaymentQueryRq",
        "BillPaymentCheckQueryRq", "CustomerQueryRq", "VendorQueryRq", "AgingReportQueryRq" }, StringComparer.Ordinal);
    private static readonly Regex ProofName = new Regex("\\AFBRO-[0-9a-f]{20}\\z", RegexOptions.CultureInvariant);
    private static bool ExplicitPath(string value) {
        return !string.IsNullOrEmpty(value) && value.IndexOfAny(new char[] { '\r', '\n', '\t', '\0' }) < 0 &&
            (Regex.IsMatch(value, @"\A[A-Za-z]:\\") ||
             Regex.IsMatch(value, @"\A\\\\[^\\?.]+[^\\]*\\[^\\]+\\"));
    }

    [STAThread]
    private static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--version") {
            Console.Out.WriteLine("FinancialBrainQuickBooksReader " + Version + " app=\"" + AppName + "\" x86=" + (IntPtr.Size == 4 ? "true" : "false"));
            return 0;
        }
        if (args.Length == 1 && args[0] == "--self-test") return SelfTest();
        string company = null, spool = null; bool allowProofWrite = false;
        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--company" && i + 1 < args.Length && company == null) company = args[++i];
            else if (args[i] == "--spool" && i + 1 < args.Length && spool == null) spool = args[++i];
            else if (args[i] == "--allow-proof-write" && !allowProofWrite) allowProofWrite = true;
            else return Fail(new ReaderFailure("READER_USAGE"));
        }
        try {
            if (company == null || spool == null) throw new ReaderFailure("READER_USAGE");
            Serve(company, spool, allowProofWrite);
            return 0;
        } catch (ReaderFailure f) { return Fail(f); }
        catch (Exception e) { return Fail(new ReaderFailure("READER_EXE_FAILED", e.HResult)); }
    }

    private static int Fail(ReaderFailure f) {
        Console.Out.WriteLine("ERR " + f.Code + " 0x" + f.HResult2.ToString("X8", CultureInfo.InvariantCulture));
        return 1;
    }

    private static void Serve(string company, string spool, bool allowProofWrite) {
        if (IntPtr.Size != 4) throw new ReaderFailure("READER_X86_REQUIRED");
        if (System.Diagnostics.Process.GetCurrentProcess().SessionId == 0) throw new ReaderFailure("INTERACTIVE_USER_SESSION_REQUIRED");
        if (!ExplicitPath(company) || !company.EndsWith(".qbw", StringComparison.OrdinalIgnoreCase) || !File.Exists(company)) throw new ReaderFailure("COMPANY_FILE_NOT_FOUND");
        if (!ExplicitPath(spool) || !Directory.Exists(spool)) throw new ReaderFailure("SPOOL_FOLDER_REQUIRED");
        company = Path.GetFullPath(company);
        spool = Path.GetFullPath(spool).TrimEnd('\\');
        using (Mutex queue = new Mutex(false, @"Local\FinancialBrain.QuickBooksDesktop.ReadOnlyReader")) {
            bool owned;
            try { owned = queue.WaitOne(0); }
            catch (AbandonedMutexException) { owned = true; }
            if (!owned) throw new ReaderFailure("QBD_READER_ALREADY_RUNNING");
            try { ServeWithProcessor(company, spool, allowProofWrite); }
            finally { queue.ReleaseMutex(); }
        }
    }

    private static void ServeWithProcessor(string company, string spool, bool allowProofWrite) {
        object processor = null; object prefsObject = null;
        try {
            Type type = Type.GetTypeFromProgID("QBXMLRP2.RequestProcessor", false);
            if (type == null) throw new ReaderFailure("QB_SDK_NOT_INSTALLED");
            processor = Activator.CreateInstance(type);
            Dictionary<string, int> enums = ResolveEnums(processor);
            prefsObject = type.InvokeMember("AuthPreferences", BindingFlags.GetProperty, null, processor, null, CultureInfo.InvariantCulture);
            IReaderAuthPreferences prefs = (IReaderAuthPreferences)prefsObject;
            prefs.PutIsReadOnly(true);
            prefs.PutUnattendedModePref(enums["umpRequired"]);
            prefs.PutPersonalDataPref(enums["pdpNotNeeded"]);
            RunSession(type, processor, company, ticket => {
                bool readOnly = prefs.GetIsReadOnly(ticket), obeyed = prefs.WasAuthPreferencesObeyed(ticket);
                bool unattended = prefs.GetUnattendedModePref(ticket) == enums["umpRequired"];
                bool noPersonal = prefs.GetPersonalDataPref(ticket) == enums["pdpNotNeeded"];
                if (!(readOnly && obeyed && unattended && noPersonal)) throw new ReaderFailure("EFFECTIVE_READONLY_REQUIRED");
            }, ticket => ServeRequests(type, processor, ticket, spool, allowProofWrite));
        } finally {
            // The SDK may return the same RCW for the processor and preferences.
            if (prefsObject != null && !ReferenceEquals(prefsObject, processor) && Marshal.IsComObject(prefsObject)) Marshal.ReleaseComObject(prefsObject);
            if (processor != null && Marshal.IsComObject(processor)) Marshal.ReleaseComObject(processor);
        }
    }

    internal static void RunSession(Type type, object processor, string company, Action<string> verifyReadOnly, Action<string> capture) {
        Call(type, processor, "OpenConnection2", "", AppName, ConnectionLocalQbd);
        string ticket = null;
        Exception cleanup = null;
        try {
            try { ticket = (string)Call(type, processor, "BeginSession", company, FileModeDoNotCare); }
            catch (Exception e) { throw new ReaderFailure("SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION", Inner(e).HResult); }
            if (string.IsNullOrEmpty(ticket)) throw new ReaderFailure("SDK_SESSION_TICKET_REQUIRED");
            verifyReadOnly(ticket);
            string actual = (string)Call(type, processor, "GetCurrentCompanyFileName", ticket);
            if (!ExplicitPath(actual) || !string.Equals(Path.GetFullPath(actual), Path.GetFullPath(company), StringComparison.OrdinalIgnoreCase))
                throw new ReaderFailure("QBD_COMPANY_FILE_MISMATCH");
            capture(ticket);
        } finally {
            try { if (!string.IsNullOrEmpty(ticket)) Call(type, processor, "EndSession", ticket); }
            catch (Exception error) { cleanup = error; }
            try { Call(type, processor, "CloseConnection"); }
            catch (Exception error) { cleanup = cleanup ?? error; }
        }
        if (cleanup != null) throw new ReaderFailure("SDK_SESSION_CLEANUP_FAILED", Inner(cleanup).HResult);
    }

    private static void ServeRequests(Type type, object processor, string ticket, string spool, bool allowProofWrite) {
        Console.Out.WriteLine("READY {\"readOnly\":true,\"preferencesObeyed\":true,\"unattendedRequired\":true,\"personalDataNotNeeded\":true,\"companyFileVerified\":true}");
        TextReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        int expected = 0; bool proofWriteUsed = false;
        while (true) {
            string line = input.ReadLine();
            if (line == null || line == "END") break;
            expected++;
            string[] parts = line.Split('\t');
            string stem = expected.ToString("D5", CultureInfo.InvariantCulture);
            if (parts.Length != 2 || parts[0] != spool + "\\rq-" + stem + ".xml" || parts[1] != spool + "\\rs-" + stem + ".xml") throw new ReaderFailure("BROKER_SEQUENCE_INVALID");
            string request = ReadLimited(parts[0]);
            bool proofWrite = CheckRequest(request, allowProofWrite && !proofWriteUsed);
            if (proofWrite) proofWriteUsed = true;
            string response;
            try { response = (string)Call(type, processor, "ProcessRequest", ticket, request); }
            catch (Exception e) { throw new ReaderFailure("SDK_PROCESS_REQUEST_FAILED", Inner(e).HResult); }
            if (response == null || Encoding.UTF8.GetByteCount(response) > MaxBytes) throw new ReaderFailure("SDK_RESPONSE_LIMIT");
            using (FileStream s = new FileStream(parts[1], FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] b = new UTF8Encoding(false).GetBytes(response); s.Write(b, 0, b.Length);
            }
            Console.Out.WriteLine("OK");
        }
    }

    private static Exception Inner(Exception e) { while (e.InnerException != null) e = e.InnerException; return e; }

    private static object Call(Type type, object target, string member, params object[] args) {
        return type.InvokeMember(member, BindingFlags.InvokeMethod, null, target, args, CultureInfo.InvariantCulture);
    }

    private static string ReadLimited(string path) {
        FileInfo info = new FileInfo(path);
        if (!info.Exists || info.Length > MaxBytes || (info.Attributes & FileAttributes.ReparsePoint) != 0) throw new ReaderFailure("BROKER_REQUEST_INVALID");
        return File.ReadAllText(path, new UTF8Encoding(false));
    }

    // Query-only allowlist, one message per request. The only write ever accepted is the read-only proof's single
    // CustomerAdd of a random FBRO- name, and only when started with --allow-proof-write; QuickBooks must refuse it
    // (3263) because the session is read-only. Returns true when that proof write was accepted.
    internal static bool CheckRequest(string text, bool proofWriteAllowed) {
        if (text == null || Encoding.UTF8.GetByteCount(text) > MaxBytes) throw new ReaderFailure("QUERY_ONLY_REQUIRED");
        XmlReaderSettings settings = new XmlReaderSettings();
        settings.DtdProcessing = DtdProcessing.Prohibit; settings.XmlResolver = null; settings.MaxCharactersInDocument = MaxBytes;
        XmlDocument doc = new XmlDocument(); doc.XmlResolver = null;
        try { using (XmlReader r = XmlReader.Create(new StringReader(text), settings)) doc.Load(r); }
        catch (XmlException) { throw new ReaderFailure("QUERY_ONLY_REQUIRED"); }
        XmlElement root = doc.DocumentElement;
        XmlNodeList msgs = doc.SelectNodes("/QBXML/QBXMLMsgsRq");
        XmlNodeList nodes = doc.SelectNodes("/QBXML/QBXMLMsgsRq/*");
        if (root == null || root.Name != "QBXML" || ElementCount(root) != 1 || msgs.Count != 1 || nodes.Count != 1) throw new ReaderFailure("QUERY_ONLY_REQUIRED");
        string name = nodes[0].Name;
        if (Queries.Contains(name)) return false;
        if (proofWriteAllowed && name == "CustomerAddRq") {
            XmlElement add = (XmlElement)nodes[0];
            XmlNodeList n = doc.SelectNodes("/QBXML/QBXMLMsgsRq/CustomerAddRq/CustomerAdd/*");
            XmlNode nm = doc.SelectSingleNode("/QBXML/QBXMLMsgsRq/CustomerAddRq/CustomerAdd/Name");
            if (add.GetAttribute("requestID") == "probe-add" && ElementCount(add) == 1 && n.Count == 1 && nm != null && ProofName.IsMatch(nm.InnerText)) return true;
        }
        throw new ReaderFailure("QUERY_ONLY_REQUIRED");
    }

    private static int ElementCount(XmlNode node) {
        int c = 0; foreach (XmlNode k in node.ChildNodes) if (k.NodeType == XmlNodeType.Element) c++; return c;
    }

    // Enum values come from the installed SDK's own type library, never hard-coded (same as the PowerShell caller).
    private static Dictionary<string, int> ResolveEnums(object processor) {
        ITypeInfo info; ((IReaderDispatch)processor).GetTypeInfo(0, 0, out info);
        ITypeLib lib; int index; info.GetContainingTypeLib(out lib, out index);
        Dictionary<string, int> found = new Dictionary<string, int>(StringComparer.Ordinal);
        HashSet<string> required = new HashSet<string>(new string[] { "umpRequired", "pdpNotNeeded" }, StringComparer.Ordinal);
        try {
            for (int i = 0; i < lib.GetTypeInfoCount(); i++) {
                ITypeInfo item; lib.GetTypeInfo(i, out item); IntPtr attr = IntPtr.Zero;
                try {
                    item.GetTypeAttr(out attr);
                    TYPEATTR a = (TYPEATTR)Marshal.PtrToStructure(attr, typeof(TYPEATTR));
                    if (a.typekind != TYPEKIND.TKIND_ENUM) continue;
                    for (int j = 0; j < a.cVars; j++) {
                        IntPtr ptr = IntPtr.Zero;
                        try {
                            item.GetVarDesc(j, out ptr);
                            VARDESC d = (VARDESC)Marshal.PtrToStructure(ptr, typeof(VARDESC));
                            string name, docString, file; int help;
                            item.GetDocumentation(d.memid, out name, out docString, out help, out file);
                            if (required.Contains(name)) {
                                if (d.varkind != VARKIND.VAR_CONST || found.ContainsKey(name)) throw new ReaderFailure("SDK_ENUM_AMBIGUOUS");
                                found.Add(name, Convert.ToInt32(Marshal.GetObjectForNativeVariant(d.desc.lpvarValue), CultureInfo.InvariantCulture));
                            }
                        } finally { if (ptr != IntPtr.Zero) item.ReleaseVarDesc(ptr); }
                    }
                } finally { if (attr != IntPtr.Zero) item.ReleaseTypeAttr(attr); Marshal.ReleaseComObject(item); }
            }
            if (found.Count != required.Count) throw new ReaderFailure("SDK_ENUM_NOT_FOUND");
            return found;
        } finally { Marshal.ReleaseComObject(lib); Marshal.ReleaseComObject(info); }
    }

    // Offline checks of the request gate (no COM, no QuickBooks). Run in CI before signing.
    private static int SelfTest() {
        string head = "<?xml version=\"1.0\"?><?qbxml version=\"13.0\"?><QBXML><QBXMLMsgsRq onError=\"stopOnError\">";
        string tail = "</QBXMLMsgsRq></QBXML>";
        string add = head + "<CustomerAddRq requestID=\"probe-add\"><CustomerAdd><Name>FBRO-0123456789abcdef0123</Name></CustomerAdd></CustomerAddRq>" + tail;
        int bad = 0;
        bad += Expect(head + "<CompanyQueryRq requestID=\"1\"/>" + tail, false, true);
        bad += Expect(head + "<GeneralDetailReportQueryRq requestID=\"2\"><GeneralDetailReportType>Journal</GeneralDetailReportType></GeneralDetailReportQueryRq>" + tail, false, true);
        bad += Expect(head + "<VendorQueryRq requestID=\"3\" iterator=\"Start\"><MaxReturned>100</MaxReturned></VendorQueryRq>" + tail, false, true);
        bad += Expect(head + "<AgingReportQueryRq requestID=\"4\"><AgingReportType>APAgingSummary</AgingReportType><ReportPeriod><ToReportDate>2026-11-30</ToReportDate></ReportPeriod><ReportAgingAsOf>ReportEndDate</ReportAgingAsOf></AgingReportQueryRq>" + tail, false, true);
        bad += Expect(add, true, true);
        bad += Expect(add, false, false);
        bad += Expect(add.Replace("FBRO-0123456789abcdef0123", "Real Customer"), true, false);
        bad += Expect(add.Replace("probe-add", "x"), true, false);
        bad += Expect(head + "<CheckAddRq requestID=\"3\"/>" + tail, true, false);
        bad += Expect(head + "<CheckModRq requestID=\"3\"/>" + tail, false, false);
        bad += Expect(head + "<TxnDelRq requestID=\"3\"/>" + tail, false, false);
        bad += Expect(head + "<CompanyQueryRq requestID=\"1\"/><CheckQueryRq requestID=\"2\"/>" + tail, false, false);
        bad += Expect("<!DOCTYPE x [<!ENTITY e \"y\">]>" + head + "<CompanyQueryRq/>" + tail, false, false);
        bad += Expect("<QBXML><QBXMLMsgsRq/><QBXMLMsgsRq><CompanyQueryRq/></QBXMLMsgsRq></QBXML>", false, false);
        bad += Expect("not xml", false, false);
        Console.Out.WriteLine(bad == 0 ? "SELF_TEST_PASS 15/15" : "SELF_TEST_FAIL " + bad);
        return bad == 0 ? 0 : 1;
    }

    private static int Expect(string text, bool allowWrite, bool ok) {
        try { CheckRequest(text, allowWrite); return ok ? 0 : 1; }
        catch (ReaderFailure) { return ok ? 1 : 0; }
    }
}
