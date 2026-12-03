import assert from "node:assert/strict";
import { realpathSync, writeSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { restrictWindowsFileToCurrentUser as restrictFile, restrictWindowsDirectoryToCurrentUser as restrictDirectory } from "../../operations/current-user-file.mjs";

function restrict(path, options = {}, directory = false) {
  const home = process.env.BRAIN_TEST_USER_ROOT;
  assert.ok(home, "support ACL fixture needs a scratch user root");
  // Compare physical paths so Windows short and long temp-directory aliases
  // select the same fixture, without widening the permitted directory.
  // The scratch user root holds both the private journal and the owner-chosen
  // export file; anything outside it is refused.
  const root = realpathSync(home);
  const target = realpathSync(path);
  const suffix = relative(root, target);
  assert.ok(suffix && !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`),
    "support ACL fixture refused a path outside its scratch runtime");
  return (directory ? restrictDirectory : restrictFile)(path, {
    ...options,
    username: "fixture-user",
    environment: { SystemRoot: "C:\\Windows" },
    runAcl(_command, args) {
      assert.equal(args[0], path);
      assert.deepEqual(args.slice(1), ["/inheritance:r", "/grant:r", `fixture-user:${directory ? "(OI)(CI)F" : "F"}`]);
      // stderr keeps exact stdout comparisons (previews, exports) byte-for-byte.
      writeSync(2, "TEST_SUPPORT_ACL_REACHED\n");
      return { status: process.env.BRAIN_TEST_SUPPORT_ACL_FAIL === "1" ? 1 : 0 };
    },
  });
}

export const restrictWindowsFileToCurrentUser = (path, options) => restrict(path, options);
export const restrictWindowsDirectoryToCurrentUser = (path, options) => restrict(path, options, true);
export function ensureWindowsBrainDirectoryAccess() {}
