# Setup-control/2 PowerShell 5.1 client. A visual session never falls back to text.
Set-StrictMode -Version 2.0
$script:SetupWire=$null
$script:SetupWireFailed=$false
$script:SetupWireBusy=$false
$script:SetupWireRun=$null
$script:SetupLastTick=-1
# Last product step and sanitised stop code seen from the current CLI child (bounded, content-free).
$script:SetupChildStep=$null
$script:SetupChildStopCode=$null
$script:SetupKeys=@{
    'setup.welcome'='scopeDigest'; 'windows.ready'='tool,publisherVerified'
    'choices.review'='choices,scopeDigest,costRevision'; 'setup.name'='initial'
    'setup.slug'='initial,reasonCode'; 'setup.ocr'='costRevision'
    'folder.select'='selectionId,label'; 'folder.include'='selectionId,includesSubfolders'; 'folder.skip'=''
    'creation.approve'='accountId,choicesDigest,scopeDigest'; 'creation.resume'='accountId,choicesDigest,scopeDigest'; 'retry.proof'='checkpointClass,planDigest'
    'retry.record'='checkpointClass,planDigest'; 'cloudflare.adopt'='accountId,authAttempt'
    'cloudflare.refresh'='accountId,authAttempt'; 'cloudflare.account'='authAttempt,choices,page,totalPages'
    'cloudflare.paid'='accountId,label,authAttempt,costRevision'; 'slug.collision'='initial,reasonCode'
    'smoke.approve'='scopeDigest,costRevision'; 'host.approve'='accountId,hostname,planDigest'
    'passkey.choice'='hostname'; 'passkey.start'='hostname,attempt'; 'model.choice'='costRevision'
    'connection.preview'='manifestIdentity,previewDigest,summary'; 'connection.replace'='manifestIdentity,previewDigest,summary'
    'source.review'='sourceId,scopeDigest,previewRevision,count,from,through,costRevision'
    'answer.check'='answerReceipt,sourceReceipt'; 'doctor.action'='toolVersion,stateId'; 'claude.checkup'='reason'
}
function Test-VisualSession { return [bool]$env:BRAIN_SETUP_SESSION }
function Get-SetupClientOptions {
    if (-not (Test-VisualSession)) { throw 'SETUP_CONTROL_NOT_VISUAL' }
    $options=@{pipe=$env:BRAIN_SETUP_CONTROL_PIPE;run=$env:BRAIN_SETUP_CONTROL_RUN
        build=$env:BRAIN_SETUP_CONTROL_BUILD;catalog=$env:BRAIN_SETUP_CONTROL_CATALOG}
    if ($options.pipe -cnotmatch '\A[A-Za-z0-9_.-]{1,120}\z' -or -not (Test-SetupId $options.run) -or
        $options.build -cnotmatch '\A[\x20-\x7e]{1,80}\z' -or -not (Test-SetupDigest $options.catalog)) { throw 'SETUP_CONTROL_PAUSED' }
    if ($env:BRAIN_SETUP_PROVIDER_PIPE) {
        if ($env:BRAIN_SETUP_PROVIDER_PIPE -cnotmatch '\A[A-Za-z0-9_.-]{1,120}\z') { throw 'SETUP_CONTROL_PAUSED' }
        $options.providerPipe=$env:BRAIN_SETUP_PROVIDER_PIPE
    }
    return $options
}
function Get-SetupField($Object,[string]$Name) {
    if ($null -eq $Object) { return }
    if ($Object -is [Collections.IDictionary]) {
        if ($Object.Keys -ccontains $Name) { return ,$Object[$Name] }
    } else {
        $field=$Object.PSObject.Properties[$Name]
        if ($null -ne $field -and $field.Name -ceq $Name) { return ,$field.Value }
    }
}
function Test-SetupShape($Object,[string[]]$Fields) {
    if ($Object -is [Collections.IDictionary]) { $keys=@($Object.Keys) }
    elseif ($Object -is [pscustomobject]) { $keys=@($Object.PSObject.Properties.Name) }
    else { return $false }
    if ($keys.Count -ne $Fields.Count) { return $false }
    foreach ($key in $keys) { if ($Fields -cnotcontains $key) { return $false } }
    return $true
}
function Test-SetupInteger($Value,[long]$Minimum=1,[long]$Maximum=2147483647) {
    return ($Value -is [int] -or $Value -is [long]) -and $Value -ge $Minimum -and $Value -le $Maximum
}
function Test-SetupId($Value) { return $Value -is [string] -and $Value -cmatch '\A[a-f0-9]{32}\z' }
function Test-SetupDigest($Value) { return $Value -is [string] -and $Value -cmatch '\A[a-f0-9]{64}\z' }
function Test-SetupText($Value,[int]$Maximum=128) {
    return $Value -is [string] -and $Value.Length -ge 1 -and $Value.Length -le $Maximum -and
        $Value -notmatch '[\x00-\x1f\x7f-\x9f]|(?:https?://|(?:bearer|token|password|secret)\s*[:= ]|(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{12,}|[A-Za-z0-9_=-]{32,})'
}
function Test-SetupChoices($Choices) {
    if (-not (Test-SetupShape $Choices @('schema','revision','displayName','slug','ocr','folderSelection','answerModel')) -or
        -not (Test-SetupInteger $Choices.schema 2 2) -or -not (Test-SetupInteger $Choices.revision) -or
        -not (Test-SetupText $Choices.displayName) -or -not $Choices.displayName.Trim() -or
        $Choices.slug -isnot [string] -or $Choices.slug -cnotmatch '\A[a-z0-9][a-z0-9-]{1,40}\z' -or
        $Choices.ocr -isnot [bool] -or $Choices.answerModel -cnotin @('built-in','paid-requested')) { return $false }
    $folder=$Choices.folderSelection
    $mode=Get-SetupField $folder 'mode'
    if ($mode -ceq 'skip') { return (Test-SetupShape $folder @('mode')) }
    return $mode -ceq 'selected' -and (Test-SetupShape $folder @('mode','selectionId')) -and (Test-SetupId $folder.selectionId)
}
function ConvertTo-SetupCanonical($Value) {
    if ($null -eq $Value) { return 'null' }
    if ($Value -is [bool]) { if ($Value) { return 'true' }; return 'false' }
    if (Test-SetupInteger $Value (-9007199254740991) 9007199254740991) { return $Value.ToString([Globalization.CultureInfo]::InvariantCulture) }
    if ($Value -is [string]) {
        $null=[Text.UTF8Encoding]::new($false,$true).GetByteCount($Value)
        $escaped=[regex]::Replace($Value,'[\x00-\x1f"\\]',{
            param($match)
            $char=$match.Value[0]
            if ($char -eq '"' -or $char -eq '\') { return '\'+$char }
            return '\u'+([int]$char).ToString('x4')
        })
        return '"'+$escaped+'"'
    }
    if ($Value -is [Collections.IList]) {
        $items=@(foreach ($item in $Value) { ConvertTo-SetupCanonical $item })
        return '['+($items -join ',')+']'
    }
    if ($Value -is [Collections.IDictionary]) { [string[]]$keys=@($Value.Keys) }
    elseif ($Value -is [pscustomobject]) { [string[]]$keys=@($Value.PSObject.Properties.Name) }
    else { throw 'SETUP_CANONICAL_TYPE' }
    [Array]::Sort($keys,[StringComparer]::Ordinal)
    $items=@(foreach ($key in $keys) {
        (ConvertTo-SetupCanonical $key)+':'+(ConvertTo-SetupCanonical (Get-SetupField $Value $key))
    })
    return '{'+($items -join ',')+'}'
}
function Get-SetupBinding($Value) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try {
        $bytes=[Text.UTF8Encoding]::new($false,$true).GetBytes((ConvertTo-SetupCanonical $Value))
        return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
    } finally { $sha.Dispose() }
}
function Import-SetupWireType {
    if ('KitSetupJson' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class KitSetupFolder {
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [StructLayout(LayoutKind.Sequential)]
    struct AttributeTag { public uint Attributes, Tag; }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int informationClass, out AttributeTag info, uint size);
    static bool IsCloudDirectory(SafeFileHandle file) {
        AttributeTag info;
        // Cloud Files placeholders are directories in place, unlike redirecting reparse points.
        return GetFileInformationByHandleEx(file, 9, out info, 8) &&
            (info.Attributes & 0x10) != 0 && (info.Tag & 0xFFFF0FFFu) == 0x9000001Au;
    }
    public static bool IsCloudDirectory(string path) {
        using (var file = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
            return !file.IsInvalid && IsCloudDirectory(file);
    }
    public static string Identity(string path) {
        using (var file = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            Info info;
            if (file.IsInvalid || !GetFileInformationByHandle(file, out info) || (info.attributes & 0x10) == 0 ||
                ((info.attributes & 0x400) != 0 && !IsCloudDirectory(file))) throw new InvalidOperationException();
            return info.volume.ToString("x8") + info.indexHigh.ToString("x8") + info.indexLow.ToString("x8");
        }
    }
}

public sealed class KitSetupJson {
    static readonly Regex Token = new Regex(
        @"\G[ \n\r\t]*(?:""(?<s>(?:[^""\\\x00-\x1f]|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*)""|(?<a>\{|\}|\[|\]|:|,|true|false|null|-?(?:0|[1-9][0-9]*)))",
        RegexOptions.CultureInvariant);
    static readonly Regex Escaped = new Regex(@"\\(?:u([0-9a-fA-F]{4})|.)", RegexOptions.CultureInvariant);
    readonly string text;
    int pos;
    KitSetupJson(string text) { this.text = text; }
    Match Next() {
        Match m = Token.Match(text, pos);
        if (!m.Success) throw new FormatException();
        pos += m.Length;
        return m;
    }
    string Decode(Match m) {
        string s = Escaped.Replace(m.Groups["s"].Value, x => {
            if (x.Groups[1].Success) return ((char)int.Parse(x.Groups[1].Value, NumberStyles.HexNumber)).ToString();
            switch (x.Value[1]) {
                case 'b': return "\b"; case 'f': return "\f"; case 'n': return "\n";
                case 'r': return "\r"; case 't': return "\t"; default: return x.Value.Substring(1);
            }
        });
        new System.Text.UTF8Encoding(false, true).GetByteCount(s);
        return s;
    }
    void Value(Match m, int depth) {
        if (depth > 24) throw new FormatException();
        if (m.Groups["s"].Success) { Decode(m); return; }
        string a = m.Groups["a"].Value;
        if (a == "{") {
            var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            m = Next();
            if (m.Groups["a"].Value == "}") return;
            while (true) {
                if (!m.Groups["s"].Success || !keys.Add(Decode(m)) || Next().Groups["a"].Value != ":") throw new FormatException();
                Value(Next(), depth + 1);
                a = Next().Groups["a"].Value;
                if (a == "}") return;
                if (a != ",") throw new FormatException();
                m = Next();
            }
        }
        if (a == "[") {
            m = Next();
            if (m.Groups["a"].Value == "]") return;
            while (true) {
                Value(m, depth + 1);
                a = Next().Groups["a"].Value;
                if (a == "]") return;
                if (a != ",") throw new FormatException();
                m = Next();
            }
        }
        if (a == "true" || a == "false" || a == "null") return;
        long n;
        if (!long.TryParse(a, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out n) ||
            n < -9007199254740991L || n > 9007199254740991L) throw new FormatException();
    }
    public static void Validate(string text) {
        var p = new KitSetupJson(text);
        Match m = p.Next();
        if (m.Groups["a"].Value != "{") throw new FormatException();
        p.Value(m, 0);
        if (p.text.Substring(p.pos).Trim(' ', '\t', '\r', '\n').Length != 0) throw new FormatException();
    }
}
'@
}
function ConvertFrom-SetupJson([string]$Text) {
    Import-SetupWireType
    try {
        [KitSetupJson]::Validate($Text)
        return ConvertFrom-Json -InputObject $Text -ErrorAction Stop
    } catch { throw 'SETUP_CONTROL_JSON_INVALID' }
}
function Read-SetupBytes($Pipe,[int]$Count,[Diagnostics.Stopwatch]$Deadline) {
    $buffer=New-Object byte[] $Count
    $offset=0
    while ($offset -lt $Count) {
        if ($null -eq $Deadline) { $read=$Pipe.Read($buffer,$offset,$Count-$offset) }
        else {
            $readAsync=$Pipe.BeginRead($buffer,$offset,$Count-$offset,$null,$null)
            $remaining=[Math]::Max(0,10000-[int]$Deadline.ElapsedMilliseconds)
            if (-not $readAsync.AsyncWaitHandle.WaitOne($remaining)) { throw 'SETUP_CONTROL_TIMEOUT' }
            $read=$Pipe.EndRead($readAsync)
        }
        if ($read -le 0) { throw 'SETUP_CONTROL_EOF' }
        $offset+=$read
    }
    return ,$buffer
}
function Read-SetupFrame($Pipe,[Diagnostics.Stopwatch]$Deadline) {
    $size=[BitConverter]::ToUInt32((Read-SetupBytes $Pipe 4 $Deadline),0)
    if ($size -lt 2 -or $size -gt 16384) { throw 'SETUP_CONTROL_FRAME_SIZE' }
    $bytes=Read-SetupBytes $Pipe $size $Deadline
    try { $body=[Text.UTF8Encoding]::new($false,$true).GetString($bytes); return ConvertFrom-SetupJson $body }
    finally { [Array]::Clear($bytes,0,$bytes.Length); $body=$null }
}
function Send-SetupFrame($Pipe,$Message) {
    $buffer=[Text.UTF8Encoding]::new($false,$true).GetBytes((ConvertTo-SetupCanonical $Message))
    if ($buffer.Length -gt 16384) { throw 'SETUP_CONTROL_FRAME_SIZE' }
    $Pipe.Write([BitConverter]::GetBytes([uint32]$buffer.Length),0,4)
    $Pipe.Write($buffer,0,$buffer.Length)
    $Pipe.Flush()
}
function Close-SetupControl {
    if ($null -ne $script:SetupWire) {
        $script:SetupWire.pipe.Dispose()
        $script:SetupWire=$null
    }
}
function Stop-SetupControl {
    Close-SetupControl
    $script:SetupWireFailed=$true
    throw 'SETUP_CONTROL_PAUSED'
}
function Get-SetupWire([int]$CancelledChild=0) {
    if (-not (Test-VisualSession)) { throw 'SETUP_CONTROL_NOT_VISUAL' }
    if ($script:SetupWireFailed) { throw 'SETUP_CONTROL_PAUSED' }
    if ($null -ne $script:SetupWire) { return $script:SetupWire }
    $pipeName=$env:BRAIN_SETUP_CONTROL_PIPE
    $run=$env:BRAIN_SETUP_CONTROL_RUN
    $build=$env:BRAIN_SETUP_CONTROL_BUILD
    $catalog=$env:BRAIN_SETUP_CONTROL_CATALOG
    if ($pipeName -cnotmatch '\A[A-Za-z0-9_.-]{1,120}\z' -or -not (Test-SetupId $run) -or
        $build -cnotmatch '\A[\x20-\x7e]{1,80}\z' -or -not (Test-SetupDigest $catalog) -or
        ($script:SetupWireRun -and $script:SetupWireRun -cne $run)) { Stop-SetupControl }
    $pipe=$null
    try {
        Import-SetupWireType
        $clock=[Diagnostics.Stopwatch]::StartNew()
        $pipe=[IO.Pipes.NamedPipeClientStream]::new('.',$pipeName,[IO.Pipes.PipeDirection]::InOut,
            [IO.Pipes.PipeOptions]::Asynchronous,[Security.Principal.TokenImpersonationLevel]::Identification)
        $pipe.Connect(10000)
        Send-SetupFrame $pipe @{v=2;type='hello';run=$run;build=$build;catalog=$catalog;producer='kit'}
        $hello=Read-SetupFrame $pipe $clock
        $cancelled=$false
        if ($hello.type -ceq 'producer-cancelled') {
            if (-not (Test-SetupShape $hello @('v','type','run','build','catalog','provider','pid')) -or
                -not (Test-SetupInteger $hello.v 2 2) -or -not (Test-SetupInteger $hello.pid) -or
                $hello.run -cne $run -or $hello.build -cne $build -or $hello.catalog -cne $catalog -or
                $hello.provider -cne 'google' -or $CancelledChild -le 0 -or $hello.pid -ne $CancelledChild) {
                throw 'SETUP_CONTROL_CANCELLATION'
            }
            $cancelled=$true
            $hello=Read-SetupFrame $pipe $clock
        }
        if (-not (Test-SetupShape $hello @('v','type','run','build','catalog','lease','nextSeq')) -or
            -not (Test-SetupInteger $hello.v 2 2) -or $hello.type -cne 'hello-ack' -or
            $hello.run -cne $run -or $hello.build -cne $build -or $hello.catalog -cne $catalog -or
            -not (Test-SetupId $hello.lease) -or -not (Test-SetupInteger $hello.nextSeq)) { throw 'SETUP_CONTROL_NEGOTIATION' }
        $script:SetupWireRun=$run
        $script:SetupWire=@{pipe=$pipe;run=$run;lease=$hello.lease;nextSeq=$hello.nextSeq;cancelledChild=$cancelled}
        return $script:SetupWire
    } catch {
        if ($null -ne $pipe) { $pipe.Dispose() }
        Stop-SetupControl
    }
}
function Assert-SetupControlLive { $null=Get-SetupWire }
function Write-SetupHeartbeat {
    $wire=Get-SetupWire
    $tick=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    try { Send-SetupFrame $wire.pipe @{v=2;type='heartbeat';run=$wire.run;lease=$wire.lease;tick=$tick} }
    catch { Stop-SetupControl }
}
function Write-SetupTimingLine([string]$Line) {
    # Only content-free, bounded timing frames reach the existing engine terminal observer.
    if ($Line.Length -le 128 -and $Line -cmatch '\ASetup timing ([a-f0-9]{16}) ([1-9][0-9]{0,5}) (0|[1-9][0-9]{0,5}) (verify|storage|d1|r2|vectorize|vectorize-metadata|migrations|migration|deployment|worker-build|worker-upload|index-schedule|secrets|secret-write|readiness|worker-inventory|writer-pause|first-files-load|first-index) ([0-9]{1,13}) (-|[0-9]{1,13}) (-|[0-9]{1,10}) (-|[0-9]{1,10}) (running|done|failed)\z') {
        $script:SetupChildStep=$Matches[4]
        try { Write-Host $Line } catch { }
    } elseif ($Line.Length -le 112 -and $Line -cmatch '\ASetup cloudflare (d1|vectorize|vectorize-metadata|worker) (create|readback) [1-3] (-|[1-5][0-9]{2}) (-|0|[1-9][0-9]{0,7}) (ok|http|timeout|network|invalid|not-visible)\z') {
        try { Write-Host $Line } catch { }
    } elseif ($Line -cmatch '\ACloudflare is still preparing search filters, [0-6] of 6 ready, this can take a few minutes\z') {
        try { Write-Host $Line } catch { }
    } elseif ($Line.Length -le 64 -and $Line -cmatch '\ASetup stop-code ([A-Z][A-Z0-9_]{2,47})\z') {
        # The runner's sanitised code for a thrown product error (fixed shape, never message text).
        $script:SetupChildStopCode=$Matches[1]
        try {
            Write-Host $Line
            if ($script:SetupChildStopCode -ceq 'SETUP_METADATA_INDEX_WAIT') {
                Write-Host 'Engine stop create metadata-index-wait -'
            }
        } catch { }
    }
}
# One bounded, content-free line for the host's support tail: last product step,
# the runner's sanitised code and the exit. It is diagnostic only, never a typed stop.
function Write-SetupProductStop([int]$Exit) {
    $step=if ($script:SetupChildStep) { $script:SetupChildStep } else { '-' }
    $code=if ($script:SetupChildStopCode) { $script:SetupChildStopCode } else { '-' }
    try { Write-Host ('Engine product-stop {0} {1} {2}' -f $step,$code,$Exit) } catch { }
}
# A product error the child reported itself is a product stop, not a lost control
# channel. INSTALLER_* codes (session/transport, host pauses) and the runner's
# PRODUCT_* fallback keep the reviewed reconnect path and the host's own label.
function Test-SetupProductStopCode {
    return [bool]($script:SetupChildStopCode -and $script:SetupChildStopCode -cnotmatch '\A(INSTALLER|PRODUCT)_')
}
function Receive-SetupTimingLines($Child,[ref]$Pending,[switch]$Finish) {
    while ($null -ne $Pending.Value -and ($Finish -or $Pending.Value.IsCompleted)) {
        $line=$Pending.Value.GetAwaiter().GetResult()
        if ($null -eq $line) { $Pending.Value=$null;return }
        Write-SetupTimingLine $line
        $Pending.Value=$Child.StandardError.ReadLineAsync()
    }
}
function Invoke-SetupControlChild([string]$Node,[string[]]$Arguments) {
    if ($script:SetupWireBusy) { throw 'SETUP_CONTROL_BUSY' }
    while ($true) {
        $wire=Get-SetupWire
        $script:SetupChildStep=$null
        $script:SetupChildStopCode=$null
        $productStopped=$false
        $startup=[Diagnostics.ProcessStartInfo]::new()
        $startup.FileName=$Node
        $startup.Arguments=@($Arguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
        $startup.UseShellExecute=$false
        $startup.CreateNoWindow=$true
        $startup.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
        $startup.RedirectStandardInput=$true
        $startup.RedirectStandardOutput=$true
        $startup.RedirectStandardError=$true
        $startup.StandardOutputEncoding=[Text.UTF8Encoding]::new($false,$true)
        $child=[Diagnostics.Process]::Start($startup)
        try {
            $output=$child.StandardOutput.ReadToEndAsync()
            $errors=$child.StandardError.ReadLineAsync()
            Send-SetupFrame $wire.pipe @{v=2;type='producer-handoff';run=$wire.run;lease=$wire.lease;pid=$child.Id}
            $ack=Read-SetupFrame $wire.pipe ([Diagnostics.Stopwatch]::StartNew())
            if (-not (Test-SetupShape $ack @('v','type','run','lease','pid')) -or $ack.v -ne 2 -or
                $ack.type -cne 'producer-handoff-ack' -or $ack.run -cne $wire.run -or
                $ack.lease -cne $wire.lease -or $ack.pid -ne $child.Id) { throw 'SETUP_CONTROL_HANDOFF' }
            $child.StandardInput.Write('1')
            $child.StandardInput.Close()
            while (-not $child.WaitForExit(150)) { Receive-SetupTimingLines $child ([ref]$errors) }
            Receive-SetupTimingLines $child ([ref]$errors) -Finish
            $script:NativeExit=$child.ExitCode
            Close-SetupControl
            # 1223 is the broker's own Google cancellation (TerminateProcess in SetupBroker.cs).
            # A product-coded stop does not wait 10 s on a paused broker and is not
            # relabelled as a lost control channel.
            if ($script:NativeExit -ne 0 -and $script:NativeExit -ne 1223) { Write-SetupProductStop $script:NativeExit }
            if ($script:NativeExit -ne 0 -and $script:NativeExit -ne 1223 -and (Test-SetupProductStopCode)) {
                $script:SetupWireFailed=$true
                $productStopped=$true
            } else {
                $wire=Get-SetupWire $child.Id
                # Only the broker's receipt for this exact child permits retry. Discard
                # cancelled output/exit status; the new operation asks Google choice again.
                if ($wire.cancelledChild) { continue }
                return $output.GetAwaiter().GetResult()
            }
        } catch { Stop-SetupControl }
        finally { $child.Dispose() }
        if ($productStopped) { throw 'SETUP_PRODUCT_OPERATION_STOPPED' }
    }
}
function Test-SetupReply($Prompt,$Reply) {
    if (-not (Test-SetupShape $Reply @('v','type','run','lease','seq','request','key','revision','binding','action','value')) -or
        -not (Test-SetupInteger $Reply.v 2 2) -or $Reply.type -cne 'reply' -or
        -not (Test-SetupInteger $Reply.seq) -or -not (Test-SetupInteger $Reply.revision) -or
        $Reply.action -isnot [string]) { return $false }
    foreach ($field in @('run','lease','seq','request','key','revision','binding')) {
        if ($Prompt[$field] -cne $Reply.$field -or
            ($field -notin @('seq','revision') -and $Reply.$field -isnot [string])) { return $false }
    }
    $value=$Reply.value
    $key=$Prompt.key
    $context=$Prompt.context
    if ($Reply.action -ceq 'pause') { return $null -eq $value }
    switch -CaseSensitive ($key) {
        'folder.select' {
            if ($Reply.action -cin @('skip','select')) { return $null -eq $value }
            return $Reply.action -ceq 'include' -and (Test-SetupId $value) -and $value -ceq $context.selectionId
        }
        'folder.skip' {
            if ($Reply.action -ceq 'edit') { return $null -eq $value }
            return $Reply.action -ceq 'skip' -and $value -is [bool] -and $value
        }
        'setup.name' { return $Reply.action -ceq 'submit' -and (Test-SetupText $value) -and [bool]$value.Trim() }
        { $_ -cin @('setup.slug','slug.collision') } { return $Reply.action -ceq 'submit' -and $value -is [string] -and $value -cmatch '\A[a-z0-9][a-z0-9-]{1,40}\z' }
        'setup.ocr' { return $Reply.action -ceq 'submit' -and $value -is [bool] }
        'cloudflare.account' {
            if ($Reply.action -ceq 'switch') { return $null -eq $value }
            if ($Reply.action -ceq 'page') { return Test-SetupInteger $value 1 $context.totalPages }
            return $Reply.action -ceq 'submit' -and (Test-SetupId $value) -and @($context.choices.id) -ccontains $value
        }
        'cloudflare.paid' {
            if ($Reply.action -cin @('free','decline','switch')) { return $null -eq $value }
            return $Reply.action -ceq 'paid' -and $value -is [bool] -and $value
        }
        'model.choice' {
            $keyValid=$value -is [string] -and $value.Length -ge 20 -and $value.Length -le 2048 -and
                $value -cmatch '\Ask-ant-[\x21-\x7e]+\z' -and $value -cnotmatch '\Ask-ant-(?:admin|oat)'
            return ($Reply.action -ceq 'skip' -and $value -ceq 'built-in') -or
                ($Reply.action -ceq 'submit' -and ($value -ceq 'paid-requested' -or $keyValid))
        }
        { $_ -cin @('passkey.choice','claude.checkup') } { return $Reply.action -cin @('open','later') -and $null -eq $value }
        'passkey.start' { return $Reply.action -ceq 'open' -and $null -eq $value }
        { $_ -cin @('retry.proof','retry.record') } {
            # A technical continuation receipt is validated by the planner adapter, never by this reply.
            return $Reply.action -ceq 'help' -and $null -eq $value
        }
        'answer.check' {
            if ($Reply.action -ceq 'needs-help') { return $null -eq $value }
            return $Reply.action -ceq 'matched' -and $value -is [bool] -and $value
        }
        default {
            if ($Reply.action -ceq 'edit' -and $key -cin @('folder.include','choices.review')) { return $null -eq $value }
            if ($Reply.action -ceq 'decline' -and $key -cne 'choices.review') { return $null -eq $value }
            if ($key -ceq 'windows.ready' -and ($context.publisherVerified -isnot [bool] -or -not $context.publisherVerified)) { return $false }
            return $Reply.action -ceq 'approve' -and $value -is [bool] -and $value
        }
    }
}
function Read-SetupLeaseReady($Wire) {
    $next=Read-SetupFrame $Wire.pipe
    if (-not (Test-SetupShape $next @('v','type','run','lease','nextSeq')) -or
        -not (Test-SetupInteger $next.v 2 2) -or $next.type -cne 'lease-ready' -or $next.run -cne $Wire.run -or
        $next.lease -cne $Wire.lease -or -not (Test-SetupInteger $next.nextSeq) -or
        $next.nextSeq -ne ($Wire.nextSeq+1L)) { throw 'SETUP_CONTROL_SEQUENCE' }
    $Wire.nextSeq=$next.nextSeq
}

function Test-SetupContext([string]$Key,$Context) {
    $fields=@()
    if ($script:SetupKeys[$Key]) { $fields=$script:SetupKeys[$Key].Split(',') }
    if (-not (Test-SetupShape $Context $fields)) { return $false }
    foreach ($name in @('scopeDigest','choicesDigest','planDigest','manifestIdentity','previewDigest','costRevision')) {
        if ($fields -ccontains $name -and -not (Test-SetupDigest (Get-SetupField $Context $name))) { return $false }
    }
    foreach ($name in @('accountId','attempt','authAttempt','answerReceipt','sourceReceipt')) {
        if ($fields -ccontains $name -and -not (Test-SetupId (Get-SetupField $Context $name))) { return $false }
    }
    switch -CaseSensitive ($Key) {
        'setup.name' { return $Context.initial -ceq '' -or (Test-SetupText $Context.initial) }
        { $_ -cin @('setup.slug','slug.collision') } {
            return $Context.initial -is [string] -and $Context.initial -cmatch '\A[a-z0-9-]{0,41}\z' -and
                $Context.reasonCode -cin @('initial','collision','unavailable')
        }
        'windows.ready' { return $Context.tool -cin @('node','git') -and $Context.publisherVerified -is [bool] }
        'choices.review' { return Test-SetupChoices $Context.choices }
        'folder.select' {
            if ($null -eq $Context.selectionId) { return $null -eq $Context.label }
            return (Test-SetupId $Context.selectionId) -and (Test-SetupText $Context.label)
        }
        'folder.include' { return (Test-SetupId $Context.selectionId) -and $Context.includesSubfolders -is [bool] -and $Context.includesSubfolders }
        'cloudflare.paid' { return Test-SetupText $Context.label }
        'cloudflare.account' {
            if (-not (Test-SetupInteger $Context.totalPages) -or -not (Test-SetupInteger $Context.page 1 $Context.totalPages) -or
                $Context.choices -isnot [Collections.IList] -or $Context.choices.Count -lt 1 -or $Context.choices.Count -gt 25) { return $false }
            $seen=@{}
            foreach ($choice in $Context.choices) {
                if (-not (Test-SetupShape $choice @('id','label','accountId')) -or -not (Test-SetupId $choice.id) -or
                    -not (Test-SetupId $choice.accountId) -or -not (Test-SetupText $choice.label) -or $seen.ContainsKey($choice.id)) { return $false }
                $seen[$choice.id]=$true
            }
        }
        { $_ -cin @('host.approve','passkey.choice','passkey.start') } {
            return $Context.hostname -is [string] -and $Context.hostname -cmatch '\A[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]\z' -and
                $Context.hostname.Contains('.') -and -not $Context.hostname.Contains('..')
        }
        { $_ -cin @('connection.preview','connection.replace') } {
            if ($Context.summary -isnot [Collections.IList] -or $Context.summary.Count -gt 25) { return $false }
            foreach ($change in $Context.summary) {
                if (-not (Test-SetupShape $change @('changeKind','targetLabel')) -or -not (Test-SetupText $change.targetLabel) -or
                    $change.changeKind -cnotmatch '\A[a-z][a-z-]{0,31}\z') { return $false }
            }
        }
        { $_ -cin @('retry.proof','retry.record') } { return $Context.checkpointClass -cin @('fresh','continue','finished','partial','unknown') }
        'source.review' {
            if ($Context.sourceId -cnotin @('folder','drive','gmail','calendar') -or
                -not (Test-SetupInteger $Context.previewRevision) -or
                ($null -ne $Context.count -and -not (Test-SetupInteger $Context.count 0 9007199254740991))) { return $false }
            foreach ($date in @($Context.from,$Context.through)) {
                if ($null -ne $date -and ($date -isnot [string] -or $date -cnotmatch '\A[0-9]{4}-[0-9]{2}-[0-9]{2}\z')) { return $false }
            }
        }
        'claude.checkup' { return $Context.reason -cin @('timed-out','unverified') }
        'doctor.action' { return (Test-SetupText $Context.toolVersion 80) -and ($Context.stateId -cmatch '\A[a-z][a-z0-9-]{0,63}\z') }
    }
    return $true
}
function Request-SetupAnswer {
    param([string]$Key,$Context,[int]$Revision,[string]$Binding)
    if (@($script:SetupKeys.Keys) -cnotcontains $Key -or -not (Test-SetupInteger $Revision) -or -not (Test-SetupDigest $Binding)) { throw 'SETUP_CONTROL_PROMPT' }
    if (-not (Test-SetupContext $Key $Context) -or $script:SetupWireBusy) { throw 'SETUP_CONTROL_PROMPT' }
    $wire=Get-SetupWire
    $script:SetupWireBusy=$true
    try {
        $prompt=@{v=2;type='prompt';run=$wire.run;lease=$wire.lease;seq=$wire.nextSeq
            request=[Guid]::NewGuid().ToString('N');key=$Key;revision=$Revision;binding=$Binding;context=$Context}
        Send-SetupFrame $wire.pipe $prompt
        $reply=Read-SetupFrame $wire.pipe
        $valid=Test-SetupReply $prompt $reply
        $outcome=if (-not $valid) { 'invalid' } elseif ($reply.action -cin @('pause','help','needs-help')) { 'paused' }
            elseif ($reply.action -cin @('decline','free','cancel')) { 'declined' } else { 'accepted' }
        Send-SetupFrame $wire.pipe @{v=2;type='consumed';run=$wire.run;lease=$wire.lease;seq=$wire.nextSeq;request=$prompt.request;outcome=$outcome}
        if (-not $valid -or $outcome -ceq 'paused') { Stop-SetupControl }
        Read-SetupLeaseReady $wire
        return $reply
    } catch { Stop-SetupControl }
    finally { $script:SetupWireBusy=$false }
}
function Confirm-SetupAction {
    param([string]$Key,$Context,[int]$Revision,[string]$Binding,[string]$Action='approve')
    $reply=Request-SetupAnswer $Key $Context $Revision $Binding
    return $reply.action -ceq $Action -and $reply.value -is [bool] -and $reply.value
}
function Open-SetupProvider {
    param([string]$Operation,[string]$Provider,[string]$Binding,[ValidateSet('browser','embedded')][string]$Mode='browser')
    if (-not (Test-SetupId $Operation) -or -not (Test-SetupDigest $Binding) -or
        $Provider -cnotin @('google','cloudflare','claude','brain','model') -or
        ($Provider -ceq 'google' -and $Mode -cne 'browser') -or $script:SetupWireBusy) { throw 'SETUP_PROVIDER_INVALID' }
    $wire=Get-SetupWire
    $script:SetupWireBusy=$true
    try {
        $request=[Guid]::NewGuid().ToString('N')
        Send-SetupFrame $wire.pipe @{v=2;type='operation-open';run=$wire.run;lease=$wire.lease;seq=$wire.nextSeq
            request=$request;operation=$Operation;provider=$Provider;binding=$Binding;mode=$Mode}
        $result=Read-SetupFrame $wire.pipe
        if (-not (Test-SetupShape $result @('v','type','run','lease','request','operation','binding','result','reason')) -or
            -not (Test-SetupInteger $result.v 2 2) -or $result.type -cne 'operation-result' -or $result.run -cne $wire.run -or
            $result.lease -cne $wire.lease -or $result.request -cne $request -or $result.operation -cne $Operation -or
            $result.binding -cne $Binding -or $result.result -cnotin @('verified','cancelled','expired','failed') -or
            $result.reason -cnotmatch '\A[a-z][a-z0-9-]{0,63}\z') { throw 'SETUP_PROVIDER_RESULT' }
        $outcome=switch -CaseSensitive ($result.result) {
            'verified' { 'accepted' }
            'cancelled' { 'declined' }
            'expired' { 'paused' }
            'failed' { 'invalid' }
        }
        Send-SetupFrame $wire.pipe @{v=2;type='consumed';run=$wire.run;lease=$wire.lease;seq=$wire.nextSeq;request=$request;outcome=$outcome}
        if ($outcome -ceq 'paused') { Stop-SetupControl }
        Read-SetupLeaseReady $wire
        return $result
    } catch { Stop-SetupControl }
    finally { $script:SetupWireBusy=$false }
}
function Write-SetupStatus {
    param([string]$Operation,[ValidateSet('running','waiting','verified','paused','failed')][string]$State,
        [ValidateSet('none','awaiting-input','awaiting-provider','cancelled','expired','failed','host-lost','invalid','offline','setup-paused','timed-out','unavailable','unverified')][string]$Reason='none',[long]$WorkTick)
    if (-not (Test-VisualSession)) { return }
    if ($Operation -cnotin @('setup','tools','choices','claude','doctor','cloudflare','creation','smoke','passkey','model',
        'google','connection','sources','answer','help','recovery') -or -not (Test-SetupInteger $WorkTick 0 9007199254740991) -or
        $WorkTick -lt $script:SetupLastTick) { throw 'SETUP_CONTROL_STATUS' }
    $wire=Get-SetupWire
    try {
        Send-SetupFrame $wire.pipe @{v=2;type='status';run=$wire.run;lease=$wire.lease;operation=$Operation;state=$State;reason=$Reason;workTick=$WorkTick}
        $script:SetupLastTick=$WorkTick
    } catch { Stop-SetupControl }
}
function Get-SetupResumeDecision {
    param($Plan,[bool]$Retrying,[bool]$RecordExists,$Saved,$Evidence)
    $manifest=Get-SetupField $Plan 'manifest'
    $route=Get-SetupField $Plan 'routing'
    $exists=Get-SetupField $manifest 'exists'
    $recordState=Get-SetupField $manifest 'record_state'
    if (-not (Test-SetupInteger (Get-SetupField $Plan 'schema_version') 5 5) -or (Get-SetupField $Plan 'mode') -cne 'read_only_plan' -or
        $exists -isnot [bool] -or $exists -ne $RecordExists -or
        (Get-SetupField $Evidence 'verified') -isnot [bool] -or -not $Evidence.verified) { return 'unknown' }
    $resources=Get-SetupField $Evidence 'resources'
    if ($resources -isnot [Collections.IList]) { return 'unknown' }
    if (-not (Test-SetupId (Get-SetupField $Evidence 'accountId'))) { return 'unknown' }
    if (-not $Retrying -and -not $RecordExists -and $recordState -ceq 'not_created' -and
        (Get-SetupField $route 'intent') -ceq 'first_brain' -and (Get-SetupField $route 'action') -ceq 'fresh_setup' -and
        (Get-SetupField $route 'status') -ceq 'fresh_setup_ready' -and $null -eq (Get-SetupField $route 'issue_code')) {
        if ($resources.Count -eq 0) { return 'fresh' }
        return 'partial'
    }
    if (-not $Retrying) { return 'unknown' }
    $identity=Get-SetupField $Saved 'identity'
    $id=Get-SetupField $identity 'manifestIdentity'
    $account=Get-SetupField $identity 'accountId'
    if (-not (Test-SetupDigest $id) -or -not (Test-SetupId $account)) {
        if ($resources.Count -gt 0) { return 'partial' }; return 'unknown'
    }
    if ($account -cne (Get-SetupField $Evidence 'accountId') -or $id -cne (Get-SetupField $Evidence 'manifestIdentity')) { return 'unknown' }
    if (-not $RecordExists -or $recordState -cne 'provisioned' -or $resources.Count -eq 0 -or
        (Get-SetupField $Evidence 'priorRunEnded') -isnot [bool] -or -not $Evidence.priorRunEnded -or
        (Get-SetupField $Evidence 'continuationVerified') -isnot [bool] -or -not $Evidence.continuationVerified -or
        (Get-SetupField $route 'intent') -cne 'resume_interrupted' -or (Get-SetupField $route 'action') -cne 'resume_setup' -or
        (Get-SetupField $route 'status') -cne 'resume_setup_ready' -or $null -ne (Get-SetupField $route 'issue_code') -or
        (Get-SetupField $route 'creates_new_brain') -isnot [bool] -or $route.creates_new_brain) { return 'partial' }
    if ((Get-SetupField $Evidence 'finished') -is [bool] -and $Evidence.finished) { return 'finished' }
    return 'continue'
}
