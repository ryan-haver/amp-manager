// A fresh, single-node ADS fixture only. Never merge these observations into
// a recorded home-lab batch even when the method declarations are identical.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

const reference = JSON.parse(readFileSync(new URL('../../packages/amp-client/spec/2.8.0.8-controller.json', import.meta.url)));
const minecraft = JSON.parse(readFileSync(new URL('../../packages/amp-client/spec/2.8.0.10-minecraft.json', import.meta.url)));
const methodNames = contract => Object.entries(contract).flatMap(([group, methods]) =>
  Object.keys(methods).map(name => group + '/' + name)).sort();
export const operations = methodNames(reference);
export const minecraftOperations = methodNames(minecraft);
export const fingerprint = createHash('sha256').update(JSON.stringify(reference)).digest('hex');
export const version = '2.8.0.10';
export const guid = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
export const object = value => value && typeof value === 'object' && !Array.isArray(value);
export const populated = value => object(value) && Object.keys(value).length > 0;
export const requireProof = (ok, reason = 'postcondition') => {
  if (!ok) throw new ProofError(reason);
};
class ProofError extends Error {}
export async function eventually(sample, attempts = 60, interval = 250) {
  for (let index = 0; index < attempts; index++) {
    const observed = await sample();
    if (observed) return observed;
    if (index + 1 < attempts) await pause(interval);
  }
  throw new ProofError('timeout');
}

// Check the entire wire declaration, including optional parameters and enum
// values. Ignore display strings, permissions descriptions and help text.
export const checkSpec = spec => checkDeclarations(spec, reference, operations);
export const checkMinecraftSpec = spec => checkDeclarations(spec, minecraft, minecraftOperations);
function checkDeclarations(spec, contract, names) {
  requireProof(isDeepStrictEqual(methodNames(spec), names), 'catalog');
  let count = 0;
  for (const name of names) {
    const [group, method] = name.split('/');
    const { ReturnTypeName, IsComplexType, Parameters } = spec[group][method];
    const args = Parameters.map(({ Name, TypeName, Optional, ParamEnumValues }) => ({
      Name, TypeName, Optional, ...(populated(ParamEnumValues) ? { ParamEnumValues } : {}),
    }));
    requireProof(isDeepStrictEqual(contract[group][method], { ReturnTypeName, IsComplexType, Parameters: args }), 'declaration');
    count += args.length;
  }
  return count;
}

export function checkInventory(info, rows) {
  requireProof(info.ModuleName === 'ADSModule' && info.AMPVersion === version && guid(info.InstanceId), 'controller');
  const [group] = rows;
  const instance = group?.AvailableInstances?.[0];
  requireProof(rows.length === 1 && group.IsRemote === false && group.CreatesInContainers === false
    && group.InstanceId === info.InstanceId && group.AvailableInstances?.length === 1
    && instance?.InstanceID === info.InstanceId && instance.InstanceName === 'ADS01'
    && instance.Module === 'ADS' && instance.Running === true && instance.IP === '127.0.0.1'
    && instance.Port === 8080 && instance.IsContainerInstance === false, 'unexpected-inventory');
  return instance;
}

const gaps = new Map([
  ['FileManagerPlugin/AppendFileChunk', 'append-unchanged'],
  ['WebhookPlugin/TriggerWebhookEvent', 'event-unobserved'],
]);
export function checkObservation(method, reason) {
  requireProof(gaps.has(method) && gaps.get(method) === reason, 'unknown-observation');
}

export function totals(groups) {
  const names = groups.flatMap(group => group.methods);
  requireProof(names.every(method => operations.includes(method)), 'unknown-method');
  const successful = [...new Set(names)].sort();
  return { declared: operations.length, succeeded: successful.length, successful,
    remaining: operations.filter(method => !successful.includes(method)) };
}

