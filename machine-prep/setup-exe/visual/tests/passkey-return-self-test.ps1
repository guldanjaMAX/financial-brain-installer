param([string]$Root, [string]$Output)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'PS51_REQUIRED' }
if (-not $Root) { throw 'ROOT_REQUIRED' }
if (-not $Output) { throw 'OUTPUT_REQUIRED' }
if ($env:BRAIN_NO_WRANGLER_LOGIN -ne '1' -or -not $env:HOME -or
    -not (Test-Path -LiteralPath $env:BRAIN_FIXTURE_ADMIN_KEY_FILE -PathType Leaf)) { throw 'FIXTURE_ENV_REQUIRED' }

$script:Passed = 0
$script:Failed = 0
function Test-Case([string]$Name, [scriptblock]$Test) {
    try {
        & $Test
        $script:Passed++
        Write-Output "PASS $Name"
    } catch {
        $script:Failed++
        Write-Output ("FAIL {0} {1}" -f $Name, $_.Exception.Message)
    }
}
function Assert-Equal($Actual, $Expected, [string]$Code) {
    if ($Actual -cne $Expected) { throw $Code }
}

function Invoke-Baseline {
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $Root 'in/in/base/steps.ps1'), [ref]$tokens, [ref]$errors)
    Assert-Equal $errors.Count 0 'BASELINE_PARSE'
    $finish = $ast.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq 'Finish-Creation'
    }, $false)
    . ([scriptblock]::Create($finish.Extent.Text))
    $script:Run = $Output
    $script:Manifest = 'fixture'
    $script:Calls = [Collections.Generic.List[string]]::new()
    function Test-Path {
        param([string]$LiteralPath)
        return $LiteralPath -notlike '*PASSKEY-DONE.txt'
    }
    function Get-ProductPlan {
        @{ manifest = @{ final_hostname = 'brain.example.invalid'; record_state = 'provisioned' } }
    }
    function Write-Host { }
    function Confirm-Private { $script:Calls.Add('briefing') }
    function Show-YesNo {
        param([string]$Question)
        if ($Question -like '*did you verify signing in*') { $script:Calls.Add('checkbox') }
        return $true
    }
    function Invoke-BrainCommand([string[]]$Arguments) {
        if ($Arguments -contains 'passkey') { $script:Calls.Add('invite-command') }
    }
    function Save-Stage([string]$Name) { $script:Calls.Add($Name) }
    Finish-Creation
    return $script:Calls.ToArray()
}

if (Test-Path -LiteralPath (Join-Path $Root 'in/in/base/steps.ps1') -PathType Leaf) {
    Test-Case 'baseline reaches invite then checkbox then marker' {
        $calls = Invoke-Baseline
        $invite = [array]::IndexOf($calls, 'invite-command')
        $checkbox = [array]::IndexOf($calls, 'checkbox')
        $marker = [array]::IndexOf($calls, 'PASSKEY-DONE.txt')
        Assert-Equal ($invite -ge 0 -and $invite -lt $checkbox -and $checkbox -lt $marker) $true 'BASELINE_NOT_REACHED'
    }
}

# Injected counterpart for the 02/03 join. It consumes the frozen return
# shape and calls the same receipt reader again after checkpoint recovery.
$script:Expected = [ordered]@{
    run='fixture-run'; lease='fixture-lease'; request='fixture-request'; operation='fixture-operation'
    binding='0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
}
$script:Attempt = 'a' * 24
$script:RpId = 'brain.example.invalid'

function New-ResultFixture([string]$Result = 'verified') {
    $event = [ordered]@{ type='operation-result'; result=$Result; reason='fixture' }
    foreach ($key in $script:Expected.Keys) { $event[$key] = $script:Expected[$key] }
    return [pscustomobject]$event
}

function New-StatusFixture([string]$Enrollment = 'verified', [string]$TestSignIn = 'verified') {
    return [pscustomobject]@{
        attempt=$script:Attempt; rpId=$script:RpId; enrollment=$Enrollment; testSignIn=$TestSignIn
        expiresAt=1800000900000
    }
}

