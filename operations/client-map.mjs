import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { REPORT_SOURCE_PREFIX } from "../worker/src/lib/monthly-report-contract.js";

export const MAX_REPORT_COMPANIES = 64;
export { REPORT_SOURCE_PREFIX };
export const QBD_CAPTURE_FILENAME = "quickbooks-vendor-closing.md";

export function reportCompanyBinding(folder, approvedPath) {
  const { company_id, client_id, category, printed_company } = folder.report_company;
  return createHash("sha256").update(JSON.stringify([
    folder.source, approvedPath, company_id, client_id, category, printed_company,
  ])).digest("hex");
}

function isStableId(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength && /^[a-z0-9][a-z0-9_-]*$/u.test(value);
}

function approvedAbsolutePath(value, pathApi) {
  return typeof value === "string" && value === value.trim() &&
    (pathApi !== win32 || /^[a-z]:[\\/]/iu.test(value)) &&
    pathApi.isAbsolute(value) && !value.split(pathApi === win32 ? /[\\/]/u : "/")
      .some((component) => component === "." || component === "..");
}

/** Validate the complete approved roster before resolving any individual source. */
export function validateReportCompanyMap(upload, folders, {
  platform = process.platform, pathApi = platform === "win32" ? win32 : posix,
  conflictsWithRoot, otherSources,
} = {}) {
  const companies = folders.filter((folder) => folder.report_company !== undefined);
  const root = upload?.report_root;
  if (root === undefined && companies.length === 0) return null;
  if (!approvedAbsolutePath(root, pathApi) || !pathApi.relative(pathApi.parse(root).root, root)) {
    throw new Error("report_root must name a dedicated absolute folder below the filesystem root");
  }
  if (companies.length > MAX_REPORT_COMPANIES) {
    throw new Error(`At most ${MAX_REPORT_COMPANIES} report companies can be mapped`);
  }
  if (otherSources.some((source) => source.trim().toLowerCase().startsWith(REPORT_SOURCE_PREFIX))) {
    throw new Error("another configured source uses the reserved QuickBooks report source prefix");
  }

  const companyIds = new Set();
  const printedCompanies = new Set();
  const clientCategories = new Map();
  for (const folder of folders) {
    const company = folder.report_company;
    if (company === undefined) {
      if (String(folder.source || "").trim().toLowerCase().startsWith(REPORT_SOURCE_PREFIX)) {
        throw new Error("a reserved QuickBooks report source is missing its company mapping");
      }
      if (folder.path && conflictsWithRoot(folder.path, root)) {
        throw new Error("an ordinary upload folder overlaps the dedicated QuickBooks report parent");
      }
      continue;
    }
    if (!company || typeof company !== "object" || Array.isArray(company) ||
        !isStableId(company.company_id, 64 - REPORT_SOURCE_PREFIX.length)) {
      throw new Error("a report mapping needs an exact lowercase company ID");
    }
    const { company_id, client_id, category, printed_company } = company;
    if (companyIds.has(company_id)) throw new Error("a company ID appears in multiple report mappings");
    companyIds.add(company_id);
    if (folder.feed !== true || folder.source !== `${REPORT_SOURCE_PREFIX}${company_id}`) {
      throw new Error("each company mapping requires its exact reserved report source and an append-only feed");
    }
    if (!isStableId(client_id, 64) || !["firm", "client", "personal"].includes(category)) {
      throw new Error("a report mapping needs an exact parent client ID and a firm, client, or personal category");
    }
    if (clientCategories.has(client_id) && clientCategories.get(client_id) !== category) {
      throw new Error("one parent client ID cannot belong to multiple report categories");
    }
    clientCategories.set(client_id, category);
    if (typeof printed_company !== "string" || !printed_company || printed_company.length > 256 ||
        printed_company !== printed_company.trim() || /[\p{Cc}\u2028\u2029]/u.test(printed_company)) {
      throw new Error("a report mapping needs one exact printed company header");
    }
    if (printedCompanies.has(printed_company)) {
      throw new Error("two report mappings have the same printed company header");
    }
    printedCompanies.add(printed_company);
    if (!approvedAbsolutePath(folder.path, pathApi) ||
        pathApi.relative(root, folder.path) === "" ||
        pathApi.relative(root, pathApi.dirname(pathApi.normalize(folder.path))) !== "") {
      throw new Error("each mapped company folder must be a direct child of the QuickBooks report parent");
    }
  }
  return { root, companies };
}
