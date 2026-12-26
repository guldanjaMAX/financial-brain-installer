import assert from "node:assert/strict";

// Each parenthesis starts a separate SQL scope. Ignore comments and quoted
// values so a data string cannot hide an operator or invent another term.
export function compoundTerms(sql) {
  const tokens = sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[();]|\b(?:UNION|INTERSECT|EXCEPT)\b/giu) || [];
  const scopes = [1];
  let maximum = 1;
  for (const token of tokens) {
    if (token === "(") scopes.push(1);
    else if (token === ")") scopes.pop();
    else if (token === ";") scopes[scopes.length - 1] = 1;
    else if (/^(?:UNION|INTERSECT|EXCEPT)$/iu.test(token)) {
      maximum = Math.max(maximum, ++scopes[scopes.length - 1]);
    }
  }
  return maximum;
}

export function assertD1CompoundLimit(sql) {
  assert.ok(compoundTerms(sql) <= 5, "D1 permits at most five compound SELECT terms");
}
