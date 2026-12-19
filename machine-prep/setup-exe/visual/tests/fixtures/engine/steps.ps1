# Windows PowerShell 5.1. Each CMD inherits a real console; no secret is captured.
[CmdletBinding()]
param([ValidateSet(2, 3, 4)][int]$Step = 2, [ValidateSet('fable','opus')][string]$ClaudeModel='fable', [switch]$StepsFunctionsOnly)
$startPath=Join-Path $PSScriptRoot 'start.ps1'
if ($env:BRAIN_SETUP_SESSION) { . (Get-VisualEngineScript $startPath) -FunctionsOnly -Model $ClaudeModel }
else { . $startPath -FunctionsOnly -Model $ClaudeModel }
$script:Reached = New-Object 'System.Collections.Generic.List[string]'
$script:SetupSavedChoices=$null
$script:SetupSavedState=$null
$script:SetupModelNeedsConnectionRefresh=$false
$script:ClaudeConnectionAction='Open 4-Connect-Claude.cmd.'
# The product's setup CLI has no --limit. Keep its published interactive,
# credential and lifecycle boundaries; constrain only its first ingest callback.
$script:FirstFilesRunner = @'
(async () => {
  const { readFileSync, writeFileSync, existsSync, lstatSync, realpathSync, statSync } = await import('node:fs');
  const { resolve, dirname, join, parse } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const [brain, mode, record, documents, selected, seconds, ...extra] = process.argv.slice(3);
  const optionIndex = extra.indexOf('--kit-options');
  const visual = optionIndex === 0;
  const kit = visual ? JSON.parse(Buffer.from(extra[1], 'base64').toString('utf8')) : null;
  if (visual) {
    let permission = '';
    for await (const chunk of process.stdin) {
      permission += chunk.toString('ascii');
      if (permission.length > 1) throw Error('SETUP_CONTROL_HANDOFF');
    }
    if (permission !== '1') throw Error('SETUP_CONTROL_HANDOFF');
  }
  const folder = selected === '-' ? '' : selected;
  const key = value => resolve(value).toLowerCase();
  function checkFolder(folder) {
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
  if (mode === 'setup' || mode === 'remaining') checkFolder(folder);
  if (mode === 'operation' && kit?.operation === 'journey') checkFolder(kit.input.selectedFolder);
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
  if (mode === 'model-text') {
    const result = await product.runCliCommandWithCredentialBoundary('connect', () =>
      product.cmdConnectAnthropic(record, {'key-set-in-dashboard': true}), {manifestPath: record});
    if (result?.status === 'nothing_changed' || result?.rolled_back !== false ||
        typeof result?.answer_model !== 'string' || typeof result?.gate_model !== 'string' ||
        result?.worker_check?.answer?.model !== result?.answer_model ||
        result?.worker_check?.check?.model !== result?.gate_model ||
        !['written', 'verified'].includes(result?.guide_refresh?.outcome)) throw Error('MODEL_SETUP_PENDING');
  } else if (mode === 'operation') {
    if (!visual) throw Error();
    const session = product.createNumberedInstallerSession(kit.control);
    const output = process.stdout.write.bind(process.stdout);
    try {
      await session.ready();
      const request = { operation: kit.operation, input: kit.input, manifest: record, session };
      console.log = console.info = console.warn = console.error = () => {};
      process.stdout.write = () => true;
      const receipt = await product.runNumberedKitOperation(request);
      await session.returnToKit();
      output(JSON.stringify(receipt));
    } finally { await session.close?.(); }
  } else if (mode === 'setup') {
    const flags = {'cloudflare-callback': true, 'cloudflare-account': 'create'};
    if (folder) flags.path = folder;
    let session;
    if (visual) {
      if (kit.choices?.schema !== 2 || typeof kit.choices.ocr !== 'boolean' ||
          typeof kit.choices.displayName !== 'string' || !kit.choices.displayName.trim() ||
          !/^[a-z0-9][a-z0-9-]{1,40}$/.test(kit.choices.slug) || kit.deferGoogle !== true ||
          (folder ? kit.choices.folderSelection?.mode !== 'selected' : kit.choices.folderSelection?.mode !== 'skip') ||
          !/^[a-f0-9]{64}$/.test(kit.choicesDigest || '')) throw Error();
      flags.name = kit.choices.displayName;
      flags.slug = kit.choices.slug;
      flags['no-connect'] = true;
      session = product.createNumberedInstallerSession(kit.control);
      try {
        await session.ready();
        console.log = console.info = console.warn = console.error = () => {};
        await product.runNumberedKitSetup({manifest:record, session, kit, flags});
        await session.returnToKit();
      } finally { session.close(); }
      return;
    }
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
            if (cfg.d1_database_id || cfg.kv_namespace_id || cfg.r2_bucket || cfg.vectorize_index || manifest.brain.domain) {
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
          checkFolder(folder);
          await product.cmdIngest(target, {flags: {path: folder, source: 'documents', limit: '200'}});
          save(marker, batchText);
        }},
      }), {manifestPath: record});
    } finally { console.log = output; product.closePromptsForTesting(); await session?.close?.(); }
  } else if (mode === 'health') {
    if (!JSON.parse(readFileSync(record, 'utf8').replace(/^\uFEFF/, '')).brain?.domain) throw Error();
    try {
      // Direct health export has no post-command assistant repair hook. It checks
      // public /health plus authenticated /documents backlog and query visibility.
      await product.cmdHealth(record, {durableAdminKeyOnly: true, expectDrainMode: 'active', requireProjectionReady: true});
    } finally { clearTimeout(healthTimer); product.closePromptsForTesting(); }
  } else if (mode === 'remaining') {
    if (extra[0] === '--worker-lease') {
      if (!/^[a-f0-9]{32}$/.test(extra[1] || '') ||
          Object.keys(process.env).some(name => /^BRAIN_SETUP_/i.test(name))) throw Error();
      const lease = JSON.parse(readFileSync(join(dirname(record), 'FIRST-FILES-LEASE.json'), 'utf8'));
      if (lease.schema !== 2 || lease.operation !== extra[1]) throw Error();
      writeFileSync(join(dirname(record), 'FIRST-FILES-WORKER-CLAIM.json'), JSON.stringify({
        schema: 2, operation: lease.operation, pid: process.pid, startedAt: Date.now(),
      }), {flag: 'wx'});
    }
    if (!folder) throw Error();
    const savedBatch = readFileSync(marker, 'utf8');
    if (savedBatch !== batchText && !(extra[0] === '--worker-lease' &&
        savedBatch === 'This stage returned exit zero; live acceptance is separate.')) throw Error();
    await product.runCliCommandWithCredentialBoundary('ingest', () =>
      product.cmdIngest(record, {flags: {path: folder, source: 'documents'}}), {manifestPath: record});
    save(join(dirname(record), 'FIRST-FILES-BACKGROUND-DONE.txt'), 'Remaining first files returned exit zero; live acceptance is separate.');
  } else throw Error();
})().catch(async error => {
  const special = error?.code === 'FIRST_FILES_FOLDER_TOO_BROAD';
  const foreground = process.argv[4] === 'operation' || process.argv[9] === '--kit-options';
  const reason = special ? ['Please pick the one folder with your business files'] : foreground ? ['SETUP_PRODUCT_OPERATION_STOPPED'] : String(error?.message || '')
    .split(/\r\n|\r|\n/).slice(0, 8).map(line => line
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, ''))
    .filter(line => line && !/token|secret|password|authorization|bearer/i.test(line));
  for (const line of reason) console.error(line);
  // A caller-owned unique file carries only sanitized reasons, preserving the real console/TTY.
  if (!foreground && process.argv[9] && process.argv[9] !== '--worker-lease') {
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
        $full = if ($env:BRAIN_SETUP_SESSION) { Assert-LocalPath $Folder -AllowCloudDirectories } else { Assert-LocalPath $Folder }
        $item=Get-Item -LiteralPath $full -Force
        if (-not $item.PSIsContainer) { throw 'FIRST_FILES_FOLDER_TOO_BROAD' }
        $chosen = $full.TrimEnd('\','/')
        $root = [IO.Path]::GetPathRoot($full).TrimEnd('\','/')
        if ($chosen -ieq $root -or $full -match '["\x00-\x1f]') { throw 'FIRST_FILES_FOLDER_TOO_BROAD' }
        foreach ($blocked in @(Get-FirstFilesBlockedFolders)) {
            if (-not $blocked) { continue }
            $other = [IO.Path]::GetFullPath($blocked).TrimEnd('\','/')
            if ($chosen -ieq $other -or $other.StartsWith($chosen+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'FIRST_FILES_FOLDER_TOO_BROAD' }
        }
        $entries=[IO.Directory]::EnumerateFileSystemEntries($full).GetEnumerator()
        try { $null=$entries.MoveNext() } finally { $entries.Dispose() }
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
    $result=@('-e', "eval(Buffer.from(process.argv[1], 'base64').toString('utf8'))", $encoded,
        'financial-brain-wrapper', $script:Brain, $Mode, $script:Manifest, $docs, $Folder,
        $Seconds.ToString([Globalization.CultureInfo]::InvariantCulture))
    if ($env:BRAIN_SETUP_SESSION -and $Mode -ceq 'setup') {
        $settings=@{
            choices=$script:SetupSavedChoices; deferGoogle=$true; control=(Get-SetupClientOptions)
            choicesDigest=(Get-SetupField $script:SetupSavedState 'choicesDigest')
            arguments=@($script:SetupSavedState.arguments)
            folderIdentity=(Get-SetupField $script:SetupSavedState 'folderIdentity')
            scopeDigest=(Get-SetupScopeDigest 'choices'); costRevision=(Get-SetupScopeDigest 'cost')
        }
        $result += @('--kit-options',[Convert]::ToBase64String([Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-SetupCanonical $settings))))
    }
    return ,$result
}
function Invoke-FirstFilesCommand([string[]]$Arguments) {
    $script:StopReasonLines = @()
    if ($env:BRAIN_SETUP_SESSION -and $Arguments -ccontains '--kit-options') {
        $null=Invoke-SetupControlChild $script:Node $Arguments
        return
    }
    $reasonPath = Join-Path $script:Run ('SETUP-REASON-'+[Guid]::NewGuid().ToString('N')+'.json')
    $null = Assert-LocalPath $reasonPath
    try {
        $global:LASTEXITCODE=$null
        & $script:Node @Arguments $reasonPath
        $script:NativeExit = $global:LASTEXITCODE
        if ($null -eq $script:NativeExit) { throw 'PRODUCT_STEP_FAILED' }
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
    if ($env:BRAIN_SETUP_SESSION) {
        $checkedFolder=Get-SetupSavedFolder $script:SetupSavedState -AllowUnbound
        if ($folder -cne $checkedFolder) { throw 'SETUP_FOLDER_CHANGED' }
    } else { $null = Install-WizardGoogleClient $script:Run }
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
function New-SetupReadOnlyStartInfo([string[]]$Arguments) {
    $startup=[Diagnostics.ProcessStartInfo]::new()
    $startup.FileName=$script:Node
    $startup.Arguments=@($Arguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
    $startup.UseShellExecute=$false
    $startup.CreateNoWindow=$true
    $startup.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
    # Preserve the inherited environment and current directory of the prior native call.
    $startup.RedirectStandardOutput=$true
    $startup.RedirectStandardError=$true
    $startup.StandardOutputEncoding=[Console]::OutputEncoding
    return $startup
}
function Invoke-HealthCommand([double]$Seconds) {
    $arguments = Get-FirstFilesProcessArguments 'health' '' $Seconds
    $script:HealthExit=$null
    # Same hard child budget and discarded streams; launch without a real console.
    $child=$null
    try {
        $child=Invoke-SetupBackgroundProcess (New-SetupReadOnlyStartInfo $arguments)
        $output=$child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $errors=$child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $child.WaitForExit()
        $null=$output.GetAwaiter().GetResult()
        $null=$errors.GetAwaiter().GetResult()
        $script:HealthExit=$child.ExitCode
    } catch { $script:HealthExit=$null }
    finally { if ($null -ne $child) { $child.Dispose() } }
    $global:LASTEXITCODE=$script:HealthExit
    return $script:HealthExit -eq 0
}
function Wait-FirstFilesReady {
    $script:Reached.Add('first-files-health-wait')
    $deadline = (Get-ReadinessSeconds) + 900
    $nextLine = [double]::PositiveInfinity
    while ($true) {
        $remaining = $deadline - (Get-ReadinessSeconds)
        if ($remaining -le 0) { break }
        if ($env:BRAIN_SETUP_SESSION) { Write-SetupHeartbeat }
        if ($remaining -le $nextLine) {
            $minutes = [int][Math]::Ceiling($remaining / 60)
            if (-not $env:BRAIN_SETUP_SESSION) {
                Write-Host ('Your new Brain is finishing its first files. About '+$minutes+' minutes at most; checking every few seconds.')
            }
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
    if (-not $env:BRAIN_SETUP_SESSION) { Write-Host $script:FailureNext }
    throw 'FIRST_FILES_NOT_READY'
}
function ConvertTo-FirstFilesNativeArgument([string]$Value) {
    if ($Value -match '["\x00-\x1f]') { throw 'FIRST_FILES_ARGUMENT_INVALID' }
    return '"'+[regex]::Replace($Value,'(\\+)$','$1$1')+'"'
}

function New-SetupBackgroundStartInfo([string[]]$Arguments) {
    $startup=[Diagnostics.ProcessStartInfo]::new()
    $startup.FileName=$script:Node
    $startup.Arguments=@($Arguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
    $startup.WorkingDirectory=$script:Run
    $startup.UseShellExecute=$false
    $startup.CreateNoWindow=$true
    $startup.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
    # Build a new noninteractive child environment. No setup-control or navigation capability.
    $startup.EnvironmentVariables.Clear()
    foreach ($name in @('PATH','SystemRoot','WINDIR','ComSpec','TEMP','TMP','USERPROFILE','HOME',
        'HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','BRAIN_LAUNCHCTL')) {
        $value=[Environment]::GetEnvironmentVariable($name)
        if ($null -ne $value) { $startup.EnvironmentVariables[$name]=$value }
    }
    $startup.EnvironmentVariables['BRAIN_NO_WRANGLER_LOGIN']='1'
    return $startup
}
function Invoke-SetupBackgroundProcess($Startup) {
    return [Diagnostics.Process]::Start($Startup)
}
function Start-VisualRemainingWorker([string[]]$Arguments,$State) {
    if ($State.schema -ne 2 -or -not (Test-SetupDigest $State.identity.manifestIdentity)) { throw 'FIRST_FILES_WORKER_IDENTITY' }
    $leasePath=Join-Path $script:Run 'FIRST-FILES-LEASE.json'
    $lease=@{schema=2;operation=[Guid]::NewGuid().ToString('N');folderIdentity=$State.folderIdentity
        manifestIdentity=$State.identity.manifestIdentity}
    # Reserve atomically before launching. A lost process/host keeps the reservation for reconciliation.
    try { Save-SetupRecord $leasePath $lease }
    catch {
        if (-not (Test-Path -LiteralPath $leasePath -PathType Leaf)) { throw }
        $null=Assert-LocalPath $leasePath
        if ((Get-Item -LiteralPath $leasePath).Length -gt 4096) { throw 'FIRST_FILES_WORKER_IDENTITY' }
        $existing=ConvertFrom-SetupJson ([IO.File]::ReadAllText($leasePath))
        if (-not (Test-SetupShape $existing @('schema','operation','folderIdentity','manifestIdentity')) -or
            $existing.schema -ne 2 -or -not (Test-SetupId $existing.operation) -or
            $existing.folderIdentity -cne $lease.folderIdentity -or $existing.manifestIdentity -cne $lease.manifestIdentity) {
            throw 'FIRST_FILES_WORKER_IDENTITY'
        }
        return
    }
    $process=Invoke-SetupBackgroundProcess (New-SetupBackgroundStartInfo ($Arguments+@('--worker-lease',$lease.operation)))
    if ($null -eq $process) { throw 'FIRST_FILES_WORKER_PENDING' }
    $process.Dispose()
}
function Start-RemainingFirstFiles {
    if (-not $script:Run) { return }
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'FIRST-FILES-BATCH-DONE.txt') -PathType Leaf) -or
        (Test-Path -LiteralPath (Join-Path $script:Run 'FIRST-FILES-BACKGROUND-DONE.txt'))) { return }
    $script:Reached.Add('remaining-first-files-plan')
    $path = Join-Path $script:Run 'CREATE-STARTED.json'; $null=Assert-LocalPath $path
    $state=Read-SetupSavedState $path
    if ($env:BRAIN_SETUP_SESSION) {
        $folder=Get-SetupSavedFolder $state
        if (-not $folder) { throw 'SAVED_COMMAND_INVALID' }
        $nativeArguments=Get-FirstFilesProcessArguments 'remaining' $folder
        Start-VisualRemainingWorker $nativeArguments $state
        return
    }
    $arguments=Get-LegacySetupArguments $state
    if ($arguments.Count -ne 7) { throw 'SAVED_COMMAND_INVALID' }
    $folder=Assert-FirstFilesFolder $arguments[6]
    $nativeArguments = Get-FirstFilesProcessArguments 'remaining' $folder
    $quoted = @($nativeArguments | ForEach-Object { ConvertTo-FirstFilesNativeArgument $_ }) -join ' '
    # Product lifecycle/source leases serialize retries; unchanged files resume.
    # No stdout/stderr files: private paths and contents never enter a help note.
    $null = Start-Process -FilePath $script:Node -ArgumentList $quoted -WorkingDirectory $script:Run -WindowStyle Hidden -PassThru
    Write-Host 'The rest of your chosen folder is continuing in the background. New files may take a while to become searchable.'
}

function Get-SetupRecordedArguments($State,[switch]$AllowUnbound) {
    $schema=Get-SetupField $State 'schema'
    if (-not (Test-SetupInteger $schema 1 2)) { throw 'SAVED_COMMAND_INVALID' }
    $arguments=Get-SetupField $State 'arguments'
    if ($arguments -isnot [Collections.IList] -or $arguments.Count -notin @(5,7)) { throw 'SAVED_COMMAND_INVALID' }
    foreach ($item in $arguments) { if ($item -isnot [string]) { throw 'SAVED_COMMAND_INVALID' } }
    if ($arguments[0] -cne 'setup' -or $arguments[1] -cne $script:Manifest -or
        $arguments[2] -cne '--cloudflare-callback' -or $arguments[3] -cne '--cloudflare-account' -or
        $arguments[4] -cne 'create' -or
        ($arguments.Count -eq 7 -and ($arguments[5] -cne '--path' -or -not $arguments[6]))) { throw 'SAVED_COMMAND_INVALID' }
    if ($schema -eq 1 -and -not (Test-SetupShape $State @('schema','arguments'))) { throw 'SAVED_COMMAND_INVALID' }
    if ($schema -eq 2) {
        if (-not (Test-SetupShape $State @('schema','build','arguments','choices','choicesDigest','folderIdentity','identity')) -or
            -not (Test-SetupChoices $State.choices) -or -not (Test-SetupDigest $State.choicesDigest) -or
            $State.build -cnotmatch '\A[\x20-\x7e]{1,80}\z' -or
            ($State.choices.folderSelection.mode -ceq 'selected') -ne ($arguments.Count -eq 7) -or
            ($arguments.Count -eq 7 -and -not (Test-SetupDigest $State.folderIdentity)) -or
            ($arguments.Count -eq 5 -and $null -ne $State.folderIdentity) -or
            -not (Test-SetupShape $State.identity @('accountId','manifestIdentity')) -or
            (-not (Test-SetupId $State.identity.accountId) -and
                -not ($AllowUnbound -and $null -eq $State.identity.accountId -and $null -eq $State.identity.manifestIdentity)) -or
            ($null -ne $State.identity.manifestIdentity -and -not (Test-SetupDigest $State.identity.manifestIdentity))) { throw 'SAVED_COMMAND_INVALID' }
        $digest=Get-SetupBinding @{schema=2;build=$State.build;revision=$State.choices.revision
            choices=$State.choices;folderIdentity=$State.folderIdentity}
        if ($digest -cne $State.choicesDigest) { throw 'SAVED_COMMAND_INVALID' }
    }
    return ,@($arguments)
}
function Read-SetupSavedState([string]$Path) {
    $null=Assert-LocalPath $Path
    $item=Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -or $item.Length -gt 16384) { throw 'SAVED_COMMAND_INVALID' }
    $text=[IO.File]::ReadAllText($Path,[Text.UTF8Encoding]::new($false,$true))
    if ($env:BRAIN_SETUP_SESSION) { $state=ConvertFrom-SetupJson $text; $null=Get-SetupRecordedArguments $state }
    else {
        $state=ConvertFrom-Json $text
        $null=Get-LegacySetupArguments $state
    }
    return $state
}
function Get-LegacySetupArguments($State) {
    $arguments=@($State.arguments)
    if ($State.schema -ne 1 -or $arguments.Count -notin @(5,7) -or
        $arguments[0] -cne 'setup' -or $arguments[1] -cne $script:Manifest -or
        $arguments[2] -cne '--cloudflare-callback' -or $arguments[3] -cne '--cloudflare-account' -or
        $arguments[4] -cne 'create' -or
        ($arguments.Count -eq 7 -and ($arguments[5] -cne '--path' -or -not $arguments[6]))) { throw 'SAVED_COMMAND_INVALID' }
    return ,$arguments
}
function Get-SetupFolderIdentity([string]$Folder) {
    $path=Assert-FirstFilesFolder $Folder
    Import-SetupWireType
    return Get-SetupBinding @{path=$path;fileId=[KitSetupFolder]::Identity($path)}
}
function Get-SetupSavedFolder($State,[switch]$AllowUnbound) {
    if ($null -eq $State) { throw 'SAVED_COMMAND_INVALID' }
    $arguments=Get-SetupRecordedArguments $State -AllowUnbound:$AllowUnbound
    if ($arguments.Count -eq 5) { return '' }
    $folder=Assert-FirstFilesFolder $arguments[6]
    if ($State.schema -eq 2 -and (Get-SetupFolderIdentity $folder) -cne $State.folderIdentity) { throw 'SETUP_FOLDER_CHANGED' }
    return $folder
}
function Save-SetupRecord([string]$Path,$State,[switch]$Replace) {
    $null=Assert-LocalPath $Path
    $temporary=$Path+'.'+[Guid]::NewGuid().ToString('N')
    $bytes=[Text.UTF8Encoding]::new($false,$true).GetBytes((ConvertTo-SetupCanonical $State))
    $security=[Security.AccessControl.FileSecurity]::new()
    $security.SetAccessRuleProtection($true,$false)
    $user=[Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $rule=[Security.AccessControl.FileSystemAccessRule]::new($user.User,'FullControl','Allow')
        $security.AddAccessRule($rule)
    } finally { $user.Dispose() }
    try {
        $file=[IO.FileStream]::new($temporary,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,
            [IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,$security)
        try { $file.Write($bytes,0,$bytes.Length); $file.Flush($true) } finally { $file.Dispose() }
        if ($Replace) { [IO.File]::Replace($temporary,$Path,[NullString]::Value) }
        else { [IO.File]::Move($temporary,$Path) }
    } finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
}
function Get-SetupReviewedChoices($Evidence) {
    $inputChoices=ConvertFrom-SetupJson $env:BRAIN_SETUP_CHOICES
    if (-not (Test-SetupChoices $inputChoices)) { throw 'SETUP_CHOICES_INVALID' }
    $script:Reached.Add('folder-picker')
    $selection=$inputChoices.folderSelection
    $folder=''; $folderIdentity=$null
    if ($selection.mode -ceq 'selected') {
        $selected=ConvertFrom-SetupJson $env:BRAIN_SETUP_FOLDER_SELECTION
        if (-not (Test-SetupShape $selected @('selectionId','path')) -or
            $selected.selectionId -cne $selection.selectionId -or -not $selected.path) {
            $script:Reached.Add('picker-cancel')
            throw 'SETUP_FOLDER_NOT_APPROVED'
        }
        $folder=Assert-FirstFilesFolder $selected.path
        $folderIdentity=Get-SetupFolderIdentity $folder
    }
    $scope=Get-SetupScopeDigest 'choices'
    $cost=Get-SetupScopeDigest 'cost'
    $options=Get-SetupClientOptions
    $binding=Get-SetupBinding @{schema=2;build=$options.build;revision=$inputChoices.revision;choices=$inputChoices;folderIdentity=$folderIdentity}
    $context=@{choices=$inputChoices;scopeDigest=$scope;costRevision=$cost}
    $script:Reached.Add('setup-approval')
    if ($env:BRAIN_SETUP_APPROVED_REVIEW) {
        Assert-SetupControlLive
        $approved=$env:BRAIN_SETUP_APPROVED_REVIEW -ceq $binding
    } else {
        $approved=Confirm-SetupAction 'choices.review' $context $inputChoices.revision $binding
    }
    if (-not $approved) { throw 'SETUP_CHOICES_NOT_APPROVED' }
    return @{
        schema=2;build=$options.build;arguments=(New-SetupArguments $script:Manifest $folder)
        choices=$inputChoices;choicesDigest=$binding;folderIdentity=$folderIdentity
        identity=@{accountId=(Get-SetupField $Evidence 'accountId');manifestIdentity=$null}
    }
}
function Invoke-InstallerKitOperation([string]$Operation,$InputData) {
    if ($Operation -cnotin @('inspect-resume','resume','creation-status','stage-status','passkey-start',
        'model','model-status','google','connection','journey','finish-checks','reopen','smoke')) { throw 'SETUP_PRODUCT_OPERATION_INVALID' }
    $settings=@{control=(Get-SetupClientOptions);operation=$Operation;input=$InputData}
    $settings.input.revision=$script:SetupSavedChoices.revision
    $settings.input.costRevision=Get-SetupScopeDigest 'cost'
    if ($Operation -cin @('google','journey') -and $env:BRAIN_SETUP_OPTIONAL_LINKS -ceq '1') {
        $settings.input.showPendingLinks=$true
    }
    $payload=[Convert]::ToBase64String([Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-SetupCanonical $settings)))
    $arguments=Get-FirstFilesProcessArguments 'operation' ''
    $result=Invoke-SetupControlChild $script:Node ($arguments + @('--kit-options',$payload))
    if ($script:NativeExit -ne 0) { throw 'SETUP_PRODUCT_OPERATION_STOPPED' }
    $json=$result -join ''
    if ($json.Length -gt 16384) { throw 'SETUP_PRODUCT_RECEIPT_INVALID' }
    return ConvertFrom-SetupJson $json
}
function Invoke-VisualSetupFromPlan($Plan,[bool]$Retrying,[bool]$RecordExists,$Saved,
    [scriptblock]$Inspect,[scriptblock]$Save,[scriptblock]$Create,[scriptblock]$Resume) {
    $script:Reached.Add('plan-decision')
    $evidence=& $Inspect
    if ($Retrying) { $script:Reached.Add('retry-proof'); $script:Reached.Add('retry-record') }
    $decision=Get-SetupResumeDecision $Plan $Retrying $RecordExists $Saved $evidence
    if ($decision -cin @('unknown','partial')) { throw 'SETUP_RESUME_HELP' }
    if ($decision -ceq 'fresh') {
        $state=Get-SetupReviewedChoices $evidence
        $script:SetupSavedChoices=$state.choices
        $script:SetupSavedState=$state
        & $Save $state
        $script:Reached.Add('setup-command')
        & $Create $state.arguments
    } else {
        $script:SetupSavedState=$Saved
        $script:SetupSavedChoices=$Saved.choices
        if ($decision -ceq 'continue') { & $Resume $Saved }
    }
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
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_UNMAPPED_PROMPT' }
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
        $null=Get-LegacySetupArguments @{schema=1;arguments=$SavedArguments}
        throw 'RETRY_PROOF_MISSING'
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
function Get-VisualGoogleClient([string]$Folder) {
    $client=Assert-LocalPath (Join-Path $Folder 'kit\google-desktop-client.json')
    if (-not (Test-Path -LiteralPath $client -PathType Leaf) -or
        (Get-FileHash -LiteralPath $client).Hash.ToLowerInvariant() -cne $script:Pins['google-desktop-client.json']) {
        throw 'GOOGLE_FILE_CONFLICT'
    }
    return $client
}
function Invoke-GoogleStep([string]$Folder, [scriptblock]$RunCommand, [ref]$Pending) {
    $script:Reached.Add('google-file-check')
    if ($env:BRAIN_SETUP_SESSION) {
        # The numbered operation owns the explicit Google approval and its external-browser callback.
        $client=Get-VisualGoogleClient $Folder
        $script:Reached.Add('google-approval')
        & $RunCommand @('connect','google','--manifest',$script:Manifest,'--client-json',$client,'--scopes','drive,gmail,calendar')
        return
    }
    $client=Install-GoogleClient $Folder
    $script:Reached.Add('google-file-present')
    if (-not (Show-YesNo 'Connect Google Drive, Gmail and Calendar now? Choose No to connect Google later.')) {
        if ($Pending) { $Pending.Value=$true }
        return
    }
    Confirm-Private 'Google will open. Client: choose your approved account and approve the stated access yourself (about 5 to 15 minutes; administrator preparation may take longer).'
    & $RunCommand @('connect','google','--manifest',$script:Manifest,'--client-json',$client,'--scopes','drive,gmail,calendar')
}
function Invoke-VisualGoogleConnectionStep {
    $pending=$false
    $googlePending=[ref]$pending
    Invoke-GoogleStep $script:Run {
        param([string[]]$Arguments)
        $receipt=Invoke-InstallerKitOperation 'google' @{identity=$script:SetupSavedState.identity;scopes='drive,gmail,calendar';
            clientPath=$Arguments[5];clientDigest=$script:Pins['google-desktop-client.json']}
        if ((Get-SetupField $receipt 'status') -ceq 'pending' -and
            (Get-SetupField $receipt 'reason') -ceq 'google-connection-pending' -and
            (Get-SetupField $receipt 'manifestIdentity') -ceq $script:SetupSavedState.identity.manifestIdentity) {
            $googlePending.Value=$true
            return
        }
        if ((Get-SetupField $receipt 'status') -cne 'verified' -or
            (Get-SetupField $receipt 'scopes') -cne 'drive,gmail,calendar') { throw 'GOOGLE_CONNECT_FAILED' }
    } $googlePending
    if (-not $pending) {
        Save-Stage 'GOOGLE-CONNECTED.txt'
    }
}
function Invoke-ClaudeStep([scriptblock]$RunCommand, [ref]$Pending) {
    $script:Reached.Add('claude-preview')
    if ($env:BRAIN_SETUP_SESSION) {
        if ((Invoke-VisualConnectionStep) -ceq 'pending' -and $Pending) { $Pending.Value=$true }
        return
    }
    & $RunCommand @('mcp-config', $script:Manifest)
    $script:Reached.Add('claude-approval')
    if (-not (Show-YesNo 'Review the connection preview. Choose Yes only if it matches your Brain and you approve these changes. Choose No to connect Claude later.')) {
        if ($Pending) { $Pending.Value=$true }
        return
    }
    $script:Reached.Add('claude-apply')
    & $RunCommand @('mcp-config', $script:Manifest, '--apply')

}
function Invoke-SetupCapturedNode([string[]]$Arguments) {
    $global:LASTEXITCODE=$null
    $child=$null
    try {
        $child=Invoke-SetupBackgroundProcess (New-SetupReadOnlyStartInfo $Arguments)
        $output=$child.StandardOutput.ReadToEndAsync()
        $errors=$child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $child.WaitForExit()
        $text=$output.GetAwaiter().GetResult()
        $null=$errors.GetAwaiter().GetResult()
        $global:LASTEXITCODE=$child.ExitCode
        return $text
    } finally { if ($null -ne $child) { $child.Dispose() } }
}
function Get-ProductPlan([string]$Intent) {
    # Only read-only plan JSON is captured, in memory; never save it in a help note.
    $global:LASTEXITCODE=$null
    $lines = Invoke-SetupCapturedNode @($script:Brain,'technician',$script:Manifest,'--intent',$Intent,'--json')
    $script:NativeExit = $global:LASTEXITCODE
    if ($global:LASTEXITCODE -ne 0) { throw 'PLAN_FAILED' }
    return (($lines -join "`n") | ConvertFrom-Json)
}
function Invoke-BrainCommand([string[]]$Arguments) {
    # No redirection, shell evaluation, credential reading, or automatic prompt answers.
    $global:LASTEXITCODE=$null
    & $script:Node $script:Brain @Arguments
    $script:NativeExit = $global:LASTEXITCODE
    if ($global:LASTEXITCODE -ne 0) { throw 'PRODUCT_STEP_FAILED' }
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
    $script:SmokeRecorded = $false
    if ($env:BRAIN_SETUP_SESSION) {
        $receipt=Invoke-InstallerKitOperation 'smoke' @{
            identity=$script:SetupSavedState.identity;choicesDigest=$script:SetupSavedState.choicesDigest
            scopeDigest=(Get-SetupScopeDigest 'smoke')
        }
        $status=Get-SetupField $receipt 'status'
        if ($status -cnotin @('recorded','pending')) { throw 'SETUP_PRODUCT_RECEIPT_INVALID' }
        $script:SmokeRecorded=$status -ceq 'recorded'
        return
    }
    $script:SmokeCode = ''; $script:SmokeCodeSource = ''; $script:SmokeHttp = ''
    $script:SmokeRetryAddress = $false
    $script:ProductFailureNotes = @()
    $script:NativeExit = $null
    # PS 5.1 wraps redirected native stderr in ErrorRecord objects. Continue is
    # confined to the child boundary; exit status still decides success.
    & {
        $ErrorActionPreference = 'Continue'
        # Windows PowerShell 5.1 can shadow the native exit code in a local scope.
        $global:LASTEXITCODE=$null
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
    if ($env:BRAIN_SETUP_SESSION) { throw 'SETUP_UNMAPPED_PROMPT' }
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
function Get-SetupCreationStatus($Saved) {
    # A missing/unavailable proof is a reason to offer Finish, never completion.
    try {
        $status=Invoke-InstallerKitOperation 'creation-status' @{
            accountId=$Saved.identity.accountId; choicesDigest=$Saved.choicesDigest
        }
        if ((Get-SetupField $status 'status') -cne 'verified' -or
            (Get-SetupField $status 'accountId') -cne $Saved.identity.accountId -or
            -not (Test-SetupDigest (Get-SetupField $status 'manifestIdentity')) -or
            ($Saved.identity.manifestIdentity -and (Get-SetupField $status 'manifestIdentity') -cne $Saved.identity.manifestIdentity)) { return $null }
        return $status
    } catch { return $null }
}
function Invoke-VisualCreationStage([string]$StatePath) {
    $retry=Test-Path -LiteralPath $StatePath
    $record=Test-Path -LiteralPath $script:Manifest -PathType Leaf
    $intent=if ($retry) { 'resume_interrupted' } else { 'first_brain' }
    $plan=$null;$status=$null
    if (-not $retry) { $plan=Get-ProductPlan $intent }
    $saved=$null
    if ($retry) { $saved=Read-SetupSavedState $StatePath }
    if (-not $retry) {
        if ((Get-SetupDecision $plan $false $record) -cne 'fresh') { throw 'SETUP_PLAN_STOP' }
        $script:SetupSavedState=Get-SetupReviewedChoices @{}
        $script:SetupSavedChoices=$script:SetupSavedState.choices
        Invoke-SetupCommand $script:SetupSavedState.arguments
        $script:SetupSavedState=Read-SetupSavedState $StatePath
        $script:SetupSavedChoices=$script:SetupSavedState.choices
    } else {
        # Validate the original approval and folder before either proof or child.
        $null=Get-SetupSavedFolder $saved
        $script:SetupSavedState=$saved
        $script:SetupSavedChoices=$saved.choices
        $status=Get-SetupCreationStatus $saved
        if ($null -eq $status) {
            $reviewed=Get-SetupReviewedChoices @{accountId=$saved.identity.accountId}
            if ($reviewed.choices.displayName -cne $saved.choices.displayName -or
                $reviewed.choices.slug -cne $saved.choices.slug -or $reviewed.choices.ocr -ne $saved.choices.ocr -or
                $reviewed.choices.answerModel -cne $saved.choices.answerModel -or
                $reviewed.choices.folderSelection.mode -cne $saved.choices.folderSelection.mode -or
                $reviewed.folderIdentity -cne $saved.folderIdentity) { throw 'SETUP_CHOICES_CHANGED' }
            $script:SetupSavedState=$reviewed
            $script:SetupSavedChoices=$reviewed.choices
            # The product presents creation.resume before credential/preflight work.
            Invoke-SetupCommand $saved.arguments
            $saved=Read-SetupSavedState $StatePath
        }
        $script:SetupSavedState=$saved
        $script:SetupSavedChoices=$saved.choices
    }
    if ($null -eq $status) { $status=Get-SetupCreationStatus $script:SetupSavedState }
    if ($null -eq $status) { throw 'SETUP_CREATION_UNVERIFIED' }
    if ($null -eq $script:SetupSavedState.identity.manifestIdentity) {
        $revised=Get-SetupField $status 'choices'
        if ($null -ne $revised) {
            if (-not (Test-SetupChoices $revised) -or $revised.revision -le $script:SetupSavedChoices.revision -or
                $revised.ocr -ne $script:SetupSavedChoices.ocr -or $revised.displayName -cne $script:SetupSavedChoices.displayName -or
                $revised.answerModel -cne $script:SetupSavedChoices.answerModel -or
                (Get-SetupBinding $revised.folderSelection) -cne (Get-SetupBinding $script:SetupSavedChoices.folderSelection)) { throw 'SETUP_CHOICES_CHANGED' }
            $updatedDigest=Get-SetupBinding @{schema=2;build=$script:SetupSavedState.build;revision=$revised.revision
                choices=$revised;folderIdentity=$script:SetupSavedState.folderIdentity}
            if ($updatedDigest -cne (Get-SetupField $status 'choicesDigest')) { throw 'SETUP_CHOICES_CHANGED' }
            $script:SetupSavedState.choices=$revised
            $script:SetupSavedState.choicesDigest=$updatedDigest
            $script:SetupSavedChoices=$revised
        }
        $script:SetupSavedState.identity.manifestIdentity=$status.manifestIdentity
        Save-SetupRecord $StatePath $script:SetupSavedState -Replace
    }
    Save-Stage 'CREATE-DONE.txt'
    Finish-Creation
}
function Complete-SetupModel([string]$Preference,[scriptblock]$Configure) {
    $script:Reached.Add('model-approval')
    if ($Preference -ceq 'paid-requested') {
        $result=& $Configure
        if ((Get-SetupField $result 'status') -cne 'configured' -or
            (Get-SetupField $result 'verified') -isnot [bool] -or -not $result.verified -or
            (Get-SetupField $result 'connectionRefreshRequired') -isnot [bool]) { throw 'MODEL_SETUP_PENDING' }
        $script:SetupModelNeedsConnectionRefresh=$result.connectionRefreshRequired
    } elseif ($Preference -cne 'built-in') { throw 'MODEL_SETUP_PENDING' }
    Save-Stage 'ANSWER-CHOICE-DONE.txt'
}
function Complete-SetupPasskey($Attempt,[scriptblock]$ReadStatus,[switch]$RecordedSuccess) {
    $script:Reached.Add('passkey-proof')
    $receipt=& $ReadStatus $Attempt
    if (-not (Test-SetupShape $receipt @('attempt','rpId','enrollment','testSignIn','expiresAt')) -or
        $receipt.attempt -cne $Attempt.attempt -or $receipt.rpId -cne $Attempt.hostname -or
        $receipt.enrollment -cne 'verified' -or $receipt.testSignIn -cne 'verified' -or
        -not (Test-SetupInteger $receipt.expiresAt 1 9007199254740991) -or
        (-not $RecordedSuccess -and $receipt.expiresAt -le (Get-SetupClock).ToUnixTimeMilliseconds())) { throw 'PASSKEY_NOT_VERIFIED' }
    Save-Stage 'PASSKEY-DONE.txt'
}
function Get-SetupClock { return [DateTimeOffset]::UtcNow }
function Finish-VisualCreation {
    $plan=Get-ProductPlan 'existing_this_computer'
    $hostname=Get-SetupField (Get-SetupField $plan 'manifest') 'final_hostname'
    if ($hostname -isnot [string] -or $hostname -cnotmatch '\A[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]\z' -or
        $hostname -notmatch '\.' -or $plan.manifest.final_hostname_invalid -or
        $plan.manifest.record_state -cne 'provisioned') { throw 'FINAL_HOST_UNPROVEN' }
    $identity=$script:SetupSavedState.identity
    $revision=$script:SetupSavedState.choices.revision
    $state=Invoke-InstallerKitOperation 'stage-status' @{stage='passkey';identity=$identity;hostname=$hostname}
    if ((Get-SetupField $state 'status') -ceq 'verified') {
        $knownAttempt=Get-SetupField $state 'attempt'
        if ((Get-SetupField $knownAttempt 'attempt') -cnotmatch '\A[A-Za-z0-9_-]{24}\z' -or $knownAttempt.hostname -cne $hostname -or
            $knownAttempt.accountId -cne $identity.accountId) { throw 'PASSKEY_NOT_VERIFIED' }
        Complete-SetupPasskey $knownAttempt { Get-SetupField $state 'receipt' } -RecordedSuccess
    } elseif ((Get-PasskeyState $script:Run) -cne 'later') {
        $script:Reached.Add('host-approval')
        $context=@{accountId=$identity.accountId;hostname=$hostname;planDigest=(Get-SetupBinding $identity)}
        if (-not (Confirm-SetupAction 'host.approve' $context $revision (Get-SetupBinding $context))) { throw 'FINAL_HOST_NOT_APPROVED' }
        $choiceContext=@{hostname=$hostname}
        $choiceBinding=Get-SetupBinding @{context=$choiceContext;identity=$identity}
        $choice=Request-SetupAnswer 'passkey.choice' $choiceContext $revision $choiceBinding
        if ($choice.action -ceq 'later') {
            Save-PasskeyLater
        } elseif ($choice.action -ceq 'open') {
            $script:Reached.Add('passkey-approval')
            $finished=Invoke-InstallerKitOperation 'passkey-start' @{identity=$identity;hostname=$hostname}
            $attempt=Get-SetupField $finished 'attempt'
            if ((Get-SetupField $finished 'status') -cne 'verified' -or
                (Get-SetupField $attempt 'hostname') -cne $hostname -or $attempt.accountId -cne $identity.accountId -or
                $attempt.attempt -cnotmatch '\A[A-Za-z0-9_-]{24}\z') {
                throw 'PASSKEY_NOT_VERIFIED'
            }
            Complete-SetupPasskey $attempt { Get-SetupField $finished 'receipt' }
        } else { throw 'PASSKEY_NOT_VERIFIED' }
    }
    $preference=$script:SetupSavedState.choices.answerModel
    Complete-SetupModel $preference {
        $configured=Invoke-InstallerKitOperation 'model-status' @{identity=$identity}
        if ((Get-SetupField $configured 'status') -ceq 'configured' -and (Get-SetupField $configured 'verified') -eq $true) { return $configured }
        Invoke-InstallerKitOperation 'model' @{identity=$identity;choicesDigest=$script:SetupSavedState.choicesDigest;answerModel=$preference}
    }
}
function Invoke-VisualConnectionStep {
    $identity=$script:SetupSavedState.identity
    $script:Reached.Add('claude-approval')
    while ($true) {
        $receipt=Invoke-InstallerKitOperation 'connection' @{identity=$identity}
        if ((Get-SetupField $receipt 'manifestIdentity') -cne $identity.manifestIdentity) { throw 'CLAUDE_CONNECTION_UNVERIFIED' }
        $status=Get-SetupField $receipt 'status'
        if ($status -ceq 'verified') { return }
        if ($status -cne 'pending') { throw 'CLAUDE_CONNECTION_UNVERIFIED' }
        $reason=Get-SetupField $receipt 'reason'
        $configured=Get-SetupField $receipt 'configured'
        if ($reason -ceq 'claude-connection-pending' -or ($configured -is [bool] -and $configured)) { return 'pending' }
        if ($reason -cnotin @('connection_unproved','connection_readback_failed','answer_route_unproved')) { throw 'CLAUDE_CONNECTION_UNVERIFIED' }
        if ((Request-VisualClaudeRecovery 'claude' 'unverified') -ceq 'later') { return 'pending' }
        Invoke-VisualClaudeReadiness (Find-Claude)
        if ($env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1') { return 'pending' }
    }
}
function Finish-Creation {
    $script:Stage = 'finish-setup'
    $script:FailureNext = 'Preserve this folder and ask your installer to review the setup, public test note and passkey checks before continuing.'
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'SMOKE-DONE.txt'))) {
        if (-not $env:BRAIN_SETUP_SESSION) { Wait-FirstFilesReady }
        $approval = Join-Path $script:Run 'SMOKE-APPROVED.txt'
        $approvedText = 'The owner approved the fixed public test note and its small usage cost.'
        $visualApproval=Join-Path $script:Run 'SMOKE-APPROVED-v2.json'
        if ($env:BRAIN_SETUP_SESSION) {
            $approval=$visualApproval
            $approvedText=Get-SetupBinding @{identity=$script:SetupSavedState.identity
                choice=$script:SetupSavedState.choicesDigest;scope=(Get-SetupScopeDigest 'smoke');cost=(Get-SetupScopeDigest 'cost')}
        }
        if (Test-Path -LiteralPath $approval) {
            $null = Assert-LocalPath $approval
            if (-not (Test-Path -LiteralPath $approval -PathType Leaf) -or
                (Get-Content -LiteralPath $approval -Raw) -cne $approvedText) { throw 'SMOKE_APPROVAL_UNRECOGNIZED' }
        } else {
            $script:Reached.Add('smoke-approval')
            if ($env:BRAIN_SETUP_SESSION) {
                $context=@{scopeDigest=(Get-SetupScopeDigest 'smoke');costRevision=(Get-SetupScopeDigest 'cost')}
                $binding=Get-SetupBinding @{context=$context;identity=$script:SetupSavedState.identity}
                $approved=Confirm-SetupAction 'smoke.approve' $context $script:SetupSavedState.choices.revision $binding
            } else { $approved=Show-YesNo 'Approve adding one fixed public test note, with its small usage cost, to check your new Brain? No private file is used.' }
            if (-not $approved) { throw 'SMOKE_NOT_APPROVED' }
            [IO.File]::WriteAllText($approval, $approvedText, [Text.UTF8Encoding]::new($false))
        }
        if (-not $env:BRAIN_SETUP_SESSION) { Write-Host 'Checking your new Brain with the approved public test note.' }
        $started = Get-ReadinessSeconds
        for ($attempt = 1; $attempt -le 4; $attempt++) {
            try {
                Invoke-SmokeCommand
                if (-not $env:BRAIN_SETUP_SESSION -or $script:SmokeRecorded) { Save-Stage 'SMOKE-DONE.txt' }
                break
            } catch {
                if ($_.Exception.Message -cne 'PRODUCT_SMOKE_FAILED') { throw }
                if ($script:SmokeRetryAddress -and $attempt -lt 4) {
                    $seconds = 30 * $attempt
                    if (-not $env:BRAIN_SETUP_SESSION) {
                        Write-Host ("Your new Brain's address may still be coming online. Retrying in " + $seconds + ' seconds. Retry waits total up to three minutes, plus the checks.')
                    }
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
                if (-not $env:BRAIN_SETUP_SESSION) { Write-Host $plain }
                throw
            }
        }
    }
    if ($env:BRAIN_SETUP_SESSION) {
        Finish-VisualCreation
        return
    }
    Invoke-OwnerPasskey
    # Keep the key out of this wrapper. The optional dashboard entry stays owner-only.
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'ANSWER-CHOICE-DONE.txt'))) {
        if (Show-YesNo 'Set up the optional paid Brain answer model now? It has a separate cost from your Claude subscription. Yes starts private setup; No saves your choice to skip it for now.') {
            Confirm-Private 'Client: review the separate model cost and enter any credential only in the official dashboard opened by the product. Keep sharing off (about 5 to 15 minutes).'
            Invoke-FirstFilesCommand (Get-FirstFilesProcessArguments 'model-text' '')
            if ($script:NativeExit -ne 0) { throw 'MODEL_SETUP_PENDING' }
        }
        Save-Stage 'ANSWER-CHOICE-DONE.txt'
    }
    Confirm-Private 'These checks may show private account or source details. Client: keep sharing and remote control off while they run (about 2 minutes).'
    Invoke-BrainCommand @('technician', $script:Manifest, '--intent', 'existing_this_computer', '--run', 'verify')
}
# Finished setup is a separate lifecycle. This context is never a creation/resume claim.
function Read-FinishedSetupContext([string]$Path) {
    $null=Assert-LocalPath $Path
    $item=Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -or $item.Length -gt 16384) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
    $context=ConvertFrom-SetupJson ([IO.File]::ReadAllText($Path,[Text.UTF8Encoding]::new($false,$true)))
    if (-not (Test-SetupShape $context @('schema','identity','hostname','selectedFolder','revision')) -or
        $context.schema -ne 1 -or -not (Test-SetupInteger $context.revision 1 9007199254740991) -or
        -not (Test-SetupShape $context.identity @('accountId','manifestIdentity')) -or
        -not (Test-SetupId $context.identity.accountId) -or -not (Test-SetupDigest $context.identity.manifestIdentity) -or
        $context.hostname -isnot [string] -or $context.hostname -cnotmatch '\A[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]\z' -or
        $context.hostname -notmatch '\.' -or $context.selectedFolder -isnot [string]) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
    return $context
}
function Save-FinishedSetupContext($Identity,[string]$Hostname,[string]$SelectedFolder,$Revision) {
    $path=Join-Path $script:Run 'SETUP-FINISHED.json'
    $context=@{schema=1;identity=$Identity;hostname=$Hostname;selectedFolder=$SelectedFolder;revision=$Revision}
    if (Test-Path -LiteralPath $path) {
        $known=Read-FinishedSetupContext $path
        if ((Get-SetupBinding $known) -cne (Get-SetupBinding $context)) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
    } else { Save-SetupRecord $path $context }
    return $context
}
function Invoke-SetupFinishChecks($Receipt,$Identity) {
    $check=Get-SetupField $Receipt 'finishCheck'
    if ($null -eq $check) { return }
    $script:Reached.Add('finish-checks')
    $null=Invoke-InstallerKitOperation 'finish-checks' @{identity=$Identity;finishCheck=$check}
}
function Invoke-FinishedSetupFlow([switch]$ConnectClaude,[switch]$ConnectGoogle,[switch]$OpenBrain) {
    if (-not $env:BRAIN_SETUP_SESSION) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
    $script:Reached.Add('finished-entry')
    $plan=Get-ProductPlan 'existing_this_computer'
    $manifest=Get-SetupField $plan 'manifest'
    $hostname=Get-SetupField $manifest 'final_hostname'
    if ($hostname -isnot [string] -or $hostname -cnotmatch '\A[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]\z' -or
        $hostname -notmatch '\.' -or (Get-SetupField $manifest 'final_hostname_invalid') -ne $false -or
        (Get-SetupField $manifest 'record_state') -cne 'provisioned' -or
        (($ConnectClaude -or $ConnectGoogle -or $OpenBrain) -and $env:BRAIN_SETUP_RECONNECT_HOST -cne $hostname)) { throw 'FINAL_HOST_UNPROVEN' }
    $path=Join-Path $script:Run 'SETUP-FINISHED.json'
    if (Test-Path -LiteralPath $path) { $context=Read-FinishedSetupContext $path }
    elseif (($ConnectClaude -and $env:BRAIN_SETUP_RECONNECT -ceq 'claude') -or
        ($ConnectGoogle -and $env:BRAIN_SETUP_RECONNECT -ceq 'google') -or
        ($OpenBrain -and $env:BRAIN_SETUP_RECONNECT -ceq 'passkey')) {
        # Upgrade an already-finished installer only after the native host authorizes
        # its live Finish capability. Read target data, never revalidate old stages.
        $savedPath=Assert-LocalPath (Join-Path $script:Run 'CREATE-STARTED.json')
        $item=Get-Item -LiteralPath $savedPath -Force
        if ($item.PSIsContainer -or $item.Length -gt 16384) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
        $saved=ConvertFrom-SetupJson ([IO.File]::ReadAllText($savedPath,[Text.UTF8Encoding]::new($false,$true)))
        $identity=Get-SetupField $saved 'identity'
        if (-not (Test-SetupShape $identity @('accountId','manifestIdentity')) -or
            -not (Test-SetupId $identity.accountId) -or -not (Test-SetupDigest $identity.manifestIdentity)) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
        $arguments=Get-SetupField $saved 'arguments'
        if ($arguments -isnot [Collections.IList] -or $arguments.Count -notin @(5,7) -or
            $arguments[1] -cne $script:Manifest -or
            ($arguments.Count -eq 7 -and ($arguments[5] -cne '--path' -or $arguments[6] -isnot [string]))) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
        $folder=if ($arguments.Count -eq 7) { $arguments[6] } else { '' }
        $revision=Get-SetupField (Get-SetupField $saved 'choices') 'revision'
        if (-not (Test-SetupInteger $revision 1 9007199254740991)) { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
        $context=Save-FinishedSetupContext $identity $hostname $folder $revision
    } else { throw 'FINISHED_SETUP_CONTEXT_INVALID' }
    if ($context.hostname -cne $hostname) { throw 'FINAL_HOST_UNPROVEN' }
    $script:SetupSavedState=@{identity=$context.identity}
    $script:SetupSavedChoices=@{revision=$context.revision}
    if ($OpenBrain) {
        # Open never relies on PASSKEY-LATER/DONE markers. Read the server receipt
        # for this exact manifest, account and hostname before opening the Brain.
        $script:Reached.Add('finished-passkey')
        $state=Invoke-InstallerKitOperation 'stage-status' @{stage='passkey';identity=$context.identity;hostname=$hostname}
        $recorded=(Get-SetupField $state 'status') -ceq 'verified'
        if (-not $recorded) {
            # Existing ceremony asks passkey.start approval and privately navigates
            # its single-use enrollment link; the owner keeps no recovery code.
            $state=Invoke-InstallerKitOperation 'passkey-start' @{identity=$context.identity;hostname=$hostname}
        }
        $attempt=Get-SetupField $state 'attempt'
        if ((Get-SetupField $state 'status') -cne 'verified' -or
            (Get-SetupField $attempt 'hostname') -cne $hostname -or
            (Get-SetupField $attempt 'accountId') -cne $context.identity.accountId -or
            (Get-SetupField $attempt 'attempt') -cnotmatch '\A[A-Za-z0-9_-]{24}\z') { throw 'PASSKEY_NOT_VERIFIED' }
        Complete-SetupPasskey $attempt { Get-SetupField $state 'receipt' } -RecordedSuccess:$recorded
        return
    }
    if ($ConnectGoogle) {
        $script:Reached.Add('finished-google')
        Invoke-VisualGoogleConnectionStep
    }
    if ($ConnectClaude) {
        $script:Reached.Add('finished-claude')
        $null=Write-VisualEvent 'connect-claude'
        Invoke-VisualClaudeReadiness (Find-Claude)
        if ($env:BRAIN_SETUP_CLAUDE_DEFERRED -cne '1') {
            if ((Invoke-VisualConnectionStep) -cne 'pending') { Save-Stage 'CLAUDE-CONNECTED.txt' }
        }
    }
    # Refresh only the first-answer/Finish presentation. Do not run numbered flow,
    # creation, passkey, model setup, smoke, or background ingest here.
    $script:Reached.Add('finished-answer')
    $known=Invoke-InstallerKitOperation 'stage-status' @{stage='journey';identity=$context.identity}
    if ((Get-SetupField $known 'status') -ceq 'verified') {
        $receipt=Invoke-InstallerKitOperation 'reopen' @{identity=$context.identity}
    } else {
        $receipt=Invoke-InstallerKitOperation 'journey' @{identity=$context.identity;selectedFolder=$context.selectedFolder;
            scopeDigest=(Get-SetupScopeDigest 'first-files')}
    }
    $status=Get-SetupField $receipt 'status'
    $items=Get-SetupField $receipt 'pendingItems'
    $allowed=Get-SetupField $receipt 'finishAllowed'
    $pending=$status -ceq 'pending' -and $allowed -is [bool] -and $allowed -and
        $items -is [Collections.IList] -and $items.Count -gt 0 -and
        @($items | Where-Object { $_ -cnotin @('first-files','first-answer','claude','google') }).Count -eq 0
    if ((Get-SetupField $receipt 'manifestIdentity') -cne $context.identity.manifestIdentity -or
        ($status -cne 'verified' -and -not $pending)) { throw 'SETUP_JOURNEY_PENDING' }
    Invoke-SetupFinishChecks $receipt $context.identity
}
function Invoke-NumberedFlow([int]$First, [scriptblock]$RunStage, [scriptblock]$OpenSession) {
    if (-not $env:BRAIN_SETUP_SESSION -and $script:Run -and (Test-Path -LiteralPath (Join-Path $script:Run 'NUMBER-2-DONE.txt') -PathType Leaf) -and
        (Get-PasskeyState $script:Run) -ceq 'later') {
        Invoke-OwnerPasskey # Offer deferred setup even when number 2 is already complete.
    }
    $done=@{1='START-READY.txt';2='NUMBER-2-DONE.txt';3='GOOGLE-CONNECTED.txt';4='CLAUDE-CONNECTED.txt'}
    if ($env:BRAIN_SETUP_SESSION) {
        # Reconcile authoritative creation before considering any compatibility markers.
        & $RunStage 2
        $First=3
    }
    foreach ($number in $First..4) {
        $refresh=$env:BRAIN_SETUP_SESSION -and $number -eq 4 -and $script:SetupModelNeedsConnectionRefresh
        if (-not $refresh -and $script:Run -and (Test-Path -LiteralPath (Join-Path $script:Run $done[$number]))) {
            foreach ($previous in 1..$number) {
                if ($previous -eq 3 -and $number -eq 4 -and -not (Test-Path -LiteralPath (Join-Path $script:Run $done[3]))) { continue }
                $path=Join-Path $script:Run $done[$previous]
                $null=Assert-LocalPath $path
                $expected=if ($previous -eq 1) { 'Preparation completed; this is not setup or release acceptance.' } else { 'This stage returned exit zero; live acceptance is separate.' }
                if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
                    (Get-Content -LiteralPath $path -Raw) -cne $expected) { throw 'STAGE_STATE_UNRECOGNIZED' }
            }
            if ($env:BRAIN_SETUP_SESSION) {
                $receipt=Invoke-InstallerKitOperation 'stage-status' @{
                    stage=$(if ($number -eq 3) { 'google' } else { 'connection' })
                    identity=$script:SetupSavedState.identity
                }
                $status=Get-SetupField $receipt 'status'
                $configured=Get-SetupField $receipt 'configured'
                if ($status -cne 'verified' -and ($number -ne 4 -or $status -cne 'pending' -or
                    $configured -isnot [bool] -or -not $configured -or
                    (Get-SetupField $receipt 'manifestIdentity') -cne $script:SetupSavedState.identity.manifestIdentity)) { throw 'SETUP_RESUME_HELP' }
            }
            continue
        }
        & $RunStage $number
    }
    if ($env:BRAIN_SETUP_SESSION) {
        $known=Invoke-InstallerKitOperation 'stage-status' @{stage='journey';identity=$script:SetupSavedState.identity}
        if ((Get-SetupField $known 'status') -ceq 'verified') {
            $receipt=Invoke-InstallerKitOperation 'reopen' @{identity=$script:SetupSavedState.identity}
        } else {
            $receipt=Invoke-InstallerKitOperation 'journey' @{
                identity=$script:SetupSavedState.identity;selectedFolder=(Get-SetupSavedFolder $script:SetupSavedState)
                scopeDigest=(Get-SetupScopeDigest 'first-files')
            }
        }
        $status=Get-SetupField $receipt 'status'
        $finishAllowed=Get-SetupField $receipt 'finishAllowed'
        $items=Get-SetupField $receipt 'pendingItems'
        $canFinish=$status -ceq 'pending' -and $finishAllowed -is [bool] -and $finishAllowed -and
            ($items -is [Collections.IList]) -and $items.Count -gt 0 -and
            @($items | Where-Object { $_ -cnotin @('first-files','first-answer','claude','google') }).Count -eq 0
        if ((Get-SetupField $receipt 'manifestIdentity') -cne $script:SetupSavedState.identity.manifestIdentity -or
            ($status -cne 'verified' -and -not $canFinish)) { throw 'SETUP_JOURNEY_PENDING' }
        try {
            $finishedPlan=Get-ProductPlan 'existing_this_computer'
            $finishedHost=Get-SetupField (Get-SetupField $finishedPlan 'manifest') 'final_hostname'
            $null=Save-FinishedSetupContext $script:SetupSavedState.identity $finishedHost (Get-SetupSavedFolder $script:SetupSavedState) $script:SetupSavedState.choices.revision
        } catch {
            if ($status -ceq 'verified') { throw }
            $script:Reached.Add('finished-context-unavailable')
        }
        if ($status -ceq 'verified') {
            $adapter=Join-Path $script:Run 'package\scripts\run-approved-release-update.mjs'
            $seed=New-SetupBackgroundStartInfo @($adapter,'--seed-finish',$script:Manifest,'0436','0.4.48','a342cc2a74d57809fbbb7216f9e58154b854b82a7718d88d9b27e39858b68b57')
            $child=Invoke-SetupBackgroundProcess $seed
            try {
                $child.WaitForExit()
                if ($child.ExitCode -ne 0) { throw 'APPROVED_RELEASE_OWNER' }
            } finally { $child.Dispose() }
        }
        $remaining=Get-SetupField $receipt 'remainingFiles'
        if ($canFinish -and $items -ccontains 'first-files' -and $remaining -is [bool] -and $remaining) {
            try {
                Save-Stage 'FIRST-FILES-BATCH-DONE.txt'
                Start-RemainingFirstFiles
            } catch { $script:Reached.Add('remaining-first-files-pending') }
        }
        # Keep the producer lease alive after Finish, after starting remaining files.
        Invoke-SetupFinishChecks $receipt $script:SetupSavedState.identity
        return
    }
    Start-RemainingFirstFiles
    $pendingLinks=@()
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run $done[3]) -PathType Leaf)) {
        $pendingLinks+=@('Connect Google to finish. Open 3-Connect-Google.cmd.')
    }
    $claudePending=-not (Test-Path -LiteralPath (Join-Path $script:Run $done[4]) -PathType Leaf)
    if ($claudePending) {
        $pendingLinks+=@('Connect Claude to finish. '+$script:ClaudeConnectionAction)
    }
    if ($pendingLinks.Count) {
        Write-Host 'Still to do'
        foreach ($line in $pendingLinks) { Write-Host $line }
    }
    if (-not $claudePending) { & $OpenSession }
}
function Invoke-NumberedStage([int]$CurrentStep) {
    $script:Stage='number-'+$CurrentStep
    $script:Reached.Add('stage-'+$CurrentStep)
    if (-not $env:BRAIN_SETUP_SESSION) { $Host.UI.RawUI.WindowTitle='Financial Brain - number '+$CurrentStep }
    $runner = { param([string[]]$Arguments)
        if ($Arguments[0] -ceq 'setup') { Invoke-SetupCommand $Arguments }
        else { Invoke-BrainCommand $Arguments }
    }
    if ($CurrentStep -eq 2) {
        if (-not $env:BRAIN_SETUP_SESSION) { Write-Host 'Number 2: creating your Brain and finishing its checks (about 30 to 60 minutes, plus sign-in or payment waits).' }
        $statePath = Join-Path $script:Run 'CREATE-STARTED.json'
        if ($env:BRAIN_SETUP_SESSION) {
            Invoke-VisualCreationStage $statePath
            Save-Stage 'NUMBER-2-DONE.txt'
            return
        }
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'CREATE-DONE.txt'))) {
            $retry = Test-Path -LiteralPath $statePath -PathType Leaf
            $saved = @()
            if ($retry) {
                $null = Assert-LocalPath $statePath
                $state=Read-SetupSavedState $statePath
                $saved=Get-LegacySetupArguments $state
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
        if (-not $env:BRAIN_SETUP_SESSION) { Write-Host 'Number 3: connecting Google (about 5 to 15 minutes, plus administrator approval).' }
        if ($env:BRAIN_SETUP_SESSION) {
            $status=Invoke-InstallerKitOperation 'stage-status' @{stage='google';identity=$script:SetupSavedState.identity}
            if ((Get-SetupField $status 'status') -ceq 'verified' -and (Get-SetupField $status 'scopes') -ceq 'drive,gmail,calendar') {
                Save-Stage 'GOOGLE-CONNECTED.txt'
                return
            }
            Invoke-VisualGoogleConnectionStep
            return
        }
        $pending=$false
        $googlePending=[ref]$pending
        Invoke-GoogleStep $script:Run {
            param([string[]]$Arguments)
            $global:LASTEXITCODE=$null
            & $script:Node $script:Brain @Arguments
            $script:NativeExit=$global:LASTEXITCODE
            if ($script:NativeExit -ne 0) { throw 'GOOGLE_CONNECT_FAILED' }
        } $googlePending
        if ($pending) { return }
        Save-Stage 'GOOGLE-CONNECTED.txt'
    } else {
        $script:FailureNext = 'Preserve this folder and ask your installer to review the connection preview before retrying number 4.'
        if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'NUMBER-2-DONE.txt') -PathType Leaf)) { throw 'CREATE_CHECKS_INCOMPLETE' }
        if (-not $env:BRAIN_SETUP_SESSION) { Write-Host 'Number 4: reviewing and connecting Claude (about 2 to 5 minutes).' }
        Confirm-Private 'This preview can show local account labels. Client: keep sharing off until you decide it is safe to show the preview (about 1 minute).'
        if ($env:BRAIN_SETUP_SESSION) {
            $status=Invoke-InstallerKitOperation 'stage-status' @{stage='connection';identity=$script:SetupSavedState.identity;refreshRequired=$script:SetupModelNeedsConnectionRefresh}
            if ((Get-SetupField $status 'status') -ceq 'pending' -and
                (Get-SetupField $status 'reason') -ceq 'claude-sign-in-pending' -and
                (Get-SetupField $status 'manifestIdentity') -ceq $script:SetupSavedState.identity.manifestIdentity) { return }
            if (-not $script:SetupModelNeedsConnectionRefresh -and (Get-SetupField $status 'status') -ceq 'verified' -and
                (Get-SetupField $status 'manifestIdentity') -ceq $script:SetupSavedState.identity.manifestIdentity) {
                Save-Stage 'CLAUDE-CONNECTED.txt'
                return
            }
        } else {
            $claude=Find-Claude
            if (-not $claude -or (Invoke-ClaudeAuthStatus $claude) -ne 0) {
                $script:ClaudeConnectionAction=if ($claude) { 'Open Claude Code and sign in.' } else { 'Open Financial Brain Setup to connect Claude.' }
                return
            }
        }
        $pending=$false
        Invoke-ClaudeStep $runner ([ref]$pending)
        if ($pending) { return }
        Save-Stage 'CLAUDE-CONNECTED.txt'
    }
}
if ($StepsFunctionsOnly) { return }
Set-ReadableConsole
try {
    $script:FailureNext='Open Financial Brain - files in Documents\Financial Brain. Keep this window open for technical review.'
    if ($env:OS -ne 'Windows_NT') { throw 'WINDOWS_REQUIRED' }
    Initialize-SetupProxy
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NORMAL_USER_REQUIRED' }
    $script:Run=Assert-LocalPath (Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436')
    Test-ClientFiles $script:Run -AllowRunFiles
    if (-not (Test-Path -LiteralPath (Join-Path $script:Run 'START-READY.txt') -PathType Leaf)) { throw 'PREPARATION_INCOMPLETE' }
    Set-Location -LiteralPath $script:Run
    $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
    $script:Brain=Join-Path $script:Run 'package\brain.mjs'
    $script:Node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Assert-SetupProxyNode $script:Node
    Invoke-NumberedFlow $Step { param($Number) Invoke-NumberedStage $Number } {
        $claude=Find-Claude
        if (-not $claude -or (Invoke-ClaudeAuthStatus $claude) -ne 0) {
            $action=if ($claude) { 'Open Claude Code and sign in.' } else { 'Open Financial Brain Setup to connect Claude.' }
            Write-Host ('Connect Claude to finish. '+$action)
            return
        }
        Write-Host 'Opening Claude: Default (Claude asks before each change; not automatic) (about 1 minute).'
        Open-Claude $claude $ClaudeModel
    }
    exit 0
} catch {
    if ($script:StopReasonLines.Count -eq 0) { Set-StopReason $_.Exception.Message }
    Stop-Launch $script:FailureNext
    exit 1
}
