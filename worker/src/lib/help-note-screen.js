// Shared with the CLI help sender. Keep screening identical at both boundaries.
const CREDENTIAL_INDICATOR = /(?:password|passcode|\bPIN\b|secret|sign[ -]?in code|recovery code|authorization|bearer|credential|(?:api|admin|access|private)[ _-]?key|token)/iu;

export function safeText(text) {
  const original = text.normalize("NFKC");
  // Check labels before exempting real calendar dates from the long-number
  // screen. Only the screening view changes, never the approved note.
  if (/\b(?:tax[ -]?(?:id|identification)|social security|ssn|account number|routing number)\b|\b(?:balance|account|routing|iban|swift|amount|usd|cad|eur|gbp)\s*(?:[:#=-]|\d)/iu.test(original)) return false;
  const normalized = original.replace(/\p{N}(?:[\s().,_+-]*\p{N})*/gu, (value, at) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
    const before = original.slice(0, at);
    if (/[^\s("'“‘]$/u.test(before) || /^[^\s).,!?;:'"”’]/u.test(original.slice(at + value.length))) return value;
    const prefix = before.replace(/[_-]/gu, ' ');
    if (/\b(?:(?:card|account|acct|routing) (?:number|no|id)|last (?:four|4)|ending in|iban|swift)\b[^\n]{0,30}$/iu.test(prefix)) return value;
    if (/\b(?:card|account|acct|routing|amount|balance|USD|EUR|GBP|CAD|AUD)\b[^\n]{0,30}$/iu.test(prefix) &&
        !/\b(?:on|since|from|until|before|after|as of|to)\s+$/iu.test(prefix)) return value;
    const stamp = Date.parse(value);
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? "D".repeat(value.length) : value;
  });
  // The word alone is ordinary prose. Keep amounts and number words private.
  if (/\bbalance\b/iu.test(original) &&
      /\p{N}|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|thousand|million|billion|dollars?|cents?)\b/iu.test(normalized)) return false;
  return !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(normalized.replace(/\n/g, "")) &&
    !CREDENTIAL_INDICATOR.test(normalized) &&
    !/[\p{L}\p{N}_+/=-]{24,}|\p{N}(?:[ ._\-()]*\p{N}){6}|\p{Sc}|\b\d+[.,]\d{2}\b/u.test(normalized) &&
    !/\d\s*(?:dollars|usd|cad|eur|gbp)\b/iu.test(original) &&
    !/[@\\/]|(?:[a-z0-9-]+\.)+[a-z]{2,}\b|\b(?:https?|mailto|file|www)\s*:/iu.test(normalized);
}

export function validReply(value) {
  if (typeof value !== "string" || value.length > 254 || !/^[\x21-\x7e]+$/u.test(value)) return false;
  const local = value.split("@")[0];
  return local.length <= 64 && !CREDENTIAL_INDICATOR.test(local) &&
    /^[A-Za-z0-9!#$%&'*+\/=?^_{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/u.test(value) &&
    !/\d(?:[._+-]*\d){6}/u.test(value);
}