function Invoke-ReturnFixture($Event, [scriptblock]$ReadStatus, [scriptblock]$Record, [switch]$Resume) {
    if (-not $Resume) {
        if ($null -eq $Event -or $Event.type -cne 'operation-result') { return 'pending' }
        foreach ($key in $script:Expected.Keys) {
            if ($Event.$key -cne $script:Expected[$key]) { return 'pending' }
        }
        if ($Event.result -cne 'verified') { return 'pending' }
    }
    try { $receipt = & $ReadStatus } catch { return 'failed' }
    if ($receipt.attempt -cne $script:Attempt -or $receipt.rpId -cne $script:RpId -or
        $receipt.enrollment -cne 'verified' -or $receipt.testSignIn -cne 'verified') { return 'pending' }
    & $Record
    return 'verified'
}

function Invoke-ForegroundFixture([scriptblock]$RequestForeground, [scriptblock]$Flash) {
    if (-not (& $RequestForeground)) { & $Flash }
}

function Copy-ReturnOverFixturePipe($Event) {
    $pipeName = 'fixture-passkey-return-' + [guid]::NewGuid().ToString('N')
    $server = [IO.Pipes.NamedPipeServerStream]::new(
        $pipeName, [IO.Pipes.PipeDirection]::In, 1,
        [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous)
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [IO.Pipes.PipeDirection]::Out)
    try {
        $waiting = $server.BeginWaitForConnection($null, $null)
        $client.Connect(2000)
        if (-not $waiting.AsyncWaitHandle.WaitOne(2000)) { throw 'PIPE_CONNECT_TIMEOUT' }
        $server.EndWaitForConnection($waiting)
        $reader = [IO.StreamReader]::new($server)
        $writer = [IO.StreamWriter]::new($client, [Text.UTF8Encoding]::new($false))
        try {
            $read = $reader.ReadLineAsync()
            $write = $writer.WriteLineAsync(($Event | ConvertTo-Json -Compress))
            if (-not $write.Wait(2000)) { throw 'PIPE_WRITE_TIMEOUT' }
            $flush = $writer.FlushAsync()
            if (-not $flush.Wait(2000)) { throw 'PIPE_FLUSH_TIMEOUT' }
            if (-not $read.Wait(2000)) { throw 'PIPE_READ_TIMEOUT' }
            return ($read.Result | ConvertFrom-Json)
        } finally {
            $writer.Dispose()
            $reader.Dispose()
        }
    } finally {
        $client.Dispose()
        $server.Dispose()
    }
}

