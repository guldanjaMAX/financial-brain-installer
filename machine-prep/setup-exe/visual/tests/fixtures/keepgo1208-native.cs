using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Compile with the real SETUP_TEST receipt class. No Load(), credential API,
// product CLI, browser, network, account or desktop interaction is called.
internal static class KeepGoProbe {
    static int checks;
    static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
    static void Check(bool value){if(!value)throw new Exception("KEEPGO_CHECK");checks++;}
    static Dictionary<string,object> Item(string status,string reason=null){var value=new Dictionary<string,object>{{"status",status}};if(reason!=null)value["reason"]=reason;return value;}
    static TestSetup Setup(string result,bool continuation=true){
        var setup=(TestSetup)Activator.CreateInstance(typeof(TestSetup),BindingFlags.Instance|BindingFlags.NonPublic,null,
            new object[]{null,null,"synthetic-secret-sentinel",null,result,null},null);
        if(continuation)typeof(TestSetup).GetProperty("Journey",BindingFlags.Instance|BindingFlags.NonPublic).SetValue(setup,new Journey(),null);
        return setup;
    }
    sealed class Journey:ITestOwnerJourney {
        public string Folder{get{return null;}}
        public bool ContainsSecret(string text){return false;}
        public object SelectFolder(long revision){throw new NotSupportedException();}
        public object BankValues(string operation){throw new NotSupportedException();}
        public Task OpenEnrollment(System.Windows.Forms.Form owner,string root,Uri address){throw new NotSupportedException();}
        public bool Owns(Uri address){return false;}
        public Task<Dictionary<string,object>> Probe(Uri address){throw new NotSupportedException();}
        public void Dispose(){}
    }
    static Dictionary<string,object> Receipt(bool pass){
        var r=TestJourneyReceipt.Stopped("synthetic-stop");r.Remove("stoppedReason");
        r["pass"]=pass;r["firstAnswerMatched"]=true;r["finishReached"]=true;r["keepGoing"]=true;
        r["firstAnswer"]=Item("PASS");r["bankSave"]=Item("PASS");
        r["bank"]=new Dictionary<string,object>{{"status","PASS"},{"environment","sandbox"},{"accounts",1},{"transactions",1},{"allAssigned",true},{"syncComplete",true}};
        const string next="9999-12-31T23:59:59Z"; // fixed, non-expiring synthetic validation anchor
        r["daily"]=new Dictionary<string,object>{{"status","PASS"},{"folderWatched",true},{"nextRun",next},{"sources",new object[]{new Dictionary<string,object>{{"source","local_folder"},{"owner","daily-task"},{"connected",true},{"scheduled",true},{"nextRun",next}}}}};
        r["folder"]=new Dictionary<string,object>{{"status","PASS"},{"watched",true},{"droppedAfterSchedule",true},{"searchable",true},{"refreshTrigger","brain-daily-run"}};
        r["connector"]=new Dictionary<string,object>{{"status","PASS"},{"ownerPasskey",true},{"pkce",true},{"search",true},{"moneyTool","brain_money_overview"},{"sandboxMoneyTools","excluded-by-product"},{"claudeAiAddConnector","NOT TESTED"}};
        foreach(string key in new[]{"moneyAnswer","documentAnswer"})r[key]=new Dictionary<string,object>{{"status","PASS"},{"fiveParts",true},{"sources",true},{"figureChecked",true},{"missingDisclosed",true}};
        return r;
    }
    static Dictionary<string,object> Read(string path){return Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path));}
    static Dictionary<string,object> Stage(Dictionary<string,object> receipt,string key){return (Dictionary<string,object>)receipt[key];}
    static int Main(string[] args){
        try{
            string dir=args[0];Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_KEEP_GOING","1");
            Check(!Setup(Path.Combine(dir,"owner.json"),false).KeepGoing);
            Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_KEEP_GOING","true");Check(!Setup(Path.Combine(dir,"off.json")).KeepGoing);
            Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_KEEP_GOING","1");
            var good=Setup(Path.Combine(dir,"good.json"));good.FirstAnswerMatched=true;good.BankOutcome="saved";
            good.CompleteJourney(Receipt(true));Check(good.Completed&&Object.Equals(Read(Path.Combine(dir,"good.json"))["pass"],true));
            foreach(string reason in new[]{"finish-checks-timeout","bank-save-failed"}){
                string file=Path.Combine(dir,reason+".json");var setup=Setup(file);setup.FirstAnswerMatched=true;setup.FirstAnswerObserved=true;setup.BankAttempted=true;
                setup.BankOutcome=reason=="bank-save-failed"?"save-failed":"saved";
                if(reason!="bank-save-failed")setup.FirstAnswerFailure=reason;
                setup.CompleteJourney(Receipt(true));var read=Read(file);
                Check(Object.Equals(read["pass"],false));Check(Object.Equals(Stage(read,reason=="bank-save-failed"?"bankSave":"firstAnswer")["status"],"FAIL"));
            }
            var progress=Setup(Path.Combine(dir,"progress.json"));progress.FirstAnswerMatched=true;progress.BankOutcome="saved";
            var partial=Receipt(false);partial["folder"]=Item("FAIL","folder-search-timeout");partial["documentAnswer"]=Item("SKIPPED","needs-folder");
            progress.RememberJourney(partial);Check(File.Exists(Path.Combine(dir,"progress.json.progress.json")));
            progress.Complete(false,"","deadline-200-minutes");var final=Read(Path.Combine(dir,"progress.json"));
            Check(Object.Equals(final["pass"],false)&&Object.Equals(Stage(final,"daily")["status"],"PASS"));
            Check(Object.Equals(Stage(final,"folder")["reason"],"folder-search-timeout"));
            Check(Object.Equals(Stage(final,"documentAnswer")["reason"],"needs-folder"));
            var interrupted=Setup(Path.Combine(dir,"interrupted.json"));interrupted.FirstAnswerMatched=true;interrupted.BankOutcome="saved";
            var active=Receipt(false);active["folder"]=Item("FAIL","stage-incomplete");active["documentAnswer"]=Item("SKIPPED","needs-native");
            interrupted.RememberJourney(active);interrupted.Complete(false,"","deadline-200-minutes");
            Check(Object.Equals(Stage(Read(Path.Combine(dir,"interrupted.json")),"folder")["reason"],"journey-interrupted"));
            var early=Setup(Path.Combine(dir,"early.json"));early.Complete(false,"","recover:control-lost");var stopped=Read(Path.Combine(dir,"early.json"));
            foreach(string key in new[]{"firstAnswer","bankSave","bank","daily","folder","connector","moneyAnswer","documentAnswer"})Check(Object.Equals(Stage(stopped,key)["status"],"SKIPPED"));
            var forged=Receipt(true);forged["folder"]=Item("SKIPPED","needs-daily");int attempts=0;bool rejected=false;
            try{attempts++;TestJourneyReceipt.Validate(forged);}catch(InvalidDataException){rejected=true;}Check(attempts==1&&rejected);
            var secret=Setup(Path.Combine(dir,"secret.json"));secret.FirstAnswerMatched=true;secret.BankOutcome="saved";
            var sensitive=Receipt(false);sensitive["folder"]=Item("FAIL","synthetic-secret-sentinel");attempts=0;rejected=false;
            try{attempts++;secret.RememberJourney(sensitive);}catch(InvalidDataException){rejected=true;}
            Check(attempts==1&&rejected&&!File.Exists(Path.Combine(dir,"secret.json.progress.json")));
            Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_KEEP_GOING",null);
            var legacy=Receipt(true);legacy.Remove("keepGoing");legacy.Remove("firstAnswer");legacy.Remove("bankSave");TestJourneyReceipt.Validate(legacy);checks++;
            var old=Setup(Path.Combine(dir,"legacy.json"));old.FirstAnswerMatched=true;old.CompleteJourney(legacy);
            Check(!Read(Path.Combine(dir,"legacy.json")).ContainsKey("keepGoing"));
            Console.WriteLine("PASS "+checks+"/"+checks+" native keep-going checks; network=0 browser=0 credentials=0");return 0;
        }catch{Console.Error.WriteLine("KEEPGO_NATIVE_FAILED");return 1;}
    }
}
