# Test-only extraction of one formatted C# declaration. The declaration marker
# must be unique and its closing brace must occupy the same indentation level.
# Never use a later declaration as the end marker: intervening members drift.
function Get-NativeSourceBlock([string]$Text, [string]$Marker) {
    if ([string]::IsNullOrEmpty($Marker)) { throw 'NATIVE_SOURCE_MARKER_EMPTY' }
    $starts=[regex]::Matches($Text, ('(?m)^'+[regex]::Escape($Marker)))
    if ($starts.Count -ne 1) { throw 'NATIVE_SOURCE_MARKER_NOT_UNIQUE' }
    $indent=[regex]::Match($Marker, '^ *').Value
    $pattern='(?ms)^'+[regex]::Escape($Marker)+'[^\r\n]*\r?\n'+$indent+'\{.*?^'+$indent+'\}\r?$'
    $block=[regex]::Match($Text, $pattern)
    if (-not $block.Success) { throw 'NATIVE_SOURCE_BLOCK_MISSING' }
    return $block.Value+"`n"
}
