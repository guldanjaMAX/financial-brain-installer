using System;
using System.IO;

internal static class EngineStartupTool
{
    public static int Main(string[] args)
    {
        string name = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();
        if (name == "node" && args.Length == 2 && args[0] == "-p" && args[1].StartsWith("JSON.stringify(")) {
            Console.WriteLine("{\"major\":24,\"version\":\"24.0.0\",\"arch\":\"x64\",\"platform\":\"win32\"}");
            return 0;
        }
        if (name == "git" && args.Length == 1 && args[0] == "--version") {
            Console.WriteLine("git version 2.56.1");
            return 0;
        }
        if (name == "claude" && args.Length == 2 && args[0] == "auth" && args[1] == "status") {
            string marker = Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), "fixture-claude-status");
            if (File.Exists(marker)) return 1;
            File.WriteAllText(marker, "first status checked");
            return 0;
        }
        return 99;
    }
}