function uptime({ Uptime }) {
  requireProof(typeof Uptime === 'string' && /^\d+:\d\d:\d\d:\d\d$/.test(Uptime), 'uptime-format');
  const [days, hours, minutes, seconds] = Uptime.split(':').map(Number);
  requireProof(hours < 24 && minutes < 60 && seconds < 60, 'uptime-value');
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

// Each case commits its distinct methods only after the verifier and teardown
// both return. Responses, task IDs, app errors and input values stay in memory.
export async function exerciseController(client, cases, counts) {
  const groups = [];
  const report = { scope: 'docker-controller', version, specSha256: fingerprint, groups, unconfirmed: [] };
  let name = 'session', pending = new Set(), active, id;
  const call = async (method, args = {}, verify) => {
    requireProof(operations.includes(method), 'unknown-method');
    requireProof(client.getSessionId(), 'session-lost');
    active = method;
    const value = await client.executeOperation(method, args, undefined, '2026-12-12');
    if (verify) await verify(value);
    pending.add(method);
    return value;
  };
  const unconfirmed = (method, reason) => {
    checkObservation(method, reason);
    requireProof(pending.delete(method), 'unobserved-method');
    report.unconfirmed.push({ method, reason });
  };
  const reconnect = async () => {
    await call('Core/Logout');
    requireProof(!client.getSessionId(), 'session-active');
    active = 'Core/Login';
    await client.login();
    pending.add(active);
    await inventory();
  };
  const inventory = async () => {
    const info = await call('Core/GetModuleInfo');
    const row = checkInventory(info, await call('ADSModule/GetInstances'));
    requireProof(!id || id === row.InstanceID, 'controller-changed');
    id = row.InstanceID;
    return row;
  };
  const restart = async () => {
    const previous = uptime(await call('Core/GetStatus'));
    requireProof(previous >= 10 && !(await call('Core/GetTasks')).length, 'restart-busy');
    await inventory();
    // Restart invalidates the current session. Wait for a real transition,
    // then use a fresh login to establish identity, build and uptime.
    await call('Core/RestartAMP');
    let offline = false;
    await eventually(async () => {
      try {
        const info = await client.readPublic('Core/GetModuleInfo');
        return offline && info?.LocalLoginEnabled === true;
      } catch {
        offline = true;
        return false;
      }
    }, 180, 250);
    active = 'Core/Login';
    await client.login();
    pending.add(active);
    await inventory();
    const current = uptime(await call('Core/GetStatus'));
    requireProof(current < previous && current < 60, 'uptime-reset');
    requireProof(checkSpec(await call('Core/GetAPISpec')) === report.parameters, 'catalog-changed');
    const sessions = await call('Core/GetActiveAMPSessions');
    requireProof(sessions.length === 1 && sessions[0].Username === 'LabOwner', 'unexpected-session');
  };
  const commit = () => {
    requireProof(pending.size && !groups.some(g => g.name === name), 'invalid-case');
    groups.push({ name, methods: [...pending].sort() });
    pending = new Set();
  };
  try {
    requireProof(client.getApiUrl() === 'http://127.0.0.1:8080' && !client.getSessionId(), 'origin');
    active = 'Core/Login';
    await client.login();
    pending.add(active);
    const self = await inventory();
    report.parameters = checkSpec(await call('Core/GetAPISpec'));
    commit();
    for (const [label, check] of Object.entries(cases)) {
      name = label;
      await check({ call, self, inventory, unconfirmed, reconnect, counts, restart });
      commit();
    }
    name = 'restored';
    await inventory();
    commit();
  } catch (error) {
    report.failure = { group: name, method: active,
      kind: error instanceof ProofError ? error.message : 'request-failed' };
  } finally {
    if (client.getSessionId()) {
      try {
        await call('Core/Logout');
        requireProof(!client.getSessionId(), 'session-active');
        report.loggedOut = true;
      } catch { report.loggedOut = false; }
    }
  }
  if (report.loggedOut) groups.push({ name: 'logout', methods: ['Core/Logout'] });
  report.ok = !report.failure && report.loggedOut === true;
  return { ...report, ...totals(groups) };
}

// Pin the redacted case membership reviewed from two independent clean
// launches. A checksum detects changes to the record, it cannot attest to a
// server on its own. Regenerate only from matching, fully closed runs.
export function recordedDockerProof(record) {
  const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  requireProof(digest === '09d087ae345c69917cdc9c001c02eaa97e26eaaf734f651b5e93f716a2feca56'
    && record.ok && record.removed && record.loggedOut && record.verifiedRuns >= 2
    && record.specSha256 === fingerprint && record.version === version
    && record.scope === 'docker-controller', 'unrecognized-docker-record');
  const { successful, remaining } = totals(record.groups);
  for (const { method, reason } of record.unconfirmed) {
    checkObservation(method, reason);
    requireProof(remaining.includes(method), 'conflicting-method');
  }
  return { successful, declined: [], asOf: record.asOf, scope: record.scope,
    version: record.version, specSha256: record.specSha256 };
}
