/**
 * A sheet must keep every number under its own column name.
 *
 * Accounting, ad and billing programs print title lines above the column names, and they leave a box
 * empty when there is nothing to say. Both used to break the reading: the names were lost, and an empty
 * box vanished, so the numbers after it moved into the wrong month. An unpaid bill read as paid.
 * All names and figures here are made up.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "@e965/xlsx";
import { extract, renderTableResult } from "../ingest/extract.mjs";
import "../ingest/formats.mjs";
import { extract as cloudExtract } from "../worker/src/lib/gmail-shared/extract.mjs";

const csv = (rows) => Buffer.from(rows.map((row) => row.map((cell) => /[",]/.test(cell) ? `"${cell}"` : cell).join(",")).join("\n"));
const xlsx = (rows) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Report");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
};
const lines = (text) => text.split("\n");
const months = [["Example shop"], ["Profit and Loss by Month"], ["January - June, 2026"], [],
  [null, "Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026", "May 2026", "Jun 2026", "Total"],
  ["Income", 1000, 1100, 1200, 1300, 1400, 1500, 7500],
  ["Repairs", null, null, 300, null, 500, null, 800],
  ["Supplies", 10, 20, null, 40, 50, 60, 180]];

test("a profit report with title lines and empty months keeps every number in its own month", async () => {
  const got = await extract(xlsx(months), "profit and loss.xlsx");
  assert.ok(lines(got.text).includes("Repairs | Jan 2026: blank | Feb 2026: blank | Mar 2026: 300 | Apr 2026: blank | May 2026: 500 | Jun 2026: blank | Total: 800"), got.text);
  assert.ok(lines(got.text).includes("Supplies | Jan 2026: 10 | Feb 2026: 20 | Mar 2026: blank | Apr 2026: 40 | May 2026: 50 | Jun 2026: 60 | Total: 180"), got.text);
});

test("the title lines stay readable, each on its own line", async () => {
  const got = await extract(xlsx(months), "profit and loss.xlsx");
  assert.deepEqual(lines(got.text).slice(0, 4), ["Sheet: Report (profit and loss.xlsx)", "Example shop", "Profit and Loss by Month", "January - June, 2026"]);
});

test("a trial balance says for each account if the amount is debit or credit", async () => {
  const got = await extract(csv([["Example shop"], ["Trial Balance"], ["As of November 30, 2026"], ["", "Debit", "Credit"],
    ["Checking", "5000.00", ""], ["Loan", "", "3000.00"], ["Sales", "", "2000.00"]]), "trial balance.csv");
  assert.ok(lines(got.text).includes("Checking | Debit: 5000.00 | Credit: blank"), got.text);
  assert.ok(lines(got.text).includes("Loan | Debit: blank | Credit: 3000.00"), got.text);
});

test("an unpaid bill does not read as paid when a column is called Invoice #", async () => {
  const got = await extract(csv([["Vendor", "Invoice #", "Bill date", "Billed", "Paid", "Open"],
    ["Example vendor A", "1042", "2026-11-03", "420.00", "420.00", ""], ["Example vendor B", "1043", "2026-11-04", "310.00", "", "310.00"]]), "bills.csv");
  assert.deepEqual(lines(got.text).slice(1), [
    "Vendor: Example vendor A | Invoice #: 1042 | Bill date: 2026-11-03 | Billed: 420.00 | Paid: 420.00 | Open: blank",
    "Vendor: Example vendor B | Invoice #: 1043 | Bill date: 2026-11-04 | Billed: 310.00 | Paid: blank | Open: 310.00"]);
});

test("an ad report with title lines keeps its column names", async () => {
  const got = await extract(csv([["Campaign report"], ["November 1, 2026 - November 30, 2026"], ["Campaign", "Clicks", "Impr.", "CTR", "Avg. CPC", "Cost", "Phone calls"],
    ["Example store - spring offer", "812", "20,145", "4.03%", "1.53", "1,240.50", "61"]]), "ads.csv");
  assert.equal(lines(got.text)[3], "Campaign: Example store - spring offer | Clicks: 812 | Impr.: 20,145 | CTR: 4.03% | Avg. CPC: 1.53 | Cost: 1,240.50 | Phone calls: 61");
});

test("two years side by side stay two years", () => {
  const compared = renderTableResult([["Example shop"], ["Profit and Loss"], ["", "Jan - Nov, 2026", "Jan - Nov, 2025", "% Change"], ["Rent", "100", "90", "11.1%"], ["Repairs", "", "40", ""]]);
  assert.equal(lines(compared.text).at(-1), "Repairs | Jan - Nov, 2026: blank | Jan - Nov, 2025: 40 | % Change: blank");
  const years = renderTableResult([["", "2025", "2026"], ["Rent", "100", ""], ["Repairs", "", "40"]]);
  assert.deepEqual(lines(years.text), ["Rent | 2025: 100 | 2026: blank", "Repairs | 2025: blank | 2026: 40"]);
});

test("an overdue report keeps how late each amount is", () => {
  const got = renderTableResult([["Example shop"], ["A/P Aging Summary"], ["As of November 30, 2026"], ["", "Current", "1 - 30", "31 - 60", "61 - 90", "91 and over", "Total"],
    ["Example vendor A", "420.00", "", "", "", "", "420.00"], ["Example vendor B", "", "", "310.00", "", "", "310.00"]]);
  assert.equal(lines(got.text).at(-1), "Example vendor B | Current: blank | 1 - 30: blank | 31 - 60: 310.00 | 61 - 90: blank | 91 and over: blank | Total: 310.00");
});

test("two rows of names become one name, in a short and in a long report", () => {
  const top = [["Example shop"], ["Budget vs. Actuals"], ["", "Jan 2026", "", "Feb 2026", ""], ["", "Actual", "Budget", "Actual", "Budget"]];
  const rows = [["Rent", "100", "90", "", ""], ["Repairs", "", "40", "7", ""], ["Pay", "500", "480", "20", "25"], ["Ads", "20", "25", "", "5"], ["Supplies", "30", "", "", "30"], ["Food", "1", "2", "3", "4"]];
  for (const count of [2, 3, 6]) {
    const got = lines(renderTableResult([...top, ...rows.slice(0, count)]).text);
    assert.equal(got.length, count + 2);
    assert.ok(got.includes("Repairs | Jan 2026 Actual: blank | Jan 2026 Budget: 40 | Feb 2026 Actual: 7 | Feb 2026 Budget: blank"), got.join("\n"));
  }
});

test("a store or class name with a sign in it is still a column name above numbers", () => {
  for (const [first, second] of [["North & South", "East"], ["Store #1", "Store #2"], ["Jan '26", "Feb '26"]]) {
    const got = renderTableResult([["Example shop"], ["Profit and Loss"], ["", first, second, "Total"], ["Rent", "100", "", "100"], ["Repairs", "", "40", "40"]]);
    assert.equal(lines(got.text).at(-1), `Repairs | ${first}: blank | ${second}: 40 | Total: 40`);
  }
  const plain = renderTableResult([["Store", "Rent & CAM", "Pay"], ["Example store", "100", "200"], ["Example shop", "", "50"]]);
  assert.equal(lines(plain.text).at(-1), "Store: Example shop | Rent & CAM: blank | Pay: 50");
});

test("a zero printed as a dash does not hide years as names", () => {
  const got = renderTableResult([["Example shop"], ["", "2025", "2026"], ["Rent", "100", "-"], ["Repairs", "-", "40"]]);
  assert.equal(lines(got.text).at(-1), "Repairs | 2025: - | 2026: 40");
});

test("a bank file with a small summary on top keeps the names of the list below it", async () => {
  const got = await extract(csv([["Description", "", "Summary Amt."], ["Beginning balance as of 01/01/2026", "", "1,000.00"], ["Total credits", "", "50.00"], ["Total debits", "", "-25.00"],
    ["Ending balance as of 11/30/2026", "", "1,025.00"], [""], ["Date", "Description", "Amount", "Running Bal."], ["01/02/2026", "Beginning balance as of 01/01/2026", "", "1,000.00"],
    ["01/03/2026", "Coffee", "-25.00", "975.00"], ["01/04/2026", "Deposit", "50.00", "1,025.00"]]), "bank.csv");
  assert.ok(lines(got.text).includes("Total debits | (1 empty) | -25.00"), got.text);
  assert.ok(lines(got.text).includes("Date: 01/03/2026 | Description: Coffee | Amount: -25.00 | Running Bal.: 975.00"), got.text);
});

test("amounts that look like years under a title stay amounts", () => {
  const got = renderTableResult([["Example shop"], ["Rent", "2000", "2015"], ["Pay", "950", "100"], ["Ads", "20", "25"]]);
  assert.deepEqual(lines(got.text), ["Example shop", "Rent | 2000 | 2015", "Pay | 950 | 100", "Ads | 20 | 25"]);
  const years = renderTableResult([["Example shop"], ["Account", "2025", "2026"], ["Rent", "100", ""], ["Pay", "", "40"]]);
  assert.equal(lines(years.text).at(-1), "Account: Pay | 2025: blank | 2026: 40");
});

test("negative amounts in accounting style and a column called # still count as a table", () => {
  const got = renderTableResult([["Example shop"], ["Transactions"], ["Date", "Type", "#", "Amount"], ["11/03/2026", "Bill", "1042", "($45.67)"], ["11/04/2026", "Bill", "", "($12.00)"]]);
  assert.equal(lines(got.text).at(-1), "Date: 11/04/2026 | Type: Bill | #: blank | Amount: ($12.00)");
});

test("an email reader's note beside a rounded number does not hide the column names", () => {
  const exact = (n) => `${n} [exact underlying number; currency marker $; rounded or masked display omitted]`;
  const got = renderTableResult([["Example shop"], ["", "Jan 2026", "Feb 2026"], ["Rent", exact(100.4), ""], ["Repairs", "", exact(40.2)]]);
  assert.equal(lines(got.text).at(-1), `Repairs | Jan 2026: blank | Feb 2026: ${exact(40.2)}`);
});

test("when no names can be found, an empty box stays visible and numbers keep their place", () => {
  const got = renderTableResult([["2026-01-01", "Coffee", "5.00", ""], ["2026-01-02", "Deposit", "", "900.00"], ["2026-01-03", "Rent", "", "", "", "70.00"]]);
  assert.deepEqual(lines(got.text), ["2026-01-01 | Coffee | 5.00", "2026-01-02 | Deposit | (1 empty) | 900.00", "2026-01-03 | Rent | (3 empty) | 70.00"]);
});

test("a list without names keeps its first row as data", () => {
  for (const rows of [
    [["2026-01-01", "Coffee", "5.00"], ["2026-01-02", "Bread", "3.00"]],
    [["Account 1234"], ["01/05/2026", "Coffee", "5.00"], ["01/06/2026", "Bread", "3.00"]],
    [["Account 1234"], ["01/05/2026", "5.00"], ["01/06/2026", "3.00"]],
    [["Supplier A & Co", "Order #1042", "5.00"], ["Supplier B", "Order #1043", "3.00"]],
    [["", "01/05/2026", "Deposit", "2000"], ["", "01/06/2026", "Rent", "950"]],
    [["", "Deposit", "2000"], ["", "Rent", "950"]],
  ]) assert.equal(lines(renderTableResult(rows).text).length, rows.length, JSON.stringify(rows));
});

test("a small form under a title is not taken for a table", () => {
  const got = renderTableResult([["Invoice summary"], ["Vendor", "Example vendor A"], ["Amount", "420"], ["Date", "2026-01-01"]]);
  assert.deepEqual(lines(got.text), ["Invoice summary", "Vendor | Example vendor A", "Amount | 420", "Date | 2026-01-01"]);
  const note = renderTableResult([["Invoice summary"], ["Vendor", "Example vendor A", "approved"], ["Amount", "420", ""], ["Date", "2026-01-01", ""]]);
  assert.ok(lines(note.text).includes("Amount | 420"), note.text);
});

test("all named fields appear, while text alone stays unchanged", () => {
  assert.equal(renderTableResult([["Account", "Debit", "Credit"], ["Checking", "5000.00", ""], ["Loan", "", "3000.00"]], { label: "Table: a.csv" }).text,
    "Table: a.csv\nAccount: Checking | Debit: 5000.00 | Credit: blank\nAccount: Loan | Debit: blank | Credit: 3000.00");
  assert.equal(renderTableResult([["Name", "City"], ["Row A", "Alpha"], ["Row B", "Beta"]]).text, "Name | City\nRow A | Alpha\nRow B | Beta");
});

test("the row limit still counts only the rows that were left out", () => {
  const got = renderTableResult([["Example shop"], ["", "Debit", "Credit"], ...Array.from({ length: 5003 }, (_, i) => [`Account ${i}`, String(i), ""])]);
  assert.equal(got.omittedRows, 3);
  assert.match(got.note, /3 further rows were not indexed/);
});

test("a sheet attached to an email is read the same way in the cloud", async () => {
  const bytes = csv([["Example shop"], ["Trial Balance"], ["", "Debit", "Credit"], ["Loan", "", "3000.00"]]);
  assert.equal((await cloudExtract(bytes, "trial balance.csv")).text, (await extract(bytes, "trial balance.csv")).text);
  assert.match((await cloudExtract(bytes, "trial balance.csv")).text, /^Loan \| Debit: blank \| Credit: 3000\.00$/m);
});

test("a titled two-column report keeps its heading and blank ending", () => {
  for (const title of ["Store", "R&D", "Owner's unit", "Owner’s unit"]) {
    const rows = [["Quarterly report"], [title, "Net sales"], ["East", "73"], ["West"]];
    assert.equal(renderTableResult(rows).text,
      `Quarterly report\n${title}: East | Net sales: 73\n${title}: West | Net sales: blank`);
  }
});

test("missing costs are explicit, including sparse cells, without losing prices or zero", () => {
  const rows = [["Price list"], ["Item", "Unit cost", "Price"], ["A", , "39"], ["B", "0", "49"], ["C", "", ""]];
  assert.equal(renderTableResult(rows).text,
    "Price list\nItem: A | Unit cost: blank | Price: 39\nItem: B | Unit cost: 0 | Price: 49\nItem: C | Unit cost: blank | Price: blank");
});

test("a titled two-column list of amounts keeps the first transaction", () => {
  const rows = [["Expenses"], ["Supplies", "42.50"], ["Repairs", "87.30"]];
  assert.equal(renderTableResult(rows).text, "Expenses\nSupplies | 42.50\nRepairs | 87.30");
});
