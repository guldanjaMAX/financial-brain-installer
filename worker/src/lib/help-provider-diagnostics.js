import catalog from "./help-provider-codes.js";

const providerCodes = new Map(Object.entries(catalog).map(([name, codes]) => [name, new Set(codes)]));
export const providerHelpCodes = provider => [...(providerCodes.get(provider) ?? [])];

export function helpProviderForSource(kind) {
  switch (kind) {
    case "drive": case "gmail": case "email": case "calendar": return "google";
    case "microsoft": case "outlook": return "microsoft";
    case "quickbooks": return "quickbooks";
    case "plaid": case "simplefin": return kind;
    default: return null;
  }
}

export function providerHelpCode(provider, value) {
  const literal = Number.isInteger(value) ? String(value) : value;
  return providerCodes.get(provider)?.has(literal) ? literal : undefined;
}

// Provider text can echo arbitrary owner data, even with no identifying
// punctuation. Keep exact reviewed, data-free messages; omit anything else.
const messages = new Map([
  ["plaid", new Set([
    "the login details of this item have changed (credentials, MFA, or required user action) and a user login is required to update this information.",
    "the login details of this item have changed (credentials, MFA, or required user action) and a user login is required to update this information",
    "The institution is not responding.",
    "The institution is down.",
    "The Item requires user login.",
  ])],
  ["google", new Set(["Token has been expired or revoked.", "Bad Request", "Invalid Credentials", "Rate Limit Exceeded",
    "User Rate Limit Exceeded", "Insufficient Permission", "Request had insufficient authentication scopes.",
    "The service is currently unavailable."])],
  ["microsoft", new Set(["Access is denied. Check credentials and try again.",
    "The request is throttled.", "The mailbox is either inactive, soft-deleted, or is hosted on-premise."])],
  ["quickbooks", new Set(["Authentication failed", "Authorization failed", "Service unavailable"])],
  ["simplefin", new Set(["Access denied", "Too many requests"])],
  ["cloudflare", new Set(["Internal Server Error", "Too Many Requests"])],
  ["anthropic", new Set(["Overloaded", "Internal server error", "Rate limit exceeded"])],
]);

export function providerHelpMessage(provider, value) {
  return typeof value === "string" && value.length <= 512 && messages.get(provider)?.has(value) ? value : undefined;
}

export function helpProviderReceipt(provider, value) {
  const code = providerHelpCode(provider, value?.code);
  const message = providerHelpMessage(provider, value?.message);
  return code || message ? { code, message } : undefined;
}

export function parseStoredHelpProvider(provider, value) {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  try { return helpProviderReceipt(provider, JSON.parse(value)?.help_provider); }
  catch { return undefined; }
}
