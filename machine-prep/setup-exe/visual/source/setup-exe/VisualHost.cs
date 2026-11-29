using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
public sealed class VisualHost : Form
{
    private const string Origin = "https://setup.invalid/";
    private readonly string root, powershell;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private WebView2 web;
    private readonly bool fixtureOnly;
    private readonly string renderOutput;
    private TaskCompletionSource<string> rendered;
    private string renderId, renderStep;
    private int renderSequence, engineStartAttempts, textFallbackAttempts;
    private HashSet<string> completedSeen = new HashSet<string>(StringComparer.Ordinal);
    private Process engine;
    private Timer poll;
    private bool engineStarted, ready, replied, fallingBack;
    private Timer startup;
    private int sequence;
    private Dictionary<string,object> flow, pending;
    private long offset;
    private readonly List<byte> buffered = new List<byte>();
    private int fallbackExit = 1;
    // Render/test mode only: the first failure reason, printed to stderr so CI shows why it stopped.
    internal static string RenderError;
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError=true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    private static void NoteRenderError(string where, Exception ex) { if (RenderError == null) RenderError = where + ": " + (ex == null ? "" : ex.GetType().Name + ": " + ex.Message); }
    private bool fallbackProbe;
    private int runtimeProbeAttempts;
    private readonly Queue<string> waiting = new Queue<string>();
    private VisualHost(string root, string powershell, string renderOutput = null) {
        this.root=root; this.powershell=powershell; this.renderOutput=renderOutput; fixtureOnly=renderOutput!=null;
        MaximumSize=new Size(4096,4096);
        Text="Financial Brain Setup"; ClientSize=new Size(1120,800); MinimumSize=new Size(800,640);
        StartPosition=FormStartPosition.CenterScreen; AutoScaleMode=AutoScaleMode.Dpi;
        // Screenshot mode only: no window frame, so the page viewport equals the window and fits the screen.
        if (fixtureOnly) { FormBorderStyle=FormBorderStyle.None; StartPosition=FormStartPosition.Manual; Location=new Point(0,0); }
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (engineStarted && engine != null && !engine.HasExited) {
                // Never kill, detach or silently retry an engine that could own a setup operation.
                MessageBox.Show(this,Copy("hostKeepOpen"),Text,MessageBoxButtons.OK,MessageBoxIcon.Information);
                e.Cancel=true;
            }
        };
    }
    public static int Run(string root, string powershell) {
        return RunCore(root,powershell,false,null);
    }
    // Test switch is parsed by the launcher before updater/elevation. No environment override in production.
    public static int TestTextFallback(string root, string powershell, string output) {
        if(!Path.IsPathRooted(output) || Directory.Exists(output) || File.Exists(output))return 2;
        Directory.CreateDirectory(output);
        // Replace only this launcher's fresh extraction with a fixed harmless fixture.
        // FALLBACK_FIXTURE_ONLY: no real setup, downloads, private prompts or arbitrary input script.
        File.WriteAllText(Path.Combine(root,"setup.ps1"),
            "$p=Join-Path $PSScriptRoot 'fallback-child.txt'; Add-Content -LiteralPath $p -Value 'fixture'; exit 37",new UTF8Encoding(false));
        return RunCore(root,powershell,true,output);
    }
    private static int RunCore(string root, string powershell, bool forceMissing, string output) {
        // Shared production runtime-missing branch and real PowerShell process dispatch.
        bool available=false;
        try { if(!forceMissing) { new Version(CoreWebView2Environment.GetAvailableBrowserVersionString()); available=true; } } catch { }
        if(!available) {
            using (VisualHost fallback = new VisualHost(root,powershell)) {
                fallback.fallbackProbe=forceMissing;fallback.runtimeProbeAttempts++;
                fallback.RunTextFallback();
                if(forceMissing) {
                    string child=Path.Combine(root,"fallback-child.txt");
                    int calls=File.Exists(child)?File.ReadAllLines(child).Length:0;
                    File.WriteAllText(Path.Combine(output,"fallback-receipt.json"),fallback.json.Serialize(new {
                        schema=1,mode="runtime-missing-text-fallback",runtimeProbeAttempts=fallback.runtimeProbeAttempts,
                        engineStartAttempts=fallback.engineStartAttempts,textFallbackAttempts=fallback.textFallbackAttempts,
                        childExit=fallback.fallbackExit,fixtureCalls=calls}),new UTF8Encoding(false));
                    return fallback.fallbackExit==37 && calls==1 && fallback.textFallbackAttempts==1 && fallback.engineStartAttempts==0 ? 0:2;
                }
                return fallback.fallbackExit;
            }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (VisualHost form = new VisualHost(root,powershell)) {
            form.Shown += async delegate { await form.Open(); };
            Application.Run(form);
            if (form.engine != null && form.engine.HasExited) return form.engine.ExitCode;
            return form.fallbackExit;
        }
    }
    // Test mode shares the real host, security restrictions and UI. Never runs setup or updater.
    public static int Render(string root, string powershell, string output) {
        try {
            CoreWebView2Environment.GetAvailableBrowserVersionString();
            if(Directory.Exists(output) || File.Exists(output)) return 2;
            Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
            using(VisualHost form = new VisualHost(root,powershell,output)) {
                form.Shown += async delegate { await form.Open(); };
                Application.Run(form);
                if (form.fallbackExit != 0) Console.Error.WriteLine("RENDER_FAILED " + (RenderError ?? "no reason recorded") + " screen=" + Screen.PrimaryScreen.Bounds.Size + " maxTrack=" + SystemInformation.MaxWindowTrackSize);
                return form.fallbackExit;
            }
        } catch (Exception ex) { NoteRenderError("Render", ex); Console.Error.WriteLine("RENDER_FAILED " + RenderError); return 2; }
    }
    private void FailStartup() {
        if(fixtureOnly) { NoteRenderError("startup (no ready message within 15 s)", null); fallbackExit=2; Close(); return; }
        fallingBack=true; RunTextFallback(); Close();
    }
    private async Task Open() {
        startup=new Timer();startup.Interval=15000;
        startup.Tick+=delegate { if(!ready && !engineStarted && !fallingBack){startup.Stop();FailStartup();} };
        startup.Start();
        try {
            flow=json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"ui","flow.json")));
            web=new WebView2(); web.Dock=DockStyle.Fill; Controls.Add(web);
            CoreWebView2Environment env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(root,"webview-profile"));
            await web.EnsureCoreWebView2Async(env);
            CoreWebView2 core=web.CoreWebView2;
            core.Settings.AreHostObjectsAllowed=false; core.Settings.AreDevToolsEnabled=false;
            core.Settings.AreDefaultContextMenusEnabled=false;core.Settings.AreDefaultScriptDialogsEnabled=false;
            core.Settings.IsStatusBarEnabled=false;core.Settings.IsWebMessageEnabled=true;
            core.NavigationStarting += delegate(object s,CoreWebView2NavigationStartingEventArgs e) { if(e.Uri!=Origin+"index.html")e.Cancel=true; };
            core.FrameNavigationStarting += delegate(object s,CoreWebView2NavigationStartingEventArgs e) {e.Cancel=true;};
            core.NewWindowRequested += delegate(object s,CoreWebView2NewWindowRequestedEventArgs e) {e.Handled=true;};
            core.PermissionRequested += delegate(object s,CoreWebView2PermissionRequestedEventArgs e) {e.State=CoreWebView2PermissionState.Deny;};
            core.DownloadStarting += delegate(object s,CoreWebView2DownloadStartingEventArgs e) {e.Cancel=true;};
            core.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += delegate(object s,CoreWebView2WebResourceRequestedEventArgs e) {
                Uri uri;
                if(!Uri.TryCreate(e.Request.Uri,UriKind.Absolute,out uri) || uri.GetLeftPart(UriPartial.Authority)!=Origin.TrimEnd('/'))
                    e.Response=core.Environment.CreateWebResourceResponse(null,403,"Blocked","");
            };
            core.WebMessageReceived += Message;
            core.SetVirtualHostNameToFolderMapping("setup.invalid",Path.Combine(root,"ui"),CoreWebView2HostResourceAccessKind.DenyCors);
            core.Navigate(Origin+"index.html");
        } catch (Exception ex) {
            if(fixtureOnly) NoteRenderError("Open", ex);
            if(!engineStarted && !fallingBack) { startup.Stop();FailStartup(); }
            else MessageBox.Show(this,Copy("hostPaused"),Text);
        }
    }
    private void RunTextFallback() {
        textFallbackAttempts++;
        if(fixtureOnly)throw new InvalidOperationException("RENDER_NO_FALLBACK");
        ProcessStartInfo info=new ProcessStartInfo(powershell);
        info.UseShellExecute=false;info.WorkingDirectory=root;
        info.EnvironmentVariables.Remove("BRAIN_SETUP_SESSION");info.EnvironmentVariables.Remove("BRAIN_SETUP_PARENT_PID");
        info.Arguments="-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File \""+Path.Combine(root,"setup.ps1")+"\"";
        using(Process text=Process.Start(info)){if(text!=null){text.WaitForExit();fallbackExit=text.ExitCode;}}
    }
    private async void Message(object sender,CoreWebView2WebMessageReceivedEventArgs e) {
        try {
            if(fallingBack || e.Source!=Origin+"index.html")return;
            if(e.WebMessageAsJson.Length>1024)return;
            Dictionary<string,object> msg=json.Deserialize<Dictionary<string,object>>(e.WebMessageAsJson);
            string type=Convert.ToString(msg["type"]);
            if(type=="ready" && !ready) {
                ready=true;startup.Stop();Send(new {type="boot",flow=flow,preview=fixtureOnly});
                if(fixtureOnly) {
                    try { await CaptureFixtures(); fallbackExit=0; } catch (Exception ex) { NoteRenderError("CaptureFixtures step=" + renderStep, ex); fallbackExit=2; }
                    Close();return;
                }
                StartEngine();return;
            }
            if(fixtureOnly) {
                if(type=="rendered" && rendered!=null && Convert.ToString(msg["id"])==renderId &&
                   Convert.ToInt32(msg["seq"])==renderSequence && Convert.ToString(msg["step"])==renderStep)
                    rendered.TrySetResult(renderStep);
                return;
            }
            if(type!="action" || pending==null || replied || Convert.ToString(msg["id"])!=Convert.ToString(pending["id"]) || Convert.ToInt32(msg["seq"])!=Convert.ToInt32(pending["seq"]))return;
            string action=Convert.ToString(msg["action"]);
            IList actions=(IList)pending["actions"];
            if(!actions.Contains(action))return;
            string reply=Path.Combine(root,Convert.ToString(pending["id"])+".reply.json");
            string temp=reply+".tmp";
            using(FileStream stream=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(StreamWriter writer=new StreamWriter(stream,new UTF8Encoding(false)))writer.Write(json.Serialize(new {protocol=1,id=pending["id"],seq=pending["seq"],action=action}));
            File.Move(temp,reply);replied=true;
        } catch (Exception ex) {
            // Malformed or stale messages never authorize a stage. A startup failure stays visible.
            if(fixtureOnly) { NoteRenderError("Message", ex); fallbackExit=2; Close(); return; }
            if(ready && !engineStarted) MessageBox.Show(this,Copy("hostDidNotStart"),Text);
        }
    }
    private void StartEngine() {
        if(fallbackProbe)throw new InvalidOperationException("FALLBACK_NO_ENGINE");
        engineStartAttempts++;
        if(fixtureOnly)throw new InvalidOperationException("RENDER_NO_ENGINE");
        if(engineStarted)return;
        ProcessStartInfo info=new ProcessStartInfo(powershell);
        info.UseShellExecute=false;info.CreateNoWindow=false;info.WorkingDirectory=root;
        // Console stdin/stdout remain inherited. Private text never crosses the JSON bridge.
        info.Arguments="-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File \""+Path.Combine(root,"setup.ps1")+"\"";
        info.EnvironmentVariables["BRAIN_SETUP_SESSION"]=root;
        info.EnvironmentVariables["BRAIN_SETUP_PARENT_PID"]=Process.GetCurrentProcess().Id.ToString();
        engine=Process.Start(info);if(engine==null)throw new InvalidOperationException("ENGINE_START");
        engineStarted=true;
        poll=new Timer();poll.Interval=150;poll.Tick+=delegate { PollEvents(); };poll.Start();
    }
    private async Task CaptureFixtures() {
        Directory.CreateDirectory(renderOutput);
        List<object> receipts=new List<object>();
        foreach(Size viewport in new Size[]{new Size(1280,800),new Size(1366,768),new Size(1920,1080),new Size(390,844)}) {
            MinimumSize=new Size(0,0);
            // Frameless screenshot window: size it through Windows directly. WinForms' own setter caps a
            // window at the screen size (hosted runners are 1024x768); MaximumSize (4096) still bounds it.
            if(!SetWindowPos(Handle,IntPtr.Zero,0,0,viewport.Width,viewport.Height,0x0004|0x0010))throw new InvalidOperationException("RENDER_RESIZE");
            if(ClientSize!=viewport)ClientSize=viewport;
            foreach(KeyValuePair<string,object> entry in (Dictionary<string,object>)flow["screens"]) {
                Dictionary<string,object> screen=(Dictionary<string,object>)entry.Value;
                IList completed=(IList)screen["previewCompleted"];
                int minutes=0;
                foreach(Dictionary<string,object> step in (IEnumerable)flow["steps"])
                    if(!completed.Contains(step["id"]))minutes+=Convert.ToInt32(step["estimateMinutes"]);
                renderId=Guid.NewGuid().ToString("N");renderStep=entry.Key;renderSequence=1;
                // Each catalogue screen is an independent fixture, with its real completion snapshot.
                Send(new {type="fixture-reset"});
                rendered=new TaskCompletionSource<string>();
                Send(new {type="event",@event=new {protocol=1,seq=1,id=renderId,phase=screen["phase"],step=entry.Key,
                    minutes=minutes>0?(object)minutes:null,state=screen["state"],message=screen["message"],completed=completed,actions=screen["actions"]}});
                Task winner=await Task.WhenAny(rendered.Task,Task.Delay(15000));
                if(winner!=rendered.Task)throw new InvalidDataException("RENDER_ACK_TIMEOUT");
                // Assert the actual viewport. OS scaling and desktop bounds must not silently change it.
                string facts=await web.CoreWebView2.ExecuteScriptAsync("JSON.stringify((()=>{const primary=document.querySelector('.primary[data-action]'),title=document.querySelector('#screen-title'),p=primary?primary.getBoundingClientRect():null,h=title?title.getBoundingClientRect():null;return {width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,minFont:Math.min(...Array.from(document.querySelectorAll('main *,header *,footer *,#phases *')).filter(e=>!e.children.length&&e.textContent.trim()&&e.getBoundingClientRect().width>0&&getComputedStyle(e).display!=='none').map(e=>parseFloat(getComputedStyle(e).fontSize))),actions:Array.from(document.querySelectorAll('[data-action]')).every(e=>e.getBoundingClientRect().height>=48),primaryBottom:p?p.bottom:null,primaryInViewport:innerHeight<768||!p||(p.top>=0&&p.bottom<=innerHeight),headlineInViewport:!!h&&h.top>=0&&h.bottom<=innerHeight};})())");
                Dictionary<string,object> metrics=json.Deserialize<Dictionary<string,object>>(json.Deserialize<string>(facts));
                if(Convert.ToInt32(metrics["width"])!=viewport.Width || Convert.ToInt32(metrics["height"])!=viewport.Height ||
                   Convert.ToBoolean(metrics["overflow"]) || Convert.ToDouble(metrics["minFont"])<16 || !Convert.ToBoolean(metrics["actions"]) ||
                   !Convert.ToBoolean(metrics["primaryInViewport"]) || !Convert.ToBoolean(metrics["headlineInViewport"]))
                    throw new InvalidDataException("RENDER_LAYOUT_INVALID");
                string filename=entry.Key+"-"+viewport.Width+"x"+viewport.Height+".png";
                using(FileStream stream=new FileStream(Path.Combine(renderOutput,filename),FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,stream);
                receipts.Add(new {filename=filename,step=entry.Key,width=viewport.Width,height=viewport.Height,metrics=metrics});
            }
        }
        File.WriteAllText(Path.Combine(renderOutput,"render-receipt.json"),json.Serialize(new {schema=1,mode="webview2-capture-preview",version=flow["version"],engineStartAttempts=engineStartAttempts,textFallbackAttempts=textFallbackAttempts,count=receipts.Count,screens=receipts}),new UTF8Encoding(false));
    }
    private string Copy(string key) { return (string)((Dictionary<string,object>)flow["copy"])[key]; }
    private void Send(object value) { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(value)); }
    private void PollEvents() {
        try {
            string path=Path.Combine(root,"events.jsonl");
            if(!File.Exists(path))return;
            using(FileStream stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite)) {
                if(stream.Length>1048576 || stream.Length<offset)throw new InvalidDataException("EVENT_LIMIT");
                stream.Position=offset;
                int value;while((value=stream.ReadByte())>=0)buffered.Add((byte)value);offset=stream.Position;
            }
            int end;
            while((end=buffered.IndexOf((byte)10))>=0) {waiting.Enqueue(new UTF8Encoding(false,true).GetString(buffered.GetRange(0,end).ToArray()).TrimEnd('\r'));buffered.RemoveRange(0,end+1);}
            // Consume at most one event per tick, preserving action correlation and render order.
            if(waiting.Count==0)return;
            string line=waiting.Dequeue();if(line.Length>16384)throw new InvalidDataException("EVENT_SIZE");
            Dictionary<string,object> ev=json.Deserialize<Dictionary<string,object>>(line);
            ValidateEvent(ev);sequence++;
            pending=ev;replied=false;Send(new {type="event",@event=ev});
        } catch {
            poll.Stop();MessageBox.Show(this,Copy("hostProgressPaused"),Text);
        }
    }
    private void ValidateEvent(Dictionary<string,object> ev) {
        if(ev.Count!=10)throw new InvalidDataException("EVENT_FIELDS");
        foreach(string key in new string[]{"protocol","seq","id","phase","step","minutes","state","message","completed","actions"})if(!ev.ContainsKey(key))throw new InvalidDataException("EVENT_FIELDS");
        if(Convert.ToInt32(ev["protocol"])!=1 || Convert.ToInt32(ev["seq"])!=sequence+1)throw new InvalidDataException("EVENT_SEQUENCE");
        string step=Convert.ToString(ev["step"]);
        Dictionary<string,object> screens=(Dictionary<string,object>)flow["screens"];
        if(!screens.ContainsKey(step))throw new InvalidDataException("EVENT_SCREEN");
        Dictionary<string,object> screen=(Dictionary<string,object>)screens[step];
        if(Convert.ToString(screen["support"])!="engine")throw new InvalidDataException("EVENT_UNPROVEN");
        foreach(string key in new string[]{"phase","state","message","actions"})
            if(json.Serialize(ev[key])!=json.Serialize(screen[key]))throw new InvalidDataException("EVENT_SCHEMA");
        object minutes=ev["minutes"];
        if(minutes!=null && (!(minutes is int) || (int)minutes<1 || (int)minutes>240))throw new InvalidDataException("EVENT_MINUTES");
        string id=Convert.ToString(ev["id"]);Guid parsed;if(!Guid.TryParseExact(id,"N",out parsed))throw new InvalidDataException("EVENT_ID");
        IEnumerable completed=(IEnumerable)ev["completed"];HashSet<string> seen=new HashSet<string>(StringComparer.Ordinal);
        foreach(object value in completed) {
            string name=Convert.ToString(value);bool known=false;
            foreach(Dictionary<string,object> item in (IEnumerable)flow["steps"])if(Convert.ToString(item["id"])==name)known=true;
            if(!known || !((IList)screen["allowedCompleted"]).Contains(name) || !seen.Add(name))throw new InvalidDataException("EVENT_COMPLETED");
        }
        if(!completedSeen.IsSubsetOf(seen))throw new InvalidDataException("EVENT_COMPLETED_REGRESSION");
        if(screen.ContainsKey("requiresAllCompleted") && (bool)screen["requiresAllCompleted"] && seen.Count!=((IList)flow["steps"]).Count)
            throw new InvalidDataException("EVENT_DONE_INCOMPLETE");
        completedSeen=seen;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct MinMaxInfo { public Point reserved, maxSize, maxPosition, minTrackSize, maxTrackSize; }
    protected override void WndProc(ref System.Windows.Forms.Message message) {
        base.WndProc(ref message);
        if(fixtureOnly && message.Msg==0x0024 && message.LParam!=IntPtr.Zero) {
            MinMaxInfo bounds=(MinMaxInfo)System.Runtime.InteropServices.Marshal.PtrToStructure(message.LParam,typeof(MinMaxInfo));
            bounds.maxTrackSize=new Point(4096,4096);bounds.maxSize=new Point(4096,4096);
            System.Runtime.InteropServices.Marshal.StructureToPtr(bounds,message.LParam,false);
        }
    }
    protected override void Dispose(bool disposing) {
        if(disposing){if(startup!=null)startup.Dispose();if(poll!=null)poll.Dispose();if(engine!=null)engine.Dispose();}
        base.Dispose(disposing);
    }
}
