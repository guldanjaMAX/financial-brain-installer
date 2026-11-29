export const REPAIR_IN_FLIGHT_ENV = "BRAIN_REPAIR_IN_FLIGHT";
let activeRepair;
let forbiddenError;

export function assertNotInRepair(entryName) {
  if (activeRepair === undefined && process.env[REPAIR_IN_FLIGHT_ENV] === undefined) return;
  const error = Object.assign(new Error(`REPAIR_FORBIDDEN_PATH: ${entryName}`), {
    code: "REPAIR_FORBIDDEN_PATH",
  });
  if (activeRepair !== undefined) forbiddenError = error;
  throw error;
}

export function enterRepair(repairId) {
  assertNotInRepair("repair");
  activeRepair = repairId;
  process.env[REPAIR_IN_FLIGHT_ENV] = repairId;
}

export function assertRepairStayedWithinGuard() {
  if (forbiddenError) throw forbiddenError;
}

export function leaveRepair() {
  activeRepair = undefined;
  forbiddenError = undefined;
  delete process.env[REPAIR_IN_FLIGHT_ENV];
}
