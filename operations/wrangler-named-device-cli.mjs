import { runNamedDeviceLogin } from "./wrangler-named-device.mjs";

const [profile, ...args] = process.argv.slice(2);
try {
  await runNamedDeviceLogin(profile, args);
} catch {
  process.exitCode = 1;
}
