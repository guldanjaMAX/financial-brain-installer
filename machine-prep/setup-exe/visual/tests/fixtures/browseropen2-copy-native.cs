using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
public sealed class BrowserOpen2CopyProbe {
    string finishOperation=new string('4',32);
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool bankSaving = false, IsDisposed = false, recovering = false, finishedClaudeActive = false;
    bool finishClaudePending = false, finishGooglePending = false, reconnectOpening;
    object visibleOperation = null;
    Prompt visiblePrompt;
    Broker broker=new Broker();
    sealed class Prompt { internal string Key; internal Dictionary<string,object> Frame; }
    sealed class Broker { internal Uri CloudflareUpgrade(string request) { return new Uri("https://dash.cloudflare.com/fixture/workers/plans"); } }
    static class ControlJson {
        internal static void Fields(Dictionary<string,object> message, params string[] fields) {
            if(message.Count!=fields.Length) throw new Exception("FIELDS");
            foreach(string field in fields) if(!message.ContainsKey(field)) throw new Exception("FIELDS");
        }
        internal static bool Id(object value) { return value is string && Regex.IsMatch((string)value,"^[a-f0-9]{32}$"); }
    }
    static class Clipboard {
        internal static int calls; internal static string text; internal static bool fail;
        internal static void SetText(string value) { calls++; if(fail) throw new System.Runtime.InteropServices.ExternalException(); text=value; }
    }
    List<object> sent=new List<object>();
    void Send(object value) { sent.Add(value); }
    /* ACTUAL_CAN_RECONNECT */
    /* ACTUAL_FINISH_GUARD */
    /* ACTUAL_COPY */
    /* ACTUAL_CLAUDE_PAGE */
    public static int Run() {
        int checks=0;
        foreach(string mode in new[]{"model","wrong-request","wrong-prompt","bad-kind","brain","bank","remote","plan","stale-finish","no-address","opening","prompt","copy-failed"}) {
            var p=new BrowserOpen2CopyProbe();string request=new string('3',32);
            bool model=mode=="model" || mode=="wrong-request" || mode=="wrong-prompt" || mode=="bad-kind" || mode=="copy-failed";
            string kind=model?"model":mode=="bank"?"bank":mode=="remote"?"remote":mode=="plan"?"plan":"brain";
            if(model || mode=="plan" || mode=="prompt") p.visiblePrompt=new Prompt{Key=mode=="plan"?"cloudflare.paid":"model.choice",Frame=new Dictionary<string,object>{{"request",request}}};
            var message=new Dictionary<string,object>{{"type","setup-browser-copy"},{"kind",kind},{"request",model||mode=="plan"?(object)request:null},{"operation",model||mode=="plan"?null:(object)p.finishOperation}};
            if(mode=="wrong-request")message["request"]=new string('9',32);
            if(mode=="wrong-prompt")p.visiblePrompt.Key="google.choice";
            if(mode=="bad-kind")message["kind"]="other";
            if(mode=="stale-finish")message["operation"]=new string('9',32);
            if(mode=="no-address")p.finishAddress=null;
            if(mode=="opening")p.reconnectOpening=true;
            bool allowed=mode=="model" || mode=="brain" || mode=="bank" || mode=="remote" || mode=="plan" || mode=="copy-failed";
            Clipboard.calls=0;Clipboard.text=null;Clipboard.fail=mode=="copy-failed";
            p.CopyBrowserLink(message);
            if(p.sent.Count!=1)throw new Exception("COPY_DECISION_NOT_REACHED_"+mode);checks++;
            var ack=p.sent[0];var type=ack.GetType();
            if((string)type.GetProperty("type").GetValue(ack,null)!="setup-browser-copy-result" ||
               !Object.Equals(type.GetProperty("kind").GetValue(ack,null),message["kind"]) ||
               !Object.Equals(type.GetProperty("request").GetValue(ack,null),message["request"]) ||
               !Object.Equals(type.GetProperty("operation").GetValue(ack,null),message["operation"])) throw new Exception("COPY_BINDING_"+mode);checks++;
            if(Clipboard.calls!=(allowed?1:0))throw new Exception("COPY_GUARD_"+mode);checks++;
            bool copied=allowed && !Clipboard.fail;
            if((string)type.GetProperty("outcome").GetValue(ack,null)!=(copied?"done":"failed"))throw new Exception("COPY_RESULT_"+mode);checks++;
            string expected=!copied?null:kind=="model"?"https://platform.claude.com/settings/keys":kind=="plan"?"https://dash.cloudflare.com/fixture/workers/plans":kind=="bank"?"https://brain.example.invalid/app/connect/bank":kind=="remote"?"https://claude.ai/new#settings/plugins/yours":"https://brain.example.invalid/";
            if(Clipboard.text!=expected)throw new Exception("COPY_EXACT_"+mode);checks++;
        }
        return checks;
    }
}
