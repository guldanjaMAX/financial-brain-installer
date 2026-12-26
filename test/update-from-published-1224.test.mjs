// An update must not load anything twice. The published 0.4.80 saved the progress of these made-up owners itself
// (test/helpers/published-owner-1224.mjs). This build goes on from there: it asks for what is new and for what
// was still open, and for nothing that 0.4.80 had already read, scanned or sent.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { driveDay, folderDay, gmailDay, mailArrives, mails, program, published } from "./helpers/published-owner-1224.mjs";

const build = await program(fileURLToPath(new URL("..", import.meta.url))), owners = published();
const saved = owner => Object.keys(owner.state.done).map(key => key.slice(key.indexOf(":") + 1));
const base = id => id.split("#")[0];
const once = (list, what) => assert.deepEqual([...list].sort(), [...new Set(list)].sort(), `${what} once`);

test("Gmail, everything loaded: only new mail is read", async () => {
  const owner = owners.gmail_finished;
  assert.equal(saved(owner).length, 14);
  for (let day = 0; day < 3; day++) {
    const fresh = mails(2, 100 + day * 2);
    if (day) for (const mail of fresh) mailArrives(owner, { ...mail, ms: owner.clock - 60_000 });
    const asked = await gmailDay(build, owner), expected = day ? fresh.map(mail => mail.id).sort() : [];
    // A mail with a file is opened a second time for the file.
    assert.deepEqual([...new Set(asked.mails)].sort(), expected, `day ${day}`);
    assert.deepEqual(asked.files.map(base), fresh.filter(mail => day && mail.files.length).map(mail => mail.id));
    assert.deepEqual([...new Set(asked.sent.map(base))].sort(), expected);
    once(asked.sent, "every mail and file was sent");
  }
  assert.equal(saved(owner).length, 18);
});

test("Gmail, stopped in the first load: the walk goes on and reads no saved mail again", async () => {
  const owner = owners.gmail_loading, before = saved(owner), read = [], files = [], sent = [];
  const withFile = new Set(owner.mails.filter(mail => mail.files.length).map(mail => mail.id));
  assert.ok(before.length > 0 && before.length < 14);
  for (let day = 0; day < 4; day++) { const asked = await gmailDay(build, owner); read.push(...asked.mails); files.push(...asked.files); sent.push(...asked.sent); }
  assert.deepEqual([...read, ...sent.map(base)].filter(id => before.includes(id)), []);
  once(read.filter(id => !withFile.has(id)), "every open mail was read");
  once(files, "every file was read"); once(sent, "every mail and file was sent");
  assert.equal(files.length, [...withFile].filter(id => !before.includes(id)).length);
  assert.equal(saved(owner).length, 14);
});

for (const [name, key, total] of [["no skip list", "drive", 13], ["a skip list", "drive_skip_list", 12]]) {
  test(`Google Drive with ${name}, everything loaded: only new files are downloaded`, async () => {
    const owner = owners[`${key}_finished`];
    assert.equal(saved(owner).length, total);
    for (let day = 0; day < 3; day++) {
      const added = day ? [`later${day}`] : [], asked = await driveDay(build, owner, { added });
      assert.deepEqual(asked, { files: added, scans: [], sent: added }, `day ${day}`);
    }
    assert.equal(saved(owner).length, total + 2);
  });

  test(`Google Drive with ${name}, stopped in the first load: no saved file is downloaded again`, async () => {
    const owner = owners[`${key}_loading`], before = saved(owner), files = [], scans = [];
    assert.ok(before.length > 0 && before.length < total);
    for (let day = 0; day < 4; day++) { const asked = await driveDay(build, owner); files.push(...asked.files); scans.push(...asked.scans); }
    assert.deepEqual(files.filter(id => before.includes(id)), []);
    // The torn document gets its usual three tries.
    once(files.filter(id => id !== "torn0"), "every open file was read"); once(scans, "every photo was scanned");
    assert.equal(files.includes("text3"), key === "drive" && !before.includes("text3"));
    assert.equal(saved(owner).length, total);
  });
}

test("A folder on the computer: no letter is sent again and no photo is scanned again", async () => {
  const owner = owners.folder_finished;
  assert.equal(saved(owner).length, 4);
  for (const added of [[], ["later.txt"]]) assert.deepEqual(await folderDay(build, owner, { added }), { scans: [], sent: added });
  assert.equal(saved(owner).length, 5);
});
