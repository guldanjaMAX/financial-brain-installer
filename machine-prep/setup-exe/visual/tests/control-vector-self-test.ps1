param(
    [Parameter(Mandatory=$true)][string]$Vectors,
    [switch]$RedControl
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or
    $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'WINDOWS_POWERSHELL_51_REQUIRED'
}

$fixtureSupport = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

public static class ContractVectorFixture
{
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

    public static IDictionary<string, object> Read(string json)
    {
        return (IDictionary<string, object>)new JavaScriptSerializer().DeserializeObject(json);
    }

    private static string Quote(string value)
    {
        Utf8.GetByteCount(value);
        StringBuilder result = new StringBuilder();
        result.Append('"');
        foreach (char ch in value) {
            if (ch < 32) result.Append("\\u").Append(((int)ch).ToString("x4"));
            else if (ch == '"' || ch == '\\') result.Append('\\').Append(ch);
            else result.Append(ch);
        }
        return result.Append('"').ToString();
    }

    public static string Canonical(object value)
    {
        if (value == null) return "null";
        if (value is bool) return (bool)value ? "true" : "false";
        if (value is string) return Quote((string)value);
        if (value is int || value is long) {
            long number = Convert.ToInt64(value);
            if (number < -9007199254740991L || number > 9007199254740991L)
                throw new FormatException("BINDING_VALUE");
            return number.ToString(CultureInfo.InvariantCulture);
        }
        IDictionary<string, object> map = value as IDictionary<string, object>;
        List<string> parts = new List<string>();
        if (map != null) {
            List<string> keys = new List<string>(map.Keys);
            keys.Sort(StringComparer.Ordinal);
            foreach (string key in keys) {
                foreach (char ch in key) if (ch > 127) throw new FormatException("BINDING_VALUE");
                parts.Add(Quote(key) + ":" + Canonical(map[key]));
            }
            return "{" + String.Join(",", parts.ToArray()) + "}";
        }
        IList list = value as IList;
        if (list == null) throw new FormatException("BINDING_VALUE");
        foreach (object item in list) parts.Add(Canonical(item));
        return "[" + String.Join(",", parts.ToArray()) + "]";
    }

    public static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    public static string BindingHex(string canonical) { return Hex(Utf8.GetBytes(canonical)); }

    public static string Hash(string canonical)
    {
        using (SHA256 sha = SHA256.Create()) return Hex(sha.ComputeHash(Utf8.GetBytes(canonical)));
    }

    public static byte[] Encode(string raw)
    {
        byte[] body = Utf8.GetBytes(raw);
        int size = body.Length;
        byte[] frame = new byte[size + 4];
        for (int i = 0; i < 4; i++) frame[i] = (byte)(size >> (8 * i));
        Array.Copy(body, 0, frame, 4, size);
        return frame;
    }

    public static string Decode(byte[] frame, out string raw)
    {
        raw = null;
        if (frame.Length < 4) return "FRAME_INCOMPLETE";
        uint size = (uint)(frame[0] | frame[1] << 8 | frame[2] << 16 | frame[3] << 24);
        if (size == 0 || size > 16384) return "FRAME_LENGTH";
        if (frame.Length - 4 < size) return "FRAME_INCOMPLETE";
        if (frame.Length - 4 > size) return "FRAME_TRAILING";
        try { raw = Utf8.GetString(frame, 4, (int)size); }
        catch (DecoderFallbackException) { return "FRAME_UTF8"; }
        return null;
    }
}
'@

Add-Type -TypeDefinition $fixtureSupport -ReferencedAssemblies System.Web.Extensions
$strictUtf8 = New-Object Text.UTF8Encoding($false, $true)
$fixture = [ContractVectorFixture]::Read([IO.File]::ReadAllText((Resolve-Path -LiteralPath $Vectors), $strictUtf8))

