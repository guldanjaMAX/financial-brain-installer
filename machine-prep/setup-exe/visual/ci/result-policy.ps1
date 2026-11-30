# Pure complete-stage verdict. Missing, duplicate, skipped or failed stages cannot pass.
function Get-CiVerdict($Rows) {
 $required=@('parse-ps51','protocol-self-test','update-self-test','engine-visual-self-test','sdk-self-test','package-lock-self-test','ci-policy-self-test','original-self-test','text-compatibility-build','sdk-prepare','runtime-available','visual-build-readback','independent-resource-readback','real-webview2-render','runtime-missing-text-fallback','zero-prework-native')
 $actual=@($Rows | ForEach-Object {$_.stage})
 if(@($Rows).Count -ne $required.Count){return 'FAIL'}
 if(@(Compare-Object $required $actual -CaseSensitive).Count -ne 0){return 'FAIL'}
 if(@($Rows | Group-Object stage | Where-Object {$_.Count -ne 1}).Count -ne 0){return 'FAIL'}
 if(@($Rows | Where-Object {$_.status -cne 'PASS'}).Count -ne 0){return 'FAIL'}
 return 'PASS'
}
