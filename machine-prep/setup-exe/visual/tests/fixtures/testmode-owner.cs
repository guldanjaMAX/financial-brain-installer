using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
internal static class TestModeOwnerProbe
{
    static int checks,launches;
    static void Check(bool value) {if(!value)throw new Exception("OWNER_TEST_BOUNDARY");checks++;}
    public static int Main(string[] args) {
        try {
            string exe=Path.GetFullPath(args[0]),home=Path.GetFullPath(args[1]);
            Environment.SetEnvironmentVariable("HOME",home);Environment.SetEnvironmentVariable("USERPROFILE",home);
            Environment.SetEnvironmentVariable("BRAIN_NO_WRANGLER_LOGIN","1");
            string once=Path.Combine(home,"ignored.once");File.WriteAllText(once,"synthetic unopened one-shot fixture");
            string result=Path.Combine(home,"must-not-exist.json");
            // 18p owner parity: the inherited --render-screens/--test-native-recovery diagnostics stay
            // in the owner build exactly as 18p has them; only the new TEST switch must be absent.
            foreach(string flag in new[]{"--test-autopilot","--test-autopilot-short","--setup-test-unknown"}) {
                string arguments=flag=="--test-autopilot" ? flag+" \""+once+"\" \""+result+"\"" :
                    flag=="--test-autopilot-short" ? "--test-autopilot \""+once+"\"" : flag;
                var info=new ProcessStartInfo(exe,arguments) {
                    UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true
                };
                info.EnvironmentVariables["BRAIN_SETUP_TEST_AUTH"]="api-key-v1";
                info.EnvironmentVariables["BRAIN_SETUP_TEST_ANTHROPIC_FILE"]=once;
                info.EnvironmentVariables["CLOUDFLARE_API_TOKEN"]="SYNTHETIC_CF_SENTINEL_"+new string('x',40);
                info.EnvironmentVariables["ANTHROPIC_API_KEY"]="sk-ant-SYNTHETIC_"+new string('y',40);
                using(var child=Process.Start(info)) {
                    launches++;var output=child.StandardOutput.ReadToEndAsync();var error=child.StandardError.ReadToEndAsync();
                    Check(child.WaitForExit(10000));Check(child.ExitCode==2);
                    Check(output.Result==""&&error.Result=="");
                }
                Check(File.ReadAllText(once)=="synthetic unopened one-shot fixture"&&!File.Exists(result));
            }
            var owner=Assembly.Load(File.ReadAllBytes(exe));
            using(var zip=owner.GetManifestResourceStream("bundle.zip"))
            using(var archive=new ZipArchive(zip,ZipArchiveMode.Read)) {
                var entry=archive.GetEntry("VisualHost.dll");Check(entry!=null);
                using(var input=entry.Open())using(var copy=new MemoryStream()) {
                    input.CopyTo(copy);var host=Assembly.Load(copy.ToArray());Check(host.GetType("TestSetup",false)==null);
                    Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH","api-key-v1");
                    Environment.SetEnvironmentVariable("CLOUDFLARE_API_TOKEN","SYNTHETIC_CF_SENTINEL");
                    Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY","sk-ant-SYNTHETIC_SENTINEL");
                    Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_ANTHROPIC_FILE",once);
                    var method=host.GetType("EngineSession",true).GetMethod("NarrowEnvironment",BindingFlags.Static|BindingFlags.NonPublic);
                    Check(method!=null);var values=(IDictionary<string,string>)method.Invoke(null,null);
                    foreach(string name in new[]{"BRAIN_SETUP_TEST_AUTH","CLOUDFLARE_API_TOKEN","ANTHROPIC_API_KEY","BRAIN_SETUP_TEST_ANTHROPIC_FILE"})Check(!values.ContainsKey(name));
                }
            }
            Check(launches==3);Console.WriteLine("PASS "+checks+"/"+checks+" owner checks; rejected-processes=3; engine=0; browser=0");return 0;
        } catch {Console.Error.WriteLine("SETUP_TEST_OWNER_FAILED");return 1;}
    }
}
