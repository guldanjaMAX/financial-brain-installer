"""Offline route-A workflow and text parity checks. Never dispatches or runs Setup."""
from pathlib import Path
import copy
import hashlib
import json
import re
import yaml

ROOT = Path(__file__).resolve().parents[4]
VISUAL = ROOT / 'machine-prep/setup-exe/visual'
sign_path = ROOT / '.github/workflows/setup-exe-signing.yml'
sign = yaml.load(sign_path.read_text(), Loader=yaml.BaseLoader)
ci = yaml.load((ROOT / '.github/workflows/visual-installer-ci.yml').read_text(), Loader=yaml.BaseLoader)
passed = failed = decisions = 0


def require(condition, code):
    global decisions
    decisions += 1
    if not condition:
        raise AssertionError(code)


def test(name, body):
    global passed, failed
    try:
        body()
        passed += 1
        print('PASS ' + name)
    except (AssertionError, KeyError, StopIteration) as error:
        failed += 1
        print('FAIL ' + name + ': ' + str(error))


def transport(data):
    job = data['jobs']['fresh-windows-visual']
    require(job['needs'] == 'windows-sign-visual', 'SAME_RUN_DEPENDENCY')
    require(job['permissions'] == {'contents': 'read'}, 'SMOKE_PERMISSIONS')
    require('environment' not in job, 'SMOKE_SIGNING_ENVIRONMENT')
    download = next(s for s in job['steps'] if s.get('uses', '').startswith('actions/download-artifact@'))
    require(set(download['with']) == {'artifact-ids', 'path'}, 'CURRENT_RUN_ONLY')
    require(download['with']['artifact-ids'] == '${{ needs.windows-sign-visual.outputs.artifact_id }}', 'IMMUTABLE_ARTIFACT')
    execute = next(s for s in job['steps'] if s.get('name', '').startswith('Verify and smoke'))
    for field, expected in {
        'EXE_SHA256': '${{ needs.windows-sign-visual.outputs.exe_sha256 }}',
        'EXE_BYTES': '${{ needs.windows-sign-visual.outputs.exe_bytes }}',
        'SIGNING_RUN_ID': '${{ github.run_id }}',
        'SIGNING_RUN_ATTEMPT': '${{ github.run_attempt }}',
        'SIGNED_ARTIFACT_DIR': '${{ runner.temp }}/visual-signed-input',
    }.items():
        require(execute['env'][field] == expected, 'IDENTITY_' + field)
    require(job['steps'].index(download) < job['steps'].index(execute), 'DOWNLOAD_BEFORE_EXECUTION')
    require('signed-smoke.ps1' in execute['run'], 'EXACT_CANDIDATE_SMOKE')


def text_parity():
    fixture = json.loads((VISUAL / 'tests/fixtures/text-regression.json').read_text())
    for relative, expected in fixture['unchanged_files'].items():
        require(hashlib.sha256((ROOT / relative).read_bytes()).hexdigest() == expected, 'TEXT_FILE_PARITY')
    raw = sign_path.read_text().split('  windows-sign-visual:')[0]
    raw = raw[raw.index('  windows-sign:'):].rstrip() + '\n'
    selector = " &&\n      inputs.variant != 'visual'"
    require(raw.count(selector) == 1, 'TEXT_VARIANT_SELECTOR')
    restored = raw.replace(selector, '')
    require(hashlib.sha256(restored.encode()).hexdigest() == fixture['text_signing_job_sha256'], 'TEXT_JOB_BYTE_PARITY')
    inputs = sign['on']['workflow_dispatch']['inputs']['variant']
    require(inputs['default'] == 'text' and inputs['options'] == ['text', 'visual'], 'DEFAULT_TEXT')


def permissions_and_pins():
    require(sign['permissions'] == {}, 'ROOT_PERMISSIONS')
    for name, job in sign['jobs'].items():
        expected = {'contents': 'read', 'id-token': 'write'} if name.startswith('windows-sign') else {'contents': 'read'}
        require(job['permissions'] == expected, 'JOB_PERMISSIONS')
        if name.startswith('windows-sign'):
            require(job['environment'] == 'artifact-signing', 'SIGN_ENVIRONMENT')
        for step in job['steps']:
            if 'uses' in step:
                require(re.fullmatch(r'[^@\s]+@[0-9a-f]{40}', step['uses']), 'ACTION_PIN')
    old = next(s for s in sign['jobs']['windows-sign']['steps'] if s.get('name') == 'sign with Artifact Signing')
    new = next(s for s in sign['jobs']['windows-sign-visual']['steps'] if s.get('name') == 'sign with Artifact Signing')
    expected = copy.deepcopy(old)
    flow = json.loads((VISUAL / 'ui/flow.json').read_text())
    expected['with']['files'] = expected['with']['files'].replace('FinancialBrainSetup-0.4.36.exe', 'FinancialBrainSetup-Visual-' + flow['version'] + '.exe')
    require(expected == new, 'SIGN_OPTIONS_PARITY')


