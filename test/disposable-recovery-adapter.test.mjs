// The disposable recovery campaign, taken from the recovery adapter test so that each has its own result. The campaign
// is tied to one reviewed release and fails until it is reviewed for the shipped one. That must not hide the ordinary
// recovery checks, which run in cloudflare-recovery-adapter.test.mjs.
if (process.platform === "win32") {
  console.log("SKIP  the disposable recovery campaign: Windows refuses it, and the adapter test proves that refusal");
} else {
  process.env.BRAIN_RECOVERY_DISPOSABLE_TEST_ONLY = "1";
  await import("./cloudflare-recovery-adapter.test.mjs");
}
