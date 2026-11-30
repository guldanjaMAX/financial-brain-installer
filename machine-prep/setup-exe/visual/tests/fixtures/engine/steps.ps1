# Windows PowerShell 5.1. Each CMD inherits a real console; no secret is captured.
[CmdletBinding()]
param([ValidateSet(2, 3, 4)][int]$Step = 2, [ValidateSet('fable','opus')][string]$ClaudeModel='fable', [switch]$StepsFunctionsOnly)
. (Join-Path $PSScriptRoot 'start.ps1') -FunctionsOnly -Model $ClaudeModel
$script:Reached = New-Object 'System.Collections.Generic.List[string]'
# The product's setup CLI has no --limit. Keep its published interactive,
# credential and lifecycle boundaries; constrain only its first ingest callback.
$script:FirstFilesRunner = @'
(async () => {
  const { readFileSync, writeFileSync, existsSync, lstatSync, realpathSync, statSync } = await import('node:fs');
  const { resolve, dirname, join, parse } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const [brain, mode, record, documents, selected, seconds] = process.argv.slice(3);
  const folder = selected === '-' ? '' : selected;
  const key = value => resolve(value).toLowerCase();
  function checkFolder() {
    if (!folder) return;
    const stop = () => { const error = Error(); error.code = 'FIRST_FILES_FOLDER_TOO_BROAD'; throw error; };
    const chosen = key(realpathSync(folder));
    const profile = key(realpathSync(process.env.USERPROFILE));
    const docs = documents === '-' ? '' : key(realpathSync(documents));
    if (!statSync(folder).isDirectory() || chosen === key(parse(folder).root) ||
        chosen === profile || profile.startsWith(chosen + '\\') ||
        profile.startsWith(chosen + '/') || (docs && chosen === docs)) stop();
    for (let cursor = resolve(folder);;) {
      if (lstatSync(cursor).isSymbolicLink()) stop();
      const parent = dirname(cursor); if (parent === cursor) break; cursor = parent;
    }
  }
  if (mode !== 'health') checkFolder();
  let healthTimer;
  if (mode === 'health') {
    const budget = Number(seconds);
    if (!Number.isFinite(budget) || budget <= 0 || budget > 15) throw Error();
    // Include package import time in the same hard child-process deadline.
    healthTimer = setTimeout(() => process.exit(1), Math.ceil(budget * 1000));
  }
  // argv[1] is encoded wrapper source, never the Brain bin, so import cannot dispatch CLI main.
  const product = await import(pathToFileURL(brain).href);
  const marker = join(dirname(record), 'FIRST-FILES-BATCH-DONE.txt');
  const batchText = 'The first batch returned exit zero; remaining files still need loading.';
  function save(path, text) {
    if (existsSync(path)) { if (readFileSync(path, 'utf8') !== text) throw Error(); }
    else writeFileSync(path, text, {flag: 'wx'});
  }
  if (mode === 'setup') {
    const flags = {'cloudflare-callback': true, 'cloudflare-account': 'create'};
    if (folder) flags.path = folder;
    const output = console.log;
    console.log = (...values) => output(...values.map(value => typeof value === 'string' ? value
      .replaceAll('creating your Brain \u00b7 about 3 min', 'creating your Brain \u00b7 about 5 to 10 minutes')
      .replaceAll('Your Brain is running. So far it holds only a small test note, so it can\'t answer questions about your business yet. Next, we\'ll connect Google or load one folder.',
        folder ? 'Your Brain is running. Its first batch is loaded; search is still being checked. Remaining files will continue in the background after setup.' : 'Your Brain is running. No local folder was loaded. We will check it with one public test note, then connect Google.') : value));
    try {
      await product.runCliCommandWithCredentialBoundary('setup', () => product.cmdSetupInteractive(record, {
        flags,
        askFn: (question, fallback) => question === 'A folder to load now (blank to skip)' ? '' : product.askForTesting(question, fallback),
        setupOptions: {prepareSetupAdminKey: async (target, manifest, options) => {
          // The wizard has saved STEP 2; its selected-account credential is still active.
          const cfg = manifest.infrastructure.cloudflare;
          for (;;) {
            const slug = manifest.client.slug;
            const dbName = product.chooseDbName(cfg, slug);
            let database;
            for (let page = 1; ; page++) {
              if (page > 1000) throw Error('Setup could not finish checking database names. Retry this setup.');
              const inventory = await product.cloudflareApiRequest(
                `/accounts/${cfg.account_id}/d1/database?per_page=100&page=${page}`, {envelope: true});
              if (!Array.isArray(inventory?.result) || inventory.result.some(db =>
                typeof db?.name !== 'string' || typeof db?.uuid !== 'string')) {
                throw Error('Setup could not read the database names. Retry this setup.');
              }
              database = inventory.result.find(db => db.name === dbName);
              if (database) break;
              const pages = inventory.result_info?.total_pages;
              if (pages !== undefined && (!Number.isInteger(pages) || pages < 0)) {
                throw Error('Setup could not read the database name pages. Retry this setup.');
              }
              if (pages !== undefined ? page >= pages : inventory.result.length < 100) break;
            }
            if (!database || (cfg.d1_database_id && String(cfg.d1_database_id) === String(database.uuid))) break;
            const warning = `A Brain named "${slug}" already exists in this Cloudflare account. Setup will not touch it.`;
            // A saved resource id is a resume claim, never permission to rename that install.
            if (cfg.d1_database_id || cfg.kv_namespace_id || cfg.r2_bucket) {
              throw Error(warning + '\nThis setup file already records resources. Keep it for review and start a separate Setup with a different name.');
            }
            const before = readFileSync(target, 'utf8');
            const fallback = slug.slice(0, 40) + '2';
            let replacement;
            do {
              replacement = String(await product.askForTesting(warning + ' Type a different short name', fallback)).trim().toLowerCase();
              if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(replacement)) {
                console.log('Use 2 to 41 lowercase letters, numbers and hyphens.');
              }
            } while (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(replacement));
            const fresh = product.buildSetupManifest({display: manifest.client.display_name,
              slug: replacement, accountId: cfg.account_id, authProfile: cfg.auth_profile,
              googleConnect: manifest.operations?.google_connect});
            if (readFileSync(target, 'utf8') !== before) throw Error('The setup file changed while choosing a name. Keep it for review.');
            manifest.client.slug = fresh.client.slug;
            manifest.brain.worker_name = fresh.brain.worker_name;
            cfg.d1_database_name = fresh.infrastructure.cloudflare.d1_database_name;
            // These are absent in a wizard-created file; provision derives both from the new worker/slug.
            delete cfg.vectorize_index;
            delete manifest.brain.domain;
            writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n');
          }
          return product.prepareSetupAdminKey(target, manifest, options);
        }, cmdIngest: async target => {
          if (!folder || resolve(target) !== resolve(record)) throw Error();
          checkFolder();
          await product.cmdIngest(target, {flags: {path: folder, source: 'documents', limit: '200'}});
          save(marker, batchText);
        }},
      }), {manifestPath: record});
    } finally { console.log = output; product.closePromptsForTesting(); }
  } else if (mode === 'health') {
    if (!JSON.parse(readFileSync(record, 'utf8').replace(/^\uFEFF/, '')).brain?.domain) throw Error();
    try {
      // Direct health export has no post-command assistant repair hook. It checks
      // public /health plus authenticated /documents backlog and query visibility.
      await product.cmdHealth(record, {durableAdminKeyOnly: true, expectDrainMode: 'active', requireProjectionReady: true});
    } finally { clearTimeout(healthTimer); product.closePromptsForTesting(); }
  } else if (mode === 'google') {
    // The inner wizard labels the kit app as company-owned. Reuse the explicit
    // manifest/kit route, rather than reclassifying it through environment IDs.
    const { spawnSync } = await import('node:child_process');
    const env = {};
    for (const name of ['PATH','HOME','USER','LOGNAME','TMPDIR','SystemRoot','SYSTEMROOT',
      'WINDIR','ComSpec','COMSPEC','TEMP','TMP','USERPROFILE','HOMEDRIVE','HOMEPATH',
      'APPDATA','LOCALAPPDATA','USERNAME','USERDOMAIN','BRAIN_NO_WRANGLER_LOGIN','BRAIN_LAUNCHCTL']) {
      if (typeof process.env[name] === 'string') env[name] = process.env[name];
    }
    const result = spawnSync(process.execPath, [brain,'connect','google','--manifest',record,
      '--scopes','drive,gmail,calendar'], {env,stdio:'inherit',shell:false});
    if (result.error || result.signal || result.status !== 0) throw Error();
  } else if (mode === 'remaining') {
    if (!folder || readFileSync(marker, 'utf8') !== batchText) throw Error();
    await product.runCliCommandWithCredentialBoundary('ingest', () =>
      product.cmdIngest(record, {flags: {path: folder, source: 'documents'}}), {manifestPath: record});
    save(join(dirname(record), 'FIRST-FILES-BACKGROUND-DONE.txt'), 'Remaining first files returned exit zero; live acceptance is separate.');
  } else throw Error();
})().catch(async error => {
  const special = error?.code === 'FIRST_FILES_FOLDER_TOO_BROAD';
  const reason = special ? ['Please pick the one folder with your business files'] : String(error?.message || '')
    .split(/\r\n|\r|\n/).slice(0, 8).map(line => line
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, ''))
    .filter(line => line && !/token|secret|password|authorization|bearer/i.test(line));
  for (const line of reason) console.error(line);
  // A caller-owned unique file carries only sanitized reasons, preserving the real console/TTY.
  if (process.argv[9]) {
    try {
      const {writeFileSync} = await import('node:fs');
      writeFileSync(process.argv[9], JSON.stringify(reason), {flag: 'wx'});
    } catch { /* The console reason remains visible if the note channel is unavailable. */ }
  }
  if (!special) console.error('Setup file check or product step did not finish. Preserve this run for review.');
  process.exitCode = 1;
});
'@
function Get-FirstFilesBlockedFolders {
    return @($env:USERPROFILE, [Environment]::GetFolderPath('MyDocuments'))
}
function Assert-FirstFilesFolder([string]$Folder) {
    $script:Reached.Add('first-files-folder-guard')
    if (-not $Folder) { return '' }
    $plain = 'Please pick the one folder with your business files'
    try {
        $full = Assert-LocalPath $Folder
        $chosen = $full.TrimEnd('\','/')
        $root = [IO.Path]::GetPathRoot($full).TrimEnd('\','/')
        if ($chosen -ieq $root -or $full -match '["\x00-\x1f]') { throw 'FIRST_FILES_FOLDER_TOO_BROAD' }
        foreach ($blocked in @(Get-FirstFilesBlockedFolders)) {
            if (-not $blocked) { continue }
            $other = [IO.Path]::GetFullPath($blocked).TrimEnd('\','/')
            if ($chosen -ieq $other -or $other.StartsWith($chosen+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'FIRST_FILES_FOLDER_TOO_BROAD' }
        }
        return $full
    } catch {
        $script:FailureNext = $plain
        Write-Host $plain
        throw 'FIRST_FILES_FOLDER_TOO_BROAD'
    }
}
function Get-FirstFilesProcessArguments([string]$Mode, [string]$Folder, [double]$Seconds=15) {
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script:FirstFilesRunner))
    $docs = [Environment]::GetFolderPath('MyDocuments')
    if (-not $docs) { $docs = '-' }
    if (-not $Folder) { $Folder = '-' }
    return ,@('-e', "eval(Buffer.from(process.argv[1], 'base64').toString('utf8'))", $encoded,
        'financial-brain-wrapper', $script:Brain, $Mode, $script:Manifest, $docs, $Folder,
        $Seconds.ToString([Globalization.CultureInfo]::InvariantCulture))
}
function Invoke-FirstFilesCommand([string[]]$Arguments) {
    $script:StopReasonLines = @()
    $reasonPath = Join-Path $script:Run ('SETUP-REASON-'+[Guid]::NewGuid().ToString('N')+'.json')
    $null = Assert-LocalPath $reasonPath
    try {
        & $script:Node @Arguments $reasonPath
        $script:NativeExit = $LASTEXITCODE
    } finally {
        if (Test-Path -LiteralPath $reasonPath -PathType Leaf) {
            $null = Assert-LocalPath $reasonPath
            # PS 5.1 ConvertFrom-Json emits a JSON array as ONE object; enumerate it so lines are not nested (MAIN 11-29).
            $parsed = Get-Content -LiteralPath $reasonPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $reason = @($parsed | ForEach-Object { [string]$_ })
            Set-StopReason ($reason -join "`n")
        }
    }
}
function Invoke-SetupCommand([string[]]$Arguments) {
    $script:Reached.Add('bounded-setup-command')
    $folder = if ($Arguments.Count -eq 7) { Assert-FirstFilesFolder $Arguments[6] } else { '' }
    $null = Install-WizardGoogleClient $script:Run
    $nativeArguments = Get-FirstFilesProcessArguments 'setup' $folder
    Invoke-FirstFilesCommand $nativeArguments
    if ($script:NativeExit -ne 0) { throw 'PRODUCT_STEP_FAILED' }
}
function Install-WizardGoogleClient([string]$Folder) {
    $client = Install-GoogleClient $Folder
    $destination = Join-Path $Folder 'financial-brain-google-client.json'
    $null = Assert-LocalPath $destination
    $expected = (Get-FileHash -LiteralPath $client -Algorithm SHA256).Hash
    if (Test-Path -LiteralPath $destination) {
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf) -or
            (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -cne $expected) { throw 'GOOGLE_FILE_CONFLICT' }
    } else {
        $inputFile = [IO.File]::OpenRead($client)
        try {
            $outputFile = [IO.File]::Open($destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $inputFile.CopyTo($outputFile) } finally { $outputFile.Dispose() }
        } finally { $inputFile.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -cne $expected) { throw 'GOOGLE_COPY_MISMATCH' }
    $script:Reached.Add('google-wizard-file-present')
    return $destination
}
function Get-ReadinessSeconds { return [Diagnostics.Stopwatch]::GetTimestamp() / [double][Diagnostics.Stopwatch]::Frequency }
function Invoke-HealthCommand([double]$Seconds) {
    $arguments = Get-FirstFilesProcessArguments 'health' '' $Seconds
    $script:HealthExit=$null
    # The child has a hard time budget. Nothing from health is kept or printed.
    & { $ErrorActionPreference='Continue'; $global:LASTEXITCODE=$null; & $script:Node @arguments 2>$null; $script:HealthExit=$global:LASTEXITCODE } | Out-Null
    return $script:HealthExit -eq 0
}
function Wait-FirstFilesReady {
    $script:Reached.Add('first-files-health-wait')
    $deadline = (Get-ReadinessSeconds) + 900
    $nextLine = [double]::PositiveInfinity
    while ($true) {
        $remaining = $deadline - (Get-ReadinessSeconds)
        if ($remaining -le 0) { break }
        if ($remaining -le $nextLine) {
            $minutes = [int][Math]::Ceiling($remaining / 60)
            Write-Host ('Your new Brain is finishing its first files. About '+$minutes+' minutes at most; checking every few seconds.')
            $nextLine = $remaining - 60
        }
        if (Invoke-HealthCommand ([Math]::Min(15,$remaining))) {
            if ((Get-ReadinessSeconds) -lt $deadline) { return }
            break
        }
        $remaining = $deadline - (Get-ReadinessSeconds)
        if ($remaining -gt 0) { Start-Sleep -Seconds ([int][Math]::Min(15,[Math]::Ceiling($remaining))) }
    }
    $script:FailureNext = 'Your new Brain is still finishing its first files after 15 minutes. Setup has paused. Open this help note with your installer, then run Setup again to continue here.'
    Write-Host $script:FailureNext
    throw 'FIRST_FILES_NOT_READY'
}
function ConvertTo-FirstFilesNativeArgument([string]$Value) {
    if ($Value -match '["\x00-\x1f]') { throw 'FIRST_FILES_ARGUMENT_INVALID' }
    return '"'+[regex]::Replace($Value,'(\\+)$','$1$1')+'"'
}
function Start-RemainingFirstFiles {
    if (-not $script:Run) { return }
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'FIRST-FILES-BATCH-DONE.txt') -PathType Leaf) -or
        (Test-Path -LiteralPath (Join-Path $script:Run 'FIRST-FILES-BACKGROUND-DONE.txt'))) { return }
    $script:Reached.Add('remaining-first-files-plan')
    $path = Join-Path $script:Run 'CREATE-STARTED.json'; $null=Assert-LocalPath $path
    $state = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $arguments = @($state.arguments)
    if ($state.schema -ne 1 -or $arguments.Count -ne 7 -or $arguments[0] -cne 'setup' -or
        $arguments[1] -cne $script:Manifest -or $arguments[2] -cne '--cloudflare-callback' -or
        $arguments[3] -cne '--cloudflare-account' -or $arguments[4] -cne 'create' -or
        $arguments[5] -cne '--path') { throw 'SAVED_COMMAND_INVALID' }
    $folder = Assert-FirstFilesFolder $arguments[6]
    $nativeArguments = Get-FirstFilesProcessArguments 'remaining' $folder
    $quoted = @($nativeArguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
    # Product lifecycle/source leases serialize retries; unchanged files resume.
    # No stdout/stderr files: private paths and contents never enter a help note.
    $null = Start-Process -FilePath $script:Node -ArgumentList $quoted -WorkingDirectory $script:Run -WindowStyle Hidden -PassThru
    Write-Host 'The rest of your chosen folder is continuing in the background. New files may take a while to become searchable.'
}
function Get-SetupDecision($Plan, [bool]$Retrying, [bool]$RecordExists) {
    $script:Reached.Add('plan-decision')
    if ($Plan.schema_version -ne 5 -or $Plan.mode -cne 'read_only_plan' -or
        [bool]$Plan.manifest.exists -ne $RecordExists) { return 'stop' }
    $route = $Plan.routing
    if (-not $Retrying -and -not $RecordExists -and
        $route.intent -ceq 'first_brain' -and $route.action -ceq 'fresh_setup' -and
        $route.status -ceq 'fresh_setup_ready' -and $null -eq $route.issue_code -and
        $Plan.manifest.record_state -ceq 'not_created') { return 'fresh' }
    if ($Retrying -and $route.intent -ceq 'resume_interrupted' -and $route.action -ceq 'stop') {
        if ($route.issue_code -ceq 'INTERRUPTED_INSTALL_RECORD_MISSING' -and -not $RecordExists -and
            $Plan.manifest.record_state -ceq 'not_created') { return 'resume-missing' }
        if ($route.issue_code -ceq 'INSTALL_RECORD_UNPROVEN' -and $RecordExists -and
            $Plan.manifest.record_state -ceq 'unproven') { return 'resume-unproven' }
    }
    return 'stop'
}
function Select-SourceFolder {
    Add-Type -AssemblyName System.Windows.Forms
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.StartPosition = 'CenterScreen'
    $picker = New-Object System.Windows.Forms.FolderBrowserDialog
    $picker.Description = 'Choose the folder with your financial files'
    $picker.ShowNewFolderButton = $false
    $picker.SelectedPath = ''
    try {
        if ($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { return $picker.SelectedPath }
        return ''
    } finally { $picker.Dispose(); $owner.Dispose() }
}
function New-SetupArguments([string]$Record, [string]$Folder) {
    $result = @('setup', $Record, '--cloudflare-callback', '--cloudflare-account', 'create')
    if ($Folder) { $result += @('--path', (Assert-FirstFilesFolder $Folder)) }
    return ,$result
}
function Invoke-SetupFromPlan($Plan, [bool]$Retrying, [bool]$RecordExists, [string[]]$SavedArguments,
    [scriptblock]$Confirm, [scriptblock]$Pick, [scriptblock]$Save, [scriptblock]$RunCommand) {
    $decision = Get-SetupDecision $Plan $Retrying $RecordExists
    if ($decision -ceq 'stop') { throw 'SETUP_PLAN_STOP' }
    if ($Retrying) {
        $script:Reached.Add('retry-proof')
        if (-not (& $Confirm 'Choose No unless a technical reviewer has confirmed BOTH: the old setup has ended; the SAME approved Cloudflare account has NO Worker, database or index for this Brain in Workers & Pages, Storage & Databases > D1, and AI > Vectorize. If anything exists or is uncertain, choose No.')) {
            throw 'RETRY_PROOF_MISSING'
        }
        if ($decision -ceq 'resume-unproven' -and
            -not (& $Confirm 'Installer: have you reviewed and confirmed this is the exact saved setup file for this same unfinished install? No means preserve it for review.')) {
            throw 'SAVED_RECORD_UNPROVEN'
        }
        $arguments = $SavedArguments
        if ($arguments.Count -notin @(5, 7) -or $arguments[0] -cne 'setup' -or
            $arguments[1] -cne $script:Manifest -or $arguments[2] -cne '--cloudflare-callback' -or
            $arguments[3] -cne '--cloudflare-account' -or $arguments[4] -cne 'create' -or
            ($arguments.Count -eq 7 -and ($arguments[5] -cne '--path' -or -not $arguments[6]))) {
            throw 'SAVED_COMMAND_INVALID'
        }
    } else {
        $script:Reached.Add('folder-picker')
        $folder = Assert-FirstFilesFolder (& $Pick)
        if (-not $folder) {
            $script:Reached.Add('picker-cancel')
            if (-not (& $Confirm 'Set up without loading a local folder now? No stops setup. No folder will be loaded unless you choose one here.')) { throw 'FOLDER_CANCEL_STOP' }
        } else {
            if (-not (& $Confirm 'Add the selected folder and all folders inside it to your Brain now? Continue only for the agreed folder, never your whole Windows user folder.')) { throw 'FOLDER_NOT_APPROVED' }
        }
        $arguments = New-SetupArguments $script:Manifest $folder
        & $Save $arguments
    }
    if ($arguments.Count -eq 7) { $null = Assert-FirstFilesFolder $arguments[6] }
    $script:Reached.Add('setup-approval')
    if (-not (& $Confirm 'Approve these changes: create your Brain in the agreed Cloudflare account with a Paid plan; add only your selected folder, if any; and add the local Claude connection and answer guides? Account, payment and safety questions still follow.')) {
        throw 'SETUP_NOT_APPROVED'
    }
    Write-Host 'Installer: keep control of the number 2 window and answer its nonsecret product questions; none ask for passwords.'
    Confirm-Private 'Client: take over only for browser sign-in, account choice, codes and payment. Hide private screens, then allow the installer back to this number 2 window. Repeat the handoff for every private moment (about 20 to 45 minutes).'
    $script:Reached.Add('setup-command')
    & $RunCommand $arguments
}
function Install-GoogleClient([string]$Folder) {
    $script:Reached.Add('google-kit-check')
    $source=Join-Path $Folder 'kit\google-desktop-client.json'
    $client=Join-Path $Folder 'google-desktop-client.json'
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        $script:FailureNext='Ask your installer for the Google file'
        throw 'GOOGLE_FILE_MISSING'
    }
    $null=Assert-LocalPath $source
    $sourceHash=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
    $null=Assert-LocalPath $client
    if (Test-Path -LiteralPath $client) {
        $script:Reached.Add('google-existing-check')
        if (-not (Test-Path -LiteralPath $client -PathType Leaf) -or
            (Get-FileHash -LiteralPath $client -Algorithm SHA256).Hash -cne $sourceHash) {
            $script:FailureNext='A different Google file is already here. Keep both files closed; ask your installer for technical review.'
            throw 'GOOGLE_FILE_CONFLICT'
        }
    } else {
        $script:Reached.Add('google-copy')
        # FileMode.CreateNew refuses a file that appeared after the existence check.
        $inputFile=[IO.File]::OpenRead($source)
        try {
            $outputFile=[IO.File]::Open($client,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $inputFile.CopyTo($outputFile) } finally { $outputFile.Dispose() }
        } finally { $inputFile.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $client -Algorithm SHA256).Hash -cne $sourceHash) { throw 'GOOGLE_COPY_MISMATCH' }
    return $client
}
function Invoke-GoogleStep([string]$Folder, [scriptblock]$RunCommand) {
    $script:Reached.Add('google-file-check')
    $client=Install-GoogleClient $Folder
    $script:Reached.Add('google-file-present')
    if (-not (Show-YesNo 'Allow the supplied app to connect only your Google Drive, Gmail and Calendar? Your Workspace administrator may need to approve it. This connects access; adding and checking records is a separate step.')) { throw 'GOOGLE_NOT_APPROVED' }
    Confirm-Private 'Google will open. Client: choose your approved account and approve the stated access yourself (about 5 to 15 minutes; administrator preparation may take longer).'
    & $RunCommand @((Join-Path $Folder 'company-google.mjs'), (Join-Path $Folder 'package\brain.mjs'), $client)
}
function Invoke-ClaudeStep([scriptblock]$RunCommand) {
    $script:Reached.Add('claude-preview')
    & $RunCommand @('mcp-config', $script:Manifest)
    $script:Reached.Add('claude-approval')
    if (-not (Show-YesNo 'Review the connection preview in this window. Does it match your expected Brain, and do you approve these local Claude connection changes? Choose No for anything unexpected.')) { throw 'CLAUDE_NOT_APPROVED' }
    $script:Reached.Add('claude-apply')
    & $RunCommand @('mcp-config', $script:Manifest, '--apply')

}
function Get-ProductPlan([string]$Intent) {
    # Only read-only plan JSON is captured, in memory; never save it in a help note.
    $lines = @(& $script:Node $script:Brain technician $script:Manifest --intent $Intent --json 2>$null)
    $script:NativeExit = $LASTEXITCODE
    if ($LASTEXITCODE -ne 0) { throw 'PLAN_FAILED' }
    return (($lines -join "`n") | ConvertFrom-Json)
}
function Invoke-BrainCommand([string[]]$Arguments) {
    # No redirection, shell evaluation, credential reading, or automatic prompt answers.
    & $script:Node $script:Brain @Arguments
    $script:NativeExit = $LASTEXITCODE
    if ($LASTEXITCODE -ne 0) { throw 'PRODUCT_STEP_FAILED' }
}
function Save-Stage([string]$Name) {
    [IO.File]::WriteAllText((Join-Path $script:Run $Name), 'This stage returned exit zero; live acceptance is separate.', [Text.UTF8Encoding]::new($false))
}
function Add-SmokeDiagnostic([string]$Line) {
    # A reported result takes precedence over the legacy wording. Retain only
    # fields from that result or a reviewed legacy failure line.
    if ($script:SmokeCodeSource -ceq 'reported') { return }
    $line = [regex]::Replace($Line, '\x1b\[[0-9;]*m', '').Trim()
    $codes = 'INSTALL_SMOKE_(?:FINAL_HOST_REQUIRED|DURABLE_ADMIN_KEY_UNAVAILABLE|INGEST_UNCONFIRMED|INGEST_REFUSED|VECTOR_INCOMPLETE|SOURCE_RECEIPT_FAILED|DRAIN_FAILED|PRECHECK_FAILED)|NETWORK_UNREACHABLE'
    if ($line -cmatch ('^Smoke result: (' + $codes + ')(?: HTTP ([1-5][0-9]{2}))?( retry=address)?$') -or
        $line -cmatch ('^(?:Product error code: )?(' + $codes + ')$')) {
        $script:SmokeCode = $Matches[1]
        $script:SmokeCodeSource = 'reported'
        $script:SmokeHttp = [string]$Matches[2]
        $script:SmokeRetryAddress = $Matches.ContainsKey(3) -and (
            $script:SmokeCode -ceq 'NETWORK_UNREACHABLE' -or
            ($script:SmokeCode -ceq 'INSTALL_SMOKE_INGEST_UNCONFIRMED' -and $script:SmokeHttp -cin @('404','502','503','504')))
        return
    }
    if ($script:SmokeCode) { return }
    # 0.4.36 strips error.code before printing "fail" plus the message.
    $line = $line -creplace '^fail\s+', ''
    if ($line -cmatch '^the deployed smoke ingest returned HTTP ([1-5][0-9]{2})[.]') {
        $script:SmokeCode = 'INSTALL_SMOKE_INGEST_UNCONFIRMED'
        $script:SmokeHttp = $Matches[1]
    } elseif ($line -cmatch '^the deployed smoke ingest (returned no valid JSON receipt|receipt did not acknowledge the exact fixed document|receipt did not prove the exact fixed source and document identity)') {
        $script:SmokeCode = 'INSTALL_SMOKE_INGEST_UNCONFIRMED'
    } elseif ($line -cmatch '^the deployed Brain did not accept the fixed public smoke document') {
        $script:SmokeCode = 'INSTALL_SMOKE_INGEST_REFUSED'
    } elseif ($line -cmatch '^the first-install smoke requires brain[.]domain') {
        $script:SmokeCode = 'INSTALL_SMOKE_FINAL_HOST_REQUIRED'
    } elseif ($line -cmatch '^the first-install smoke could not read the manifest-declared durable admin key') {
        $script:SmokeCode = 'INSTALL_SMOKE_DURABLE_ADMIN_KEY_UNAVAILABLE'
    } elseif ($line -cmatch '^the smoke document was stored, but its vector work is not query-ready') {
        $script:SmokeCode = 'INSTALL_SMOKE_VECTOR_INCOMPLETE'
    } elseif ($line -cmatch '^source freshness receipt was not accepted \(([1-5][0-9]{2})\):') {
        $script:SmokeCode = 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED'
        $script:SmokeHttp = $Matches[1]
    } elseif ($line -cmatch '^the source freshness receipt(?: response)? (?:timed out after|failed talking to) ') {
        $script:SmokeCode = 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED'
    } elseif ($line -cmatch '^(?:drain failed|the brain is built, but it did not start answering in time) \(([1-5][0-9]{2})\)') {
        $script:SmokeCode = 'INSTALL_SMOKE_DRAIN_FAILED'
        $script:SmokeHttp = $Matches[1]
    } elseif ($line -cmatch '^(?:the drain (?:reached its |stopped making progress|receipt |conflict |busy receipt |timed out after |failed talking to )|drain returned HTTP success|the outbox is empty, but |no durable admin key was found[.])') {
        $script:SmokeCode = 'INSTALL_SMOKE_DRAIN_FAILED'
    } elseif ($line -cmatch '^\S+ could not be resolved \((?:ENOTFOUND|EAI_AGAIN)\)[.]') {
        $script:SmokeCode = 'NETWORK_UNREACHABLE'
        $script:SmokeRetryAddress = $true
    } elseif ($line -cmatch '^(?:the public first-install smoke ingest (?:timed out after 30s|failed talking to )|the TLS certificate for \S+ was rejected[.]|the connection to \S+ failed \((?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_[A-Z_]*TIMEOUT)\))') {
        $script:SmokeCode = 'NETWORK_UNREACHABLE'
    } elseif ($line -cmatch '^Need help with this[?] Run: .+ support --explain NETWORK_UNREACHABLE$') {
        $script:SmokeCode = 'NETWORK_UNREACHABLE'
        $script:SmokeCodeSource = 'reported'
        return
    }
    if ($script:SmokeCode) { $script:SmokeCodeSource = 'matched 0.4.36 message' }
}
function Invoke-SmokeCommand {
    $script:SmokeCode = ''; $script:SmokeCodeSource = ''; $script:SmokeHttp = ''
    $script:SmokeRetryAddress = $false
    $script:ProductFailureNotes = @()
    $script:NativeExit = $null
    # PS 5.1 wraps redirected native stderr in ErrorRecord objects. Continue is
    # confined to the child boundary; exit status still decides success.
    & {
        $ErrorActionPreference = 'Continue'
        # A local $LASTEXITCODE would hide the native exit code in Windows PowerShell 5.1; reset and read the global one.
        $global:LASTEXITCODE = $null
        & $script:Node $script:Brain technician $script:Manifest --intent existing_this_computer --run smoke
        $script:NativeExit = $global:LASTEXITCODE
    } 2>&1 | ForEach-Object {
        $message = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ }
        foreach ($line in ($message -split '\r?\n')) { Add-SmokeDiagnostic $line }
    }
    if ($script:NativeExit -ne 0) {
        $code = if ($script:SmokeCode) { $script:SmokeCode } else { 'not emitted or recognized' }
        $source = if ($script:SmokeCodeSource) { ' (' + $script:SmokeCodeSource + ')' } else { '' }
        $script:ProductFailureNotes = @('Product error code' + $source + ': ' + $code)
        if ($script:SmokeHttp) { $script:ProductFailureNotes += @('Product HTTP status: HTTP ' + $script:SmokeHttp) }
    }
    if ($script:NativeExit -ne 0) { throw 'PRODUCT_SMOKE_FAILED' }
}
# Read-only advisory, not proof that a browser can create or use a passkey.
# Microsoft CheckAvailabilityAsync and ms-settings documentation: see DEPENDENCIES.md.
function Get-WindowsHelloAvailability {
    $script:Reached.Add('hello-check')
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $resultType = [Windows.Security.Credentials.UI.UserConsentVerifierAvailability, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]
        $operation = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]::CheckAvailabilityAsync()
        $bridge = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -ceq 'AsTask' -and $_.IsGenericMethodDefinition -and
            $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -ceq 'IAsyncOperation`1'
        } | Select-Object -First 1
        if (-not $bridge) { return 'CheckError' }
        $task = $bridge.MakeGenericMethod($resultType).Invoke($null, @($operation))
        if (-not $task.Wait(3000)) {
            try { $operation.Cancel() } catch { }
            return 'CheckError'
        }
        switch ([string]$task.Result) {
            'Available' { return 'Ready' }
            'NotConfiguredForUser' { return 'NoPin' }
            'DeviceNotPresent' { return 'Unavailable' }
            'DisabledByPolicy' { return 'Unavailable' }
            default { return 'CheckError' }
        }
    } catch { return 'CheckError' }
}
function Open-WindowsSignInOptions {
    $null = Start-Process -FilePath 'ms-settings:signinoptions' -ErrorAction Stop
}
function Wait-WindowsPinSetup {
    Add-Type -AssemblyName System.Windows.Forms
    $null = [System.Windows.Forms.MessageBox]::Show(
        'In Sign-in options, choose PIN (Windows Hello) and finish setting it up privately. Come back here and choose OK when you are ready; Setup will check again. You can still set up your passkey later.',
        'Your turn: Windows PIN (about 2 minutes)', [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information)
}
function Prepare-WindowsHello {
    $script:Reached.Add('hello-preparation')
    try {
        $state = Get-WindowsHelloAvailability
        if ($state -cne 'NoPin') { return $state }
        Confirm-Private 'Client: set up your Windows PIN yourself, then return to this window (about 2 minutes).'
        if (-not (Show-YesNo 'Set up a Windows PIN (about 2 minutes) so your computer can create your passkey. Choose Yes to open Sign-in options; choose No to see your passkey choices.')) { return 'Unavailable' }
        Open-WindowsSignInOptions
        Wait-WindowsPinSetup
        return Get-WindowsHelloAvailability # Re-check after the owner returns.
    } catch { return 'CheckError' }
}
function Show-PasskeyChoice([switch]$OfferSetup) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Your turn: owner passkey (about 2 minutes)'
    $form.Font = [Drawing.Font]::new('Segoe UI', 11)
    $form.ClientSize = [Drawing.Size]::new(660, 285)
    $form.StartPosition = 'CenterScreen'
    $form.TopMost = $true
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
    $form.MaximizeBox = $false; $form.MinimizeBox = $false
    $form.Tag = 'stop'
    $label = New-Object System.Windows.Forms.Label
    $label.Location = [Drawing.Point]::new(18, 14); $label.Size = [Drawing.Size]::new(624, 70)
    $label.Text = if ($OfferSetup) {
        'You can create your passkey now on a supported device, or finish Setup and create it later. Keep sharing and remote control off for any private device prompt.'
    } else {
        'Choose Yes only if the page confirmed your passkey was created and you tested signing in. You can also finish Setup and create it later.'
    }
    $form.Controls.Add($label)
    $first = if ($OfferSetup) { 'Create my passkey now' } else { 'Yes, my passkey is created and works' }
    $values = @($(if ($OfferSetup) { 'create' } else { 'verified' }), 'later', 'stop')
    $labels = @($first, 'Set it up later', 'Stop for help')
    for ($i = 0; $i -lt 3; $i++) {
        $button = New-Object System.Windows.Forms.Button
        $button.Text = $labels[$i]; $button.Tag = $values[$i]
        $button.Location = [Drawing.Point]::new(18, (88 + 60 * $i))
        $button.Size = [Drawing.Size]::new(624, 48)
        $button.Add_Click({ $this.FindForm().Tag = $this.Tag; $this.FindForm().Close() })
        $form.Controls.Add($button)
    }
    try { $null = $form.ShowDialog(); return [string]$form.Tag }
    finally { $form.Dispose() }
}
function Save-PasskeyLater {
    $script:Reached.Add('passkey-later')
    $path = Join-Path $script:Run 'PASSKEY-LATER.txt'
    $null = Assert-LocalPath $path
    if (Test-Path -LiteralPath $path) {
        $null = Get-PasskeyState $script:Run
    } else {
        # Exclusive create preserves any file that appears after the path check.
        $file = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            $bytes = [Text.UTF8Encoding]::new($false).GetBytes((Get-PasskeyLaterText))
            $file.Write($bytes, 0, $bytes.Length)
        } finally { $file.Dispose() }
    }
    Write-PasskeyReminder
}
function Invoke-OwnerPasskey {
    $script:Stage = 'finish-setup'
    $state = Get-PasskeyState $script:Run
    if ($state -ceq 'done') { return }
    $script:Reached.Add('passkey-choice')
    $script:FailureNext = 'Passkey setup did not finish. Keep this window open and send the help note to your installer; reopen Setup with them to continue.'
    if ($state -ceq 'later') {
        $choice = Show-PasskeyChoice -OfferSetup
        if ($choice -ceq 'later') { Save-PasskeyLater; return }
        if ($choice -cne 'create') { throw 'PASSKEY_NOT_VERIFIED' }
    }
    Write-Host 'Your turn: preparing your owner passkey (about 2 minutes).'
    $hello = Prepare-WindowsHello
    if ($hello -in @('Unavailable', 'NoPin')) {
        $choice = Show-PasskeyChoice -OfferSetup
        if ($choice -ceq 'later') { Save-PasskeyLater; return }
        if ($choice -cne 'create') { throw 'PASSKEY_NOT_VERIFIED' }
    }
    # A failed or busy advisory never blocks the original ceremony.
    $plan = Get-ProductPlan 'existing_this_computer'
    $hostname = [string]$plan.manifest.final_hostname
    if (-not $hostname -or $plan.manifest.final_hostname_invalid -or $plan.manifest.record_state -cne 'provisioned') { throw 'FINAL_HOST_UNPROVEN' }
    Write-Host ('Your final Brain address: ' + $hostname)
    if (-not (Show-YesNo 'Installer and client: did you verify this final Brain address belongs to the exact approved Cloudflare account? Choose No if uncertain.')) { throw 'FINAL_HOST_NOT_APPROVED' }
    Confirm-Private 'Client: open the private link shown next on this computer. On that page choose Create my owner passkey and follow your device prompt yourself (about 2 minutes). Never send the link in chat.'
    $ceremonySucceeded = $false
    try {
        Invoke-BrainCommand @('technician', $script:Manifest, '--intent', 'existing_this_computer', '--run', 'passkey', '--confirm-host', $hostname)
        $ceremonySucceeded = $true
    } catch {
        if ($_.Exception.Message -cne 'PRODUCT_STEP_FAILED') { throw }
        Write-Host 'The passkey page could not be prepared. You can set it up later or stop for help.'
    }
    $choice = Show-PasskeyChoice
    if ($choice -ceq 'later') { Save-PasskeyLater; return }
    if ($choice -cne 'verified') { throw 'PASSKEY_NOT_VERIFIED' }
    if (-not $ceremonySucceeded) { throw 'PASSKEY_NOT_VERIFIED' }
    Save-Stage 'PASSKEY-DONE.txt'
}
function Finish-Creation {
    $script:Stage = 'finish-setup'
    $script:FailureNext = 'Preserve this folder and ask your installer to review the setup, public test note and passkey checks before continuing.'
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'SMOKE-DONE.txt'))) {
        Wait-FirstFilesReady
        $approval = Join-Path $script:Run 'SMOKE-APPROVED.txt'
        $approvedText = 'The owner approved the fixed public test note and its small usage cost.'
        if (Test-Path -LiteralPath $approval) {
            $null = Assert-LocalPath $approval
            if (-not (Test-Path -LiteralPath $approval -PathType Leaf) -or
                (Get-Content -LiteralPath $approval -Raw) -cne $approvedText) { throw 'SMOKE_APPROVAL_UNRECOGNIZED' }
        } else {
            if (-not (Show-YesNo 'Approve adding one fixed public test note, with its small usage cost, to check your new Brain? No private file is used.')) { throw 'SMOKE_NOT_APPROVED' }
            [IO.File]::WriteAllText($approval, $approvedText, [Text.UTF8Encoding]::new($false))
        }
        Write-Host 'Checking your new Brain with the approved public test note.'
        $started = Get-ReadinessSeconds
        for ($attempt = 1; $attempt -le 4; $attempt++) {
            try {
                Invoke-SmokeCommand
                Save-Stage 'SMOKE-DONE.txt'
                break
            } catch {
                if ($_.Exception.Message -cne 'PRODUCT_SMOKE_FAILED') { throw }
                if ($script:SmokeRetryAddress -and $attempt -lt 4) {
                    $seconds = 30 * $attempt
                    Write-Host ("Your new Brain's address may still be coming online. Retrying in " + $seconds + ' seconds. Retry waits total up to three minutes, plus the checks.')
                    Start-Sleep -Seconds $seconds
                    continue
                }
                $plain = if ($script:SmokeRetryAddress) {
                    'The address did not return a usable response for the test note after four checks.'
                } elseif ($script:SmokeCode -ceq 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED') {
                    'The test note was accepted, but its source receipt could not be confirmed.'
                } elseif ($script:SmokeCode -cin @('INSTALL_SMOKE_DRAIN_FAILED','INSTALL_SMOKE_VECTOR_INCOMPLETE')) {
                    'The test note was accepted, but its indexing check did not complete.'
                } elseif ($script:SmokeCode -ceq 'NETWORK_UNREACHABLE') {
                    'A connection problem interrupted the test note check.'
                } else {
                    'The public test note check did not complete.'
                }
                $elapsed = [int][Math]::Ceiling((Get-ReadinessSeconds) - $started)
                $script:ProductFailureNotes += @("Test note attempts: $attempt", "Test note elapsed: $elapsed seconds")
                $script:FailureNext = $plain + ' ' + $script:FailureNext
                Write-Host $plain
                throw
            }
        }
    }
    Invoke-OwnerPasskey
    $script:FailureNext = 'Preserve this folder and ask your installer to review the unfinished setup check before continuing.'
    # Keep the key out of this wrapper. The optional dashboard entry stays owner-only.
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt'))) {
        if (Show-YesNo 'Set up the optional paid Brain answer model now? It has a separate cost from your Claude subscription. Yes starts private setup; No saves your choice to skip it for now.') {
            Confirm-Private 'Client: review the separate model cost and enter any credential only in the official dashboard opened by the product. Keep sharing off (about 5 to 15 minutes).'
            Invoke-BrainCommand @('technician', $script:Manifest, '--intent', 'existing_this_computer', '--run', 'anthropic', '--key-set-in-dashboard')
        }
        Save-Stage 'ANSWER-CHOICE-DONE.txt'
    }
    Confirm-Private 'These checks may show private account or source details. Client: keep sharing and remote control off while they run (about 2 minutes).'
    Invoke-BrainCommand @('technician', $script:Manifest, '--intent', 'existing_this_computer', '--run', 'verify')
}
function Invoke-NumberedFlow([int]$First, [scriptblock]$RunStage, [scriptblock]$OpenSession) {
    if ($script:Run -and (Test-Path -LiteralPath (Join-Path $script:Run 'NUMBER-2-DONE.txt') -PathType Leaf) -and
        (Get-PasskeyState $script:Run) -ceq 'later') {
        Invoke-OwnerPasskey # Offer deferred setup even when number 2 is already complete.
    }
    $done=@{1='START-READY.txt';2='NUMBER-2-DONE.txt';3='GOOGLE-CONNECTED.txt';4='CLAUDE-CONNECTED.txt'}
    foreach ($number in $First..4) {
        if ($script:Run -and (Test-Path -LiteralPath (Join-Path $script:Run $done[$number]))) {
            foreach ($previous in 1..$number) {
                $path=Join-Path $script:Run $done[$previous]
                $null=Assert-LocalPath $path
                $expected=if ($previous -eq 1) { 'Preparation completed; this is not setup or release acceptance.' } else { 'This stage returned exit zero; live acceptance is separate.' }
                if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
                    (Get-Content -LiteralPath $path -Raw) -cne $expected) { throw 'STAGE_STATE_UNRECOGNIZED' }
            }
            continue
        }
        & $RunStage $number
    }
    Start-RemainingFirstFiles
    & $OpenSession
}
function Invoke-NumberedStage([int]$CurrentStep) {
    $script:Stage='number-'+$CurrentStep
    $script:Reached.Add('stage-'+$CurrentStep)
    $Host.UI.RawUI.WindowTitle='Financial Brain - number '+$CurrentStep
    $runner = { param([string[]]$Arguments)
        if ($Arguments[0] -ceq 'setup') { Invoke-SetupCommand $Arguments }
        else { Invoke-BrainCommand $Arguments }
    }
    if ($CurrentStep -eq 2) {
        Write-Host 'Number 2: creating your Brain and finishing its checks (about 30 to 60 minutes, plus sign-in or payment waits).'
        $statePath = Join-Path $script:Run 'CREATE-STARTED.json'
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'CREATE-DONE.txt'))) {
            $retry = Test-Path -LiteralPath $statePath -PathType Leaf
            $saved = @()
            if ($retry) {
                $null = Assert-LocalPath $statePath
                $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
                if ($state.schema -ne 1) { throw 'SAVED_COMMAND_INVALID' }
                $saved = @($state.arguments)
            }
            $plan = Get-ProductPlan $(if ($retry) { 'resume_interrupted' } else { 'first_brain' })
            $script:FailureNext = 'Confirm the old setup has ended; preserve this folder and ask your installer to check the saved setup plan and the same Cloudflare account before retrying number 2.'
            Invoke-SetupFromPlan $plan $retry (Test-Path -LiteralPath $script:Manifest -PathType Leaf) $saved `
                { param($Text) Show-YesNo $Text } { Select-SourceFolder } `
                { param($Arguments) [IO.File]::WriteAllText($statePath, (@{schema = 1; arguments = @($Arguments)} | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false)) } $runner
            Save-Stage 'CREATE-DONE.txt'
        }
        Finish-Creation
        Save-Stage 'NUMBER-2-DONE.txt'
    } elseif ($CurrentStep -eq 3) {
        $script:FailureNext = 'Keep this window open. Ask your installer for technical help with the Google file and any administrator approval before retrying number 3.'
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'NUMBER-2-DONE.txt') -PathType Leaf)) { throw 'CREATE_CHECKS_INCOMPLETE' }
        Write-Host 'Number 3: connecting Google (about 5 to 15 minutes, plus administrator approval).'
        Invoke-GoogleStep $script:Run {
            param([string[]]$Arguments)
            if (Test-Path -LiteralPath (Join-Path $script:Run 'financial-brain-google-client.json') -PathType Leaf) {
                $null = Install-WizardGoogleClient $script:Run
                $kitArguments = Get-FirstFilesProcessArguments 'google' ''
                Invoke-FirstFilesCommand $kitArguments
            } else {
                & $script:Node @Arguments
            }
            $script:NativeExit = $LASTEXITCODE
            if ($LASTEXITCODE -ne 0) { throw 'GOOGLE_CONNECT_FAILED' }
        }
        Save-Stage 'GOOGLE-CONNECTED.txt'
    } else {
        $script:FailureNext = 'Preserve this folder and ask your installer to review the connection preview before retrying number 4.'
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'NUMBER-2-DONE.txt') -PathType Leaf)) { throw 'CREATE_CHECKS_INCOMPLETE' }
        Write-Host 'Number 4: reviewing and connecting Claude (about 2 to 5 minutes).'
        Confirm-Private 'This preview can show local account labels. Client: keep sharing off until you decide it is safe to show the preview (about 1 minute).'
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt') -PathType Leaf)) { throw 'GOOGLE_CHECKS_INCOMPLETE' }
        Invoke-ClaudeStep $runner
        Save-Stage 'CLAUDE-CONNECTED.txt'
    }
}
if ($StepsFunctionsOnly) { return }
Set-ReadableConsole
try {
    $script:FailureNext='Open Financial Brain - files on your desktop. Keep this window open for technical review.'
    if ($env:OS -ne 'Windows_NT') { throw 'WINDOWS_REQUIRED' }
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NORMAL_USER_REQUIRED' }
    $script:Run=Assert-LocalPath (Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436')
    Test-ClientFiles $script:Run -AllowRunFiles
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'START-READY.txt') -PathType Leaf)) { throw 'PREPARATION_INCOMPLETE' }
    Set-Location -LiteralPath $script:Run
    $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
    $script:Brain=Join-Path $script:Run 'package\brain.mjs'
    $script:Node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Invoke-NumberedFlow $Step { param($Number) Invoke-NumberedStage $Number } {
        $claude=Find-Claude
        if (-not $claude) { $script:FailureNext='Run Financial Brain Setup again from financialbrain.ai/install'; throw 'CLAUDE_MISSING' }
        Write-Host 'Opening Claude: Default (Claude asks before each change; not automatic) (about 1 minute).'
        Open-Claude $claude $ClaudeModel
    }
    exit 0
} catch {
    if ($script:StopReasonLines.Count -eq 0) { Set-StopReason $_.Exception.Message }
    Stop-Launch $script:FailureNext
    exit 1
}