def signing_identity():
    job = sign['jobs']['windows-sign-visual']
    require(job['outputs'] == {
        'artifact_id': '${{ steps.signed-upload.outputs.artifact-id }}',
        'exe_sha256': '${{ steps.signed-identity.outputs.exe_sha256 }}',
        'exe_bytes': '${{ steps.signed-identity.outputs.exe_bytes }}',
    }, 'SIGN_OUTPUTS')
    identity = next(s for s in job['steps'] if s.get('id') == 'signed-identity')['run']
    require(identity.index('Get-AuthenticodeSignature') < identity.index('Get-FileHash') < identity.index('exe_sha256='), 'POST_SIGN_HASH')
    for token in ['VISUAL_SIGN_PUBLISHER', 'TimeStamperCertificate', 'verify /pa /v', 'source_sha = $env:GITHUB_SHA', 'run_id = $env:GITHUB_RUN_ID', 'run_attempt = $env:GITHUB_RUN_ATTEMPT']:
        require(token in identity, 'SIGN_IDENTITY_FIELD')
    upload = next(s for s in job['steps'] if s.get('id') == 'signed-upload')
    require(upload['with']['name'].endswith('-${{ github.run_id }}-${{ github.run_attempt }}'), 'ATTEMPT_NAME')
    require(len(upload['with']['path'].splitlines()) == 3, 'THREE_ARTIFACT_FILES')
    for name in ['windows-sign-visual', 'fresh-windows-visual']:
        checkout = next(s for s in sign['jobs'][name]['steps'] if s.get('uses', '').startswith('actions/checkout@'))
        require(checkout['with']['ref'] == '${{ github.sha }}', 'SAME_SOURCE_CHECKOUT')


def push_trigger():
    require(ci['on'].get('push', {}).get('branches') == ['main'], 'MAIN_PUSH_TRIGGER')
    patterns = ci['on']['push']['paths']
    require('machine-prep/setup-exe/**' in patterns and '.github/workflows/visual-installer-ci.yml' in patterns, 'VISUAL_PUSH_PATHS')
    require('workflow_dispatch' in ci['on'], 'DISPATCH_RETAINED')


def smoke_verification():
    prepare = (VISUAL / 'ci/prepare-signed-smoke.ps1').read_text()
    require(prepare.index('Confirm-VisualSignedFile') < prepare.index('verify /pa /v') < prepare.index('verify-ui-bundle.ps1'), 'SMOKE_TRUST_ORDER')
    require('EXE_URL' not in prepare and 'Get-VerifiedDownload' not in prepare, 'NO_UNSIGNED_FALLBACK')
    require('$files.Count -ne 3' in prepare and 'VISUAL_SMOKE_SIDECAR' in prepare, 'ARTIFACT_ALLOWLIST')
    coordinator = (VISUAL / 'ci/signed-smoke.ps1').read_text()
    require("'-ExePath',$exe" in coordinator and "'-Exe',$exe" in coordinator, 'SAME_SIGNED_EXE')
    require("$required=@('signed-candidate','sdk-prepare','runtime-available','signed-render','runtime-missing-text-fallback','product-smoke')" in coordinator, 'SIX_STAGES_REQUIRED')
    require('Compare-Object $required $actual -CaseSensitive' in coordinator, 'MISSING_STAGE_FAILS')
    require('SIGNATURE_NEGATIVE_NOT_REACHED' in (VISUAL / 'tests/signed-candidate-policy-self-test.ps1').read_text(), 'NATIVE_REACHABILITY')


def mutation(name, change, expected):
    def body():
        transport(sign)
        candidate = copy.deepcopy(sign)
        change(candidate['jobs']['fresh-windows-visual'])
        before = decisions
        try:
            transport(candidate)
        except AssertionError as error:
            require(str(error) == expected and decisions > before, 'MUTATION_REACHED_' + name)
        else:
            raise AssertionError('MUTATION_NOT_REJECTED_' + name)
        transport(sign)
    return body


test('raw text signing job and all eight text source/smoke files match the pinned baseline', text_parity)
test('same-run artifact transport and exact post-sign identity', lambda: transport(sign))
test('permission boundaries, immutable action pins and unchanged signing options', permissions_and_pins)
test('source/run/attempt identity is computed only after signing', signing_identity)
test('push to main natively triggers visual CI for relevant repository paths', push_trigger)
test('trust, readback, same candidate and all six smoke stages remain required', smoke_verification)
test('rejected missing signing dependency has green controls', mutation('dependency', lambda j: j.update(needs='other'), 'SAME_RUN_DEPENDENCY'))
test('rejected added smoke permission has green controls', mutation('permission', lambda j: j['permissions'].update(actions='read'), 'SMOKE_PERMISSIONS'))
test('rejected changed hash binding has green controls', mutation('hash', lambda j: next(s for s in j['steps'] if s.get('name', '').startswith('Verify and smoke'))['env'].update(EXE_SHA256='other'), 'IDENTITY_EXE_SHA256'))
test('rejected cross-run download has green controls', mutation('run', lambda j: next(s for s in j['steps'] if s.get('uses', '').startswith('actions/download-artifact@'))['with'].update({'run-id': 'other'}), 'CURRENT_RUN_ONLY'))
print(f'SUMMARY {passed}/{passed+failed} passed; {decisions} reached assertions')
raise SystemExit(1 if failed else 0)