if ($env:PASSKEY_RED -eq '1') {
    Test-Case 'fixture close without server proof cannot finish' {
        $calls = Invoke-Baseline
        Assert-Equal ($calls -contains 'PASSKEY-DONE.txt') $false 'CHECKBOX_MARKED_WITHOUT_PROOF'
    }
} else {
    Test-Case 'verified broker return traverses a Windows named pipe and reads server proof' {
        $event = Copy-ReturnOverFixturePipe (New-ResultFixture)
        $script:Trace = [Collections.Generic.List[string]]::new()
        $result = Invoke-ReturnFixture $event {
            $script:Trace.Add('status')
            New-StatusFixture
        } { $script:Trace.Add('marker') }
        Assert-Equal $result 'verified' 'VERIFIED_RESULT'
        Assert-Equal ($script:Trace -join ',') 'status,marker' 'MARKER_BEFORE_PROOF'
        Assert-Equal ($event.PSObject.Properties.Name -contains 'url') $false 'PRIVATE_LINK_ON_RETURN'
    }

    Test-Case 'window close and page success cannot finish' {
        foreach ($event in @($null, @{type='closed'}, @{type='done'})) {
            $result = Invoke-ReturnFixture $event { throw 'UNEXPECTED_POLL' } { throw 'UNEXPECTED_MARKER' }
            Assert-Equal $result 'pending' 'UNTRUSTED_RETURN'
        }
    }

    Test-Case 'cancelled expired and failed broker returns cannot finish' {
        foreach ($state in @('cancelled', 'expired', 'failed')) {
            $result = Invoke-ReturnFixture (New-ResultFixture $state) { throw 'UNEXPECTED_POLL' } { throw 'UNEXPECTED_MARKER' }
            Assert-Equal $result 'pending' 'UNTRUSTED_RESULT'
        }
    }

    Test-Case 'wrong run lease request operation and binding cannot finish' {
        foreach ($key in $script:Expected.Keys) {
            $event = New-ResultFixture
            $event.$key = 'different'
            $result = Invoke-ReturnFixture $event { throw 'UNEXPECTED_POLL' } { throw 'UNEXPECTED_MARKER' }
            Assert-Equal $result 'pending' 'UNBOUND_RETURN'
        }
    }

    Test-Case 'partial expired or revoked status cannot finish' {
        foreach ($state in @('pending', 'expired', 'revoked')) {
            $result = Invoke-ReturnFixture (New-ResultFixture) { New-StatusFixture 'verified' $state } { throw 'UNEXPECTED_MARKER' }
            Assert-Equal $result 'pending' 'UNVERIFIED_STATUS'
        }
    }

    Test-Case 'wrong server RP or attempt cannot finish' {
        foreach ($key in @('rpId', 'attempt')) {
            $script:Status = New-StatusFixture
            $script:Status.$key = 'different'
            $result = Invoke-ReturnFixture (New-ResultFixture) { $script:Status } { throw 'UNEXPECTED_MARKER' }
            Assert-Equal $result 'pending' 'UNBOUND_STATUS'
        }
    }

    Test-Case 'status failure stays unfinished' {
        $result = Invoke-ReturnFixture (New-ResultFixture) { throw 'FIXTURE_UNAVAILABLE' } { throw 'UNEXPECTED_MARKER' }
        Assert-Equal $result 'failed' 'STATUS_FAILURE'
    }

    Test-Case 'reopen after marker loss rechecks the same server proof' {
        $script:Trace = [Collections.Generic.List[string]]::new()
        $result = Invoke-ReturnFixture $null {
            $script:Trace.Add('status')
            New-StatusFixture
        } { $script:Trace.Add('marker') } -Resume
        Assert-Equal $result 'verified' 'RESUME_RESULT'
        Assert-Equal ($script:Trace -join ',') 'status,marker' 'RESUME_WITHOUT_STATUS'
        $result = Invoke-ReturnFixture $null { New-StatusFixture 'revoked' 'revoked' } { throw 'UNEXPECTED_MARKER' } -Resume
        Assert-Equal $result 'pending' 'REVOKED_RESUME'
    }

    Test-Case 'foreground denial requests attention without retrying foreground' {
        $script:Trace = [Collections.Generic.List[string]]::new()
        Invoke-ForegroundFixture { $script:Trace.Add('foreground'); $false } { $script:Trace.Add('attention') }
        Assert-Equal ($script:Trace -join ',') 'foreground,attention' 'FOREGROUND_DENIAL'
    }

    Test-Case 'foreground success requires one request' {
        $script:Trace = [Collections.Generic.List[string]]::new()
        Invoke-ForegroundFixture { $script:Trace.Add('foreground'); $true } { throw 'UNEXPECTED_ATTENTION' }
        Assert-Equal ($script:Trace -join ',') 'foreground' 'FOREGROUND_DUPLICATE'
    }
}

$receipt = [ordered]@{ passed = $script:Passed; failed = $script:Failed }
New-Item -ItemType Directory -Force -Path $Output | Out-Null
[IO.File]::WriteAllText((Join-Path $Output 'passkey-return-receipt.json'), ($receipt | ConvertTo-Json -Compress))
Write-Output ('PASSKEY_RETURN_PS51 passed={0} failed={1}' -f $script:Passed, $script:Failed)
if ($script:Failed) { exit 1 }
