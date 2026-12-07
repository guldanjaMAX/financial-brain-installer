import { redactAll, sanitizeSensitiveLinks } from './secret-scan.js';

const FIELD = /^(?:ssn|social_security_number|taxpayer_id|passport_number|routing_number|routing|account_number|full_account|full_account_number|iban|date_of_birth|dob|password|secret|api_key|access_token|refresh_token|authorization|access_ciphertext|access_iv|private_key)$/i;
const REMOVED = '[redacted]';
const STRUCTURED_FIELDS=new Set(['ssn','socialsecuritynumber','taxpayerid','passportnumber','driverslicensenumber','nationalid',
  'routingnumber','routing','accountnumber','fullaccount','fullaccountnumber','cardnumber','iban','dateofbirth','dob',
  'password','secret','apikey','accesstoken','refreshtoken','authorization','accessciphertext','accessiv','privatekey']);

// Work on fields and spans, never discard the surrounding financial record.
// Amount cells, dates, currency, signs and last-four masks are not identifiers.
export function minimizeConnectorText(value) {
  let text = sanitizeSensitiveLinks(redactAll(value));
  text = text.replace(/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, REMOVED);
  text = text.replace(/\b(?:ssn|social[ _-]+security(?:[ _-]+number)?|taxpayer[ _-]+id)\s*[:#=]?\s*\d{3}[ -]?\d{2}[ -]?\d{4}\b/gi, REMOVED);
  text = text.replace(/\b(?:account(?:[ _-]+number|[ _-]+no\.?)|routing(?:[ _-]+number)?|iban)\s*[:#=]?\s*[A-Z]{0,2}\d(?:[\d -]{5,}\d)\b/gi, REMOVED);
  text = text.replace(/\b(?:date[ _-]+of[ _-]+birth|dob)\s*[:=]\s*\d{1,4}[-/]\d{1,2}[-/]\d{1,4}\b/gi, REMOVED);
  text = text.replace(/\b(?:passport|driver['’]?s?[ _-]+licen[cs]e|national[ _-]+id)\s*(?:number|no\.?|#)\s*[:=]?\s*[A-Z0-9-]{5,}\b/gi, REMOVED);
  return text;
}

export function minimizeConnectorValue(value, key = '', depth = 0) {
  if (depth > 30) return REMOVED;
  const field=key.replace(/[^a-z0-9]/gi,'').toLowerCase();
  if (FIELD.test(key) || STRUCTURED_FIELDS.has(field)) return value == null ? value : REMOVED;
  if (['mask','accountmask','account'].includes(field) && (typeof value==='string' || typeof value==='number')) {
    const digits=String(value).replace(/\D/g,'');
    if(digits.length>4)return digits.slice(-4);
  }
  if (typeof value === 'string') {
    // Nested JSON cells and MCP text envelopes have the same field contract.
    if (/^\s*[\[{]/.test(value)) {
      try { return JSON.stringify(minimizeConnectorValue(JSON.parse(value), '', depth + 1)); } catch { /* Ordinary source prose. */ }
    }
    return minimizeConnectorText(value);
  }
  if (Array.isArray(value)) return value.map(item => minimizeConnectorValue(item, '', depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name,item]) =>
    [minimizeConnectorText(name), minimizeConnectorValue(item, name, depth + 1)]));
  return value;
}
