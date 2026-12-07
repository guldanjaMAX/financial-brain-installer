using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

internal sealed class FakeRequestProcessor {
    internal readonly List<string> Calls = new List<string>();
    internal bool Busy, EndFails;
    internal string Actual;
    public void OpenConnection2(string appId, string name, int connection) { Calls.Add("Open"); }
    public string BeginSession(string company, int mode) {
        Calls.Add("Begin:" + company + ":" + mode);
        if (Busy) throw new COMException("synthetic busy", unchecked((int)0x8004040A));
        return "fake ticket";
    }
    public string GetCurrentCompanyFileName(string ticket) { Calls.Add("File"); return Actual; }
    public void EndSession(string ticket) { Calls.Add("End"); if (EndFails) throw new Exception(); }
    public void CloseConnection() { Calls.Add("Close"); }
}

internal static class FakeReaderSessionTest {
    private static void Case(string company, FakeRequestProcessor processor, bool allowed, string code, string calls) {
        string observed = null;
        try {
            Reader.RunSession(processor.GetType(), processor, company,
                ticket => { processor.Calls.Add("ReadOnly"); if (!allowed) throw new ReaderFailure("EFFECTIVE_READONLY_REQUIRED"); },
                ticket => processor.Calls.Add("Capture"));
        } catch (ReaderFailure failure) { observed = failure.Code; }
        if (observed != code || string.Join(",", processor.Calls) != calls)
            throw new Exception("Unexpected fake session lifecycle: " + observed + " / " + string.Join(",", processor.Calls));
    }

    public static int Main() {
        const string company = @"C:\Synthetic\Books.qbw";
        const string begin = "Open,Begin:" + company + ":2";
        Case(company, new FakeRequestProcessor { Actual = @"C:\Synthetic\Other.qbw" }, true,
            "QBD_COMPANY_FILE_MISMATCH", begin + ",ReadOnly,File,End,Close");
        Case(company, new FakeRequestProcessor { Busy = true }, true,
            "SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION", begin + ",Close");
        Case(company, new FakeRequestProcessor { Actual = company }, true,
            null, begin + ",ReadOnly,File,Capture,End,Close");
        Case(company, new FakeRequestProcessor { Actual = company }, false,
            "EFFECTIVE_READONLY_REQUIRED", begin + ",ReadOnly,End,Close");
        Case(company, new FakeRequestProcessor { Actual = company, EndFails = true }, true,
            "SDK_SESSION_CLEANUP_FAILED", begin + ",ReadOnly,File,Capture,End,Close");
        Console.WriteLine("FAKE_READER_SESSIONS_PASS 5/5");
        return 0;
    }
}
