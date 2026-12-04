using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.Serialization;
using System.Web.Script.Serialization;

// Offline reflection probe of the compiled TEST writer. No journey constructor,
// WebView, credential lookup, process launch, network or owner corpus.
internal static class AnswerLeadEvidenceProbe
{
    static int checks;
    static void Check(bool yes) {if(!yes)throw new Exception("ANSWER_EVIDENCE_PROBE");checks++;}
    static Dictionary<string,object> Payload() {
        return new Dictionary<string,object> {
            {"schema",1},{"stage","document"},{"route","document"},
            {"leadLine","[redacted] USD 731.29 [redacted]"},{"truncated",false},
            {"figures",new ArrayList {new Dictionary<string,object> {
                {"section","lead"},{"minor",73129},{"origin","target"}}}}};
    }
    static void Put(object instance,string name,object value) {
        instance.GetType().GetField(name,BindingFlags.Instance|BindingFlags.NonPublic).SetValue(instance,value);
    }
    public static int Main(string[] args) {
        try {
            string directory=Path.GetFullPath(args[1]);
            if(Directory.Exists(directory)||File.Exists(directory))throw new Exception("FRESH_OUTPUT_REQUIRED");
            Directory.CreateDirectory(directory);
            var assembly=Assembly.LoadFrom(Path.GetFullPath(args[0]));
            var setupType=assembly.GetType("TestSetup",true);
            object setup=setupType.GetConstructors(BindingFlags.Instance|BindingFlags.NonPublic)[0]
                .Invoke(new object[]{null,null,null,null,null,null});
            var type=assembly.GetType("TestOwnerJourney",true);
            object writer=FormatterServices.GetUninitializedObject(type);
            Put(writer,"setup",setup);Put(writer,"json",new JavaScriptSerializer());
            Put(writer,"evidenceDirectory",directory);Put(writer,"evidencePrefix","fixture-result.json.answer-lead-");
            var method=type.GetMethod("WriteAnswerEvidence",BindingFlags.Instance|BindingFlags.NonPublic);
            Check(method!=null);
            method.Invoke(writer,new object[]{Payload()});
            string path=Path.Combine(directory,"fixture-result.json.answer-lead-document.json");
            string saved=File.ReadAllText(path);Check(saved.Contains("73129")&&!saved.Contains("confidence"));
            int rejected=0;
            foreach(string mutation in new[]{"duplicate","raw","stage","route","origin","number","fraction","section","count","fields"}) {
                var p=Payload();
                if(mutation!="duplicate")p["stage"]="money";
                if(mutation=="raw")p["leadLine"]="arbitrary source text";
                if(mutation=="stage")p["stage"]="../outside";
                if(mutation=="route")p["route"]="unknown-route";
                var row=(Dictionary<string,object>)((ArrayList)p["figures"])[0];
                if(mutation=="origin")row["origin"]="unverified";
                if(mutation=="number")row["minor"]=9007199254740992L;
                if(mutation=="fraction")row["minor"]=1.25m;
                if(mutation=="section")row["section"]="unknown";
                if(mutation=="fields")p["path"]="outside.json";
                if(mutation=="count")for(int n=0;n<128;n++)((ArrayList)p["figures"]).Add(row);
                string expected=mutation=="raw"?"TEST_EVIDENCE_LINE":mutation=="stage"?"TEST_EVIDENCE_STAGE":
                    mutation=="route"?"TEST_EVIDENCE_ROUTE":mutation=="origin"?"TEST_EVIDENCE_ORIGIN":
                    mutation=="number"||mutation=="fraction"?"TEST_EVIDENCE_NUMBER":mutation=="section"?"TEST_EVIDENCE_SECTION":
                    mutation=="count"?"TEST_EVIDENCE_FIGURES":"CONTROL_FIELDS";
                bool refused=false;
                try {method.Invoke(writer,new object[]{p});}catch(TargetInvocationException error){
                    Check(mutation=="duplicate"?error.InnerException is IOException:error.InnerException.Message==expected);
                    refused=true;rejected++;
                }
                Check(refused);Check(File.ReadAllText(path)==saved);Check(Directory.GetFiles(directory).Length==1);
            }
            Check(rejected==10);
            var money=Payload();money["stage"]="money";
            // Both JSON array representations accepted by the native bridge.
            money["figures"]=((ArrayList)money["figures"]).ToArray();
            method.Invoke(writer,new object[]{money});Check(Directory.GetFiles(directory).Length==2);
            Console.WriteLine("PASS "+checks+" native evidence checks; rejected=10; browser=0; network=0");return 0;
        } catch {Console.Error.WriteLine("ANSWER_EVIDENCE_NATIVE_FAILED");return 1;}
    }
}
