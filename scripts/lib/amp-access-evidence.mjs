import { isDeepStrictEqual } from 'node:util';

export const managerPermission = 'Core/CurrentSessionHasPermission';
const identity = ['ADSModule/GetInstances', 'ADSModule/GetInstance'];
const events = ['manager-permission-requested', 'manager-permission-verified'];

// A true reply alone does not bind the check to a disposable manager.
// Require a read-only controller trace and both fresh identity checks.
export function verifiedManagerAccess(report) {
  const row = report?.recheck, checks = report?.checks;
  if (!row || !['A', 'B'].includes(row.slot) || typeof row.sourceSHA256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sourceSHA256) ||
      report.mode !== 'execute' || report.success !== true || report.requireFullCatalog !== true ||
      report.failure !== undefined || report.reportError || report.pendingTasks !== 0 || report.managerAuthentication !== undefined ||
      !Array.isArray(checks) || checks.length < 13 || checks.length > 23) return false;
  if (!isDeepStrictEqual(row, { slot: row.slot, sourceSHA256: row.sourceSHA256, exercise: 'manageraccess',
    started: false, persisted: false, stopped: true, managerAccess: { bound: true, declared: true, permitted: true } })) return false;
  const expected = ['Core/Login', 'Core/GetModuleInfo', 'Core/GetAPISpec', ...identity,
    ...Array(checks.length - 12).fill('Core/GetTasks'), 'Core/GetPermissionsSpec', ...identity,
    managerPermission, ...identity, 'Core/Logout'];
  return isDeepStrictEqual(checks, expected.map(operation => ({ scope: 'controller', operation, ok: true,
    ...(operation === managerPermission && { acknowledged: true, confirmed: true }) })));
}

export function verifyAccessPair(read, source, review) {
  for (const slot of ['A', 'B']) {
    const { report, events: trace } = read('manageraccess-' + slot);
    if (!verifiedManagerAccess(report) || report.recheck.sourceSHA256 !== source.sourceSHA256 ||
        report.recheck.slot !== slot || !isDeepStrictEqual(trace.map(e => [e.slot, e.event]), events.map(e => [slot, e])) ||
        !review(report).successful.includes(managerPermission)) throw new Error('Expected matching access checks for both stopped managers.');
  }
  return 2;
}
