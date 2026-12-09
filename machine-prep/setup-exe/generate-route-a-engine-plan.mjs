import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hooks = [
  {
    id: 'route-a-source-and-proof',
    anchor: '    $settings=@{control=(Get-SetupClientOptions);operation=$Operation;input=$InputData}',
    code: [
      '    if ((Get-Command Invoke-SetupUpdateBridge -ErrorAction SilentlyContinue) -and $null -ne $script:SetupBasePin) {',
      "        if ($Operation -ceq 'google' -or ($Operation -ceq 'stage-status' -and $InputData.stage -ceq 'google')) {",
      '            $InputData.deferSourceLoads=$null -eq $script:SetupUpdateProof',
      '        }',
      "        if ($Operation -cin @('journey','finish-checks','reopen')) {",
      "            if ($null -eq $script:SetupUpdateProof) { throw 'APPROVED_RELEASE_INCOMPLETE' }",
      '            $InputData.setupUpdate=$script:SetupUpdateProof',
      '        }',
      '    }',
    ].join('\n'),
  },
  {
    id: 'route-a-initial',
    anchor: "        $known=Invoke-InstallerKitOperation 'stage-status' @{stage='journey';identity=$script:SetupSavedState.identity}",
    code: '        if (Get-Command Invoke-SetupUpdateBridge -ErrorAction SilentlyContinue) { Invoke-SetupUpdateBridge }',
  },
  {
    id: 'route-a-reopen',
    anchor: "    $script:Reached.Add('finished-answer')",
    code: '    if (Get-Command Invoke-SetupUpdateBridge -ErrorAction SilentlyContinue) { Invoke-SetupUpdateBridge }',
  },
];

export function generateRouteAEnginePlan(plan, readSource) {
  for (const hook of hooks) {
    const rows = plan.files['steps.ps1'].hooks;
    const existing = rows.findIndex(row => row.id === hook.id);
    const record = { id: hook.id, kind: 'before', anchor: hook.anchor, code: hook.code, count: 1 };
    if (existing < 0) rows.push(record);
    else rows[existing] = record;
  }
  for (const [name, spec] of Object.entries(plan.files)) {
    const bytes = readSource(name);
    spec.sha256 = createHash('sha256').update(bytes).digest('hex');
    let current = bytes.toString('utf8').replaceAll('\r\n', '\n');
    for (const { id, kind, anchor, code, count } of spec.hooks) {
      if (current.split(anchor).length - 1 !== count) throw new Error(`Hook count: ${name} ${id}`);
      const replacement = { before: code + '\n' + anchor, after: anchor + '\n' + code, forward: code }[kind];
      if (replacement === undefined) throw new Error(`Hook kind: ${name} ${id}`);
      current = current.split(anchor).join(replacement);
    }
  }
  return plan;
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  const root = dirname(here);
  const planPath = join(root, 'engine-hooks.json');
  const raw = name => readFileSync(name === 'setup.ps1' ? join(root, name)
    : join(root, 'visual/tests/fixtures/engine', name));
  const plan = generateRouteAEnginePlan(JSON.parse(readFileSync(planPath, 'utf8')), raw);
  const bytes = JSON.stringify(plan, null, 2) + '\n';
  for (const path of [planPath, join(root, 'visual/source/setup-exe/engine-hooks.json')]) writeFileSync(path, bytes);
}