function ConvertTo-QuotedBindingString([string]$Value) {
    [void]$strictUtf8.GetByteCount($Value)
    $result = New-Object Text.StringBuilder
    [void]$result.Append('"')
    foreach ($ch in $Value.ToCharArray()) {
        if ([int]$ch -lt 32) {
            [void]$result.Append(('\u{0:x4}' -f [int]$ch))
        } elseif ($ch -ceq '"' -or $ch -ceq '\') {
            [void]$result.Append('\').Append($ch)
        } else {
            [void]$result.Append($ch)
        }
    }
    return $result.Append('"').ToString()
}

function ConvertTo-CanonicalBinding($Value) {
    if ($null -eq $Value) { return 'null' }
    if ($Value -is [bool]) {
        if ($Value) { return 'true' }
        return 'false'
    }
    if ($Value -is [string]) { return ConvertTo-QuotedBindingString $Value }
    if ($Value -is [int] -or $Value -is [long]) {
        if ($Value -lt -9007199254740991 -or $Value -gt 9007199254740991) { throw 'BINDING_VALUE' }
        return $Value.ToString([Globalization.CultureInfo]::InvariantCulture)
    }
    if ($Value -is [Collections.IDictionary]) {
        [string[]]$keys = @($Value.Keys)
        [Array]::Sort($keys, [StringComparer]::Ordinal)
        $fields = foreach ($key in $keys) {
            if ($key -cmatch '[^\x00-\x7f]') { throw 'BINDING_VALUE' }
            (ConvertTo-QuotedBindingString $key) + ':' + (ConvertTo-CanonicalBinding $Value[$key])
        }
        return '{' + ($fields -join ',') + '}'
    }
    if ($Value -is [Collections.IList]) {
        $items = foreach ($item in $Value) { ConvertTo-CanonicalBinding $item }
        return '[' + ($items -join ',') + ']'
    }
    throw 'BINDING_VALUE'
}

function ConvertTo-Hex([byte[]]$Bytes) {
    return [BitConverter]::ToString($Bytes).Replace('-', '').ToLowerInvariant()
}

function ConvertFrom-Hex([string]$Hex) {
    return ,([byte[]]@(for ($i = 0; $i -lt $Hex.Length; $i += 2) {
        [Convert]::ToByte($Hex.Substring($i, 2), 16)
    }))
}

function New-Frame([string]$Raw) {
    [byte[]]$body = $strictUtf8.GetBytes($Raw)
    [byte[]]$prefix = for ($i = 0; $i -lt 4; $i++) { ($body.Length -shr (8 * $i)) -band 255 }
    return ,($prefix + $body)
}

function Read-Frame([byte[]]$Frame) {
    if ($Frame.Length -lt 4) { return @{ Error = 'FRAME_INCOMPLETE' } }
    [long]$size = 0
    for ($i = 0; $i -lt 4; $i++) { $size += [long]$Frame[$i] -shl (8 * $i) }
    if ($size -lt 1 -or $size -gt 16384) { return @{ Error = 'FRAME_LENGTH' } }
    $available = $Frame.Length - 4
    if ($available -lt $size) { return @{ Error = 'FRAME_INCOMPLETE' } }
    if ($available -gt $size) { return @{ Error = 'FRAME_TRAILING' } }
    try {
        return @{ Raw = $strictUtf8.GetString($Frame, 4, [int]$size) }
    } catch {
        if ($_.Exception.InnerException -isnot [Text.DecoderFallbackException]) { throw }
        return @{ Error = 'FRAME_UTF8' }
    }
}

$counts = @{
    'PS5.1' = @{ Pass = 0; Fail = 0 }
    'C#' = @{ Pass = 0; Fail = 0 }
}

function Test-Vector([string]$Language, [string]$Id, [bool]$Pass) {
    if ($Pass) {
        $counts[$Language].Pass += 1
    } else {
        $counts[$Language].Fail += 1
        Write-Output "FAIL $Language $Id"
    }
}

$sha = [Security.Cryptography.SHA256]::Create()
try {
    foreach ($row in $fixture['bindings']) {
        $expected = $row['sha256']
        if ($RedControl -and $row['id'] -ceq 'account-exact') {
            $expected = ($fixture['bindings'] | Where-Object { $_['id'] -ceq 'account-space-distinct' })['sha256']
        }
        $ps = ConvertTo-CanonicalBinding $row['input']
        $psBytes = $strictUtf8.GetBytes($ps)
        Test-Vector 'PS5.1' $row['id'] ($ps -ceq $row['canonical'] -and
            (ConvertTo-Hex $psBytes) -ceq $row['utf8Hex'] -and
            (ConvertTo-Hex ($sha.ComputeHash($psBytes))) -ceq $expected)
        $cs = [ContractVectorFixture]::Canonical($row['input'])
        Test-Vector 'C#' $row['id'] ($cs -ceq $row['canonical'] -and
            [ContractVectorFixture]::BindingHex($cs) -ceq $row['utf8Hex'] -and
            [ContractVectorFixture]::Hash($cs) -ceq $expected)
    }
} finally { $sha.Dispose() }

foreach ($row in $fixture['frames']) {
    $frame = ConvertFrom-Hex $row['frameHex']
    $ps = Read-Frame $frame
    Test-Vector 'PS5.1' $row['id'] ($ps.Raw -ceq $row['raw'] -and
        (ConvertTo-Hex (New-Frame $row['raw'])) -ceq $row['frameHex'])
    $cs = ''
    $code = [ContractVectorFixture]::Decode($frame, [ref]$cs)
    Test-Vector 'C#' $row['id'] ($null -eq $code -and $cs -ceq $row['raw'] -and
        [ContractVectorFixture]::Hex([ContractVectorFixture]::Encode($row['raw'])) -ceq $row['frameHex'])
    if ($row['id'] -ceq 'prompt-unicode') {
        $size = [Array]::IndexOf($frame, [byte]0xf0) + 1
        [byte[]]$partial = $frame[0..($size - 1)]
        [byte[]]$joined = $partial + $frame[$size..($frame.Length - 1)]
        Test-Vector 'PS5.1' 'split-unicode' ($size -gt 4 -and
            (Read-Frame $partial).Error -ceq 'FRAME_INCOMPLETE' -and
            (Read-Frame $joined).Raw -ceq $row['raw'])
        $partialCode = [ContractVectorFixture]::Decode($partial, [ref]$cs)
        $joinedCode = [ContractVectorFixture]::Decode($joined, [ref]$cs)
        Test-Vector 'C#' 'split-unicode' ($size -gt 4 -and $partialCode -ceq 'FRAME_INCOMPLETE' -and
            $null -eq $joinedCode -and $cs -ceq $row['raw'])
    }
}

foreach ($row in $fixture['rejectedFrames']) {
    if (-not $row['error'].StartsWith('FRAME_', [StringComparison]::Ordinal)) { continue }
    $bytes = ConvertFrom-Hex $row['frameHex']
    Test-Vector 'PS5.1' $row['id'] ((Read-Frame $bytes).Error -ceq $row['error'])
    $cs = ''
    Test-Vector 'C#' $row['id'] ([ContractVectorFixture]::Decode($bytes, [ref]$cs) -ceq $row['error'])
}

Write-Output ('Windows PowerShell ' + $PSVersionTable.PSVersion + ' on ' + $PSVersionTable.PSEdition)
foreach ($language in 'PS5.1', 'C#') {
    $tally = $counts[$language]
    Write-Output "$language reached=$($tally.Pass + $tally.Fail) pass=$($tally.Pass) fail=$($tally.Fail)"
}
if ($counts['PS5.1'].Fail + $counts['C#'].Fail -gt 0) { exit 1 }
exit 0
