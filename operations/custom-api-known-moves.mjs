import { createDecipheriv, createHash } from "node:crypto";

export const CUSTOM_API_KNOWN_MOVES = Object.freeze([
  Object.freeze({
    match: "1958d9dc84150321ad04c4731857ac5d1ee49125b99555079a72f84d190126fd",
    destination_match: "8d91c16d6d670438424098a9227d09d6dd7a7e8921def449d3db7338b508d2d6",
    sealed: "Izeg/ZpU8OodzyPHLlnQe30+m6zlR6Ja2ch64q2b1RVPcjN801CMMR/PeNW/XE4+xNvpszBziAXlreyxN8/lhA==",
    sales_row_key: Object.freeze(["store", "period", "revenue_stream"]),
  }),
]);

const digest = (value) => createHash("sha256").update(value).digest();
const trimPath = (path) => path.replace(/\/+$/, "");
const normalizedBase = (url) => (url.origin + trimPath(url.pathname)).toLowerCase();

export function openCustomApiKnownMove(baseUrl, table = CUSTOM_API_KNOWN_MOVES) {
  if (typeof baseUrl !== "string") return null;
  try {
    const previous = new URL(baseUrl.trim());
    const normalized = normalizedBase(previous);
    const match = digest("fb-moved-origin:match:" + normalized).toString("hex");
    const entry = table.find((candidate) => candidate.match === match);
    if (!entry) return null;

    // The install's existing address supplies the key. The package carries
    // neither address in plaintext and a modified payload cannot be applied.
    const sealed = Buffer.from(entry.sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", digest("fb-moved-origin:key:" + normalized), Buffer.alloc(12));
    decipher.setAuthTag(sealed.subarray(-16));
    const address = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8");
    const destination = new URL(address);
    if (destination.protocol !== "https:" ||
        trimPath(destination.pathname).toLowerCase() !== trimPath(previous.pathname).toLowerCase() ||
        destination.origin === previous.origin) {
      return null;
    }
    return { address, salesRowKey: entry.sales_row_key };
  } catch {
    return null;
  }
}

export function applyCustomApiKnownMove(source, table) {
  const move = openCustomApiKnownMove(source?.base_url, table);
  if (!move) return null;
  return withSalesRowKey({ ...source, base_url: move.address }, move.salesRowKey);
}

function withSalesRowKey(source, salesRowKey) {
  let changed = false;
  const endpoints = Array.isArray(source.endpoints) ? source.endpoints.map((endpoint) => {
    const key = endpoint?.row_key;
    if (endpoint?.name === "sales" && Array.isArray(key) &&
        key.length === 2 && key.includes("store") && key.includes("period")) {
      changed = true;
      return { ...endpoint, row_key: [...salesRowKey] };
    }
    return endpoint;
  }) : source.endpoints;
  return changed ? { ...source, endpoints } : source;
}

export function planCustomApiKnownMove(source, table = CUSTOM_API_KNOWN_MOVES) {
  const moved = applyCustomApiKnownMove(source, table);
  if (moved) return { source: moved, changed: true };
  if (typeof source?.base_url !== "string") return null;
  let url;
  try { url = new URL(source.base_url.trim()); } catch { return null; }
  const match = digest("fb-moved-origin:destination:" + normalizedBase(url)).toString("hex");
  const entry = table.find((candidate) => candidate.destination_match === match);
  if (!entry) return null;
  const repaired = withSalesRowKey(source, entry.sales_row_key);
  return { source: repaired, changed: repaired !== source };
}
