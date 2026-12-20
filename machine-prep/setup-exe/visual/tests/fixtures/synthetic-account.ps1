# Positive custody tests need a disposable assembly pinned to their synthetic ID.
function New-SyntheticTestSource([string]$Source, [string]$Output) {
    $pin='554606bdffe1e5d590ad6b21269a34449ca172e2db38c4797a90a4ed5f45bcd6'
    $text=[IO.File]::ReadAllText((Join-Path $Source 'SetupTest.cs'))
    if ($text.Split(@($pin), [StringSplitOptions]::None).Count -ne 2) { throw 'TEST_PIN_MISSING' }
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $fixture=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes(('a'*32)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $file=Join-Path $Output 'SetupTest.cs'
    [IO.File]::WriteAllText($file,$text.Replace($pin,$fixture))
    return $file
}
