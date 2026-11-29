"""Offline PS 5.1 syntax screen, not a replacement for the native parser.

Comments, quoted strings and here-strings are masked before token checks.
Constructors (::new) and classes are supported since PS 5.0 and stay allowed.
"""
from pathlib import Path
import argparse
import re


def mask(source):
    # Preserve newlines/offsets; S denotes a string token for invalid array checks.
    pattern = r'''(?ms)<\#.*?\#>|@['"]\r?\n.*?^['"]@|\#.*?$|'(?:''|[^'])*'|"(?:`.|[^"`])*"'''
    def replace(match):
        value = match.group()
        marker = 'S' if value[0] in "'\"" else ' '
        return marker + re.sub(r'[^\n]', ' ', value[1:])
    return re.sub(pattern, replace, source)


RULES = {
    'null-conditional-or-coalescing': r'\?\?|\?\.|\?\[',
    'pipeline-chain': r'&&|\|\|',
    'ternary': r'\?(?=\s+[^\n]*:)',
    'parallel-pipeline': r'\bForEach-Object\b[^;\n]*\s-Parallel\b',
    'parallel-script': r'\bForEach\b[^;\n]*\s-Parallel\b',
    'json-new-parameters': r'\bConvertFrom-Json\b[^;\n]*\s-(?:AsHashtable|Depth|NoEnumerate|DateKind)\b',
    'json-escape-parameter': r'\bConvertTo-Json\b[^;\n]*\s-EscapeHandling\b',
    'new-cmdlet': r'\b(?:Join-String|Test-Json|Get-Error)\b',
    'new-validation-attribute': r'\[(?:ValidateNotNullOrWhiteSpace|ValidateRange)\s*\(\s*S',
    'binary-literal': r'(?<![\w.])0[bB][01]+\b',
    'invalid-string-array': r'\[\s*S\s*,',
}


def check(source):
    code = mask(source)
    findings = [(source.count('\n', 0, m.start()) + 1, rule)
                for rule, pattern in RULES.items()
                for m in re.finditer(pattern, code, re.I)]
    for match in re.finditer(r'(?im)^\s*#requires\s+-Version\s+(\d+(?:\.\d+)?)', source):
        if tuple(map(int, (match[1] + '.0').split('.')[:2])) > (5, 1):
            findings.append((source.count('\n', 0, match.start()) + 1, 'requires-new-version'))
    return sorted(findings)


def self_test():
    arms = [('$x ?? $y', 'null-conditional-or-coalescing'),
            ('$x?.Name', 'null-conditional-or-coalescing'),
            ('one && two', 'pipeline-chain'), ('one || two', 'pipeline-chain'),
            ('$x ? $a : $b', 'ternary'),
            ('ForEach-Object -Parallel { 1 }', 'parallel-pipeline'),
            ('foreach -parallel ($x in $y) { 1 }', 'parallel-script'),
            ('ConvertFrom-Json -AsHashtable', 'json-new-parameters'),
            ('ConvertTo-Json -EscapeHandling Default', 'json-escape-parameter'),
            ('Join-String', 'new-cmdlet'), ('[ValidateRange("Positive")]$x', 'new-validation-attribute'),
            ('$x=0b101', 'binary-literal'), ("(['one','two'] -join ':')", 'invalid-string-array'),
            ('#requires -Version 7.0', 'requires-new-version')]
    decisions = 0
    for source, rule in arms:
        decisions += 1
        assert any(found == rule for _, found in check(source)), rule
    for source in ['[Text.UTF8Encoding]::new($false)', 'class Supported {}',
                   "@('one','two')", '# comment ?? &&', '"literal ?? &&"',
                   "@'\npublic class Example { bool b = a && c; }\n'@", '#requires -Version 5.1']:
        decisions += 1
        assert check(source) == [], source
    assert decisions == 21
    print('PASS checker self-test 21/21 reached decisions, including green controls')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        self_test()
    files = sorted(args.root.rglob('*.ps1'))
    if not files:
        raise SystemExit('FAIL empty PS source set')
    errors = 0
    for path in files:
        for line, rule in check(path.read_text(encoding='utf-8-sig')):
            print(f'FAIL {path.relative_to(args.root)}:{line} {rule}')
            errors += 1
    print(f'SUMMARY {len(files)} PS files screened; {errors} findings')
    raise SystemExit(1 if errors else 0)


if __name__ == '__main__':
    main()
