// One set of counts for both live workflows. Only fixed error labels and method declarations enter the report.
import { AmpApiError, AMP_OPERATIONS, AMP_CONTROLLER_OPERATIONS, AMP_CONTROLLER_REVISIONS,
  AMP_MINECRAFT_OPERATIONS, AMP_MINECRAFT_REVISIONS, ampOperationInfo } from '@amp-manager/amp-client';
import { nativePolicy } from '../../packages/mcp-server/dist/native-policy.js';
import { compareAmpContracts } from './amp-contracts.mjs';
import { AmpInputError, loginParameters, withManagedLogin } from './amp-sign-in.mjs';

const bundled = AMP_OPERATIONS.filter(name => ampOperationInfo(name).source === 'bundled');
const controller28 = AMP_CONTROLLER_OPERATIONS;
const revised = new Set(AMP_CONTROLLER_REVISIONS);
const defaultReads = bundled.filter(name => nativePolicy(name).access === 'read');
const metadata = ['Core/GetModuleInfo', 'Core/GetAPISpec'];
const createOperations = new Set(['ADSModule/CreateInstance', 'ADSModule/CreateInstanceFromSpec']);
const loginFailureLabel = /^(?:login-[a-z-]{1,48}|additional-factor-required|account-(?:update-required|unavailable))$/;
export const invalid = code => { throw new AmpInputError(code); };

export function failureCode(error) {
  if (error instanceof AmpInputError) return error.message;
  if (error instanceof AmpApiError && error.endpoint === 'Core/Login') {
    // Only return fixed labels. Provider messages never enter AmpApiError.
    const label = error.details?.loginFailure;
    if (typeof label === 'string' && loginFailureLabel.test(label)) return label;
    if (error.statusCode === 429) return 'login-rate-limited';
    if (error.statusCode === 200) return 'unexpected-login-response';
  }
  if (error instanceof AmpApiError && error.endpoint === 'AnalyticsPlugin/GetUserDetails') {
    const prefix = 'Invalid Object response on AnalyticsPlugin/GetUserDetails';
    if (error.message === prefix + ' (null payload)') return 'analytics-null-payload';
    if (error.message === prefix + ' (empty body)') return 'analytics-empty-body';
    if (error.message === 'AMP operation failed on AnalyticsPlugin/GetUserDetails') return 'analytics-declined';
    if (error.message.startsWith('Invalid JSON response on AnalyticsPlugin/GetUserDetails')) return 'analytics-non-json';
  }
  if (error instanceof AmpApiError && createOperations.has(error.endpoint)) {
    const label = error.details?.creationFailure;
    if (typeof label === 'string' && /^creation-[a-z-]{1,48}$/.test(label)) return label;
    if (/invalid json/i.test(error.message)) return 'creation-response-unconfirmed';
  }
  if (error instanceof AmpApiError) return error.statusCode >= 400 ? 'http-' + error.statusCode : 'amp-response-rejected';
  return 'transport-or-contract-error';
}

export function createEvidence() {
  const report = { success: false, checks: [], catalogs: {} };
  const matchedBundled = new Set();
  const visible = new Set();
  const scopeMethods = new Map();
  const incompatible = new Set();
  let controllerAccount;

  async function check(scope, operation, action, verify) {
    const row = { scope, operation, ok: false };
    report.checks.push(row);
    try {
      let value = await action();
      if (verify) {
        // ADS can return success before the host actually creates or starts
        // the manager. Keep acknowledgments out of successful execution counts.
        row.acknowledged = true;
        row.confirmed = false;
        value = await verify(value);
        row.confirmed = true;
      }
      row.ok = true;
      return value;
    } catch (error) {
      row.failure = failureCode(error);
      if (!row.acknowledged && (createOperations.has(operation) || operation === 'Core/Login') &&
          error instanceof AmpApiError && Number.isInteger(error.statusCode) && error.statusCode >= 100 && error.statusCode <= 599) {
        row.httpStatus = error.statusCode;
      }
      throw error;
    }
  }
  function digest(spec, signatures, scope, moduleName) {
    const { declared, matched, declaredParameters, matchedParameters, missing, changed, differences, overrides, additional } = compareAmpContracts(spec);
    const hidden = bundled.filter(name => additional.includes(name)).length;
    const unmatched = new Set([...missing, ...changed, ...additional]);
    const local = new Set();
    for (const [group, methods] of Object.entries(spec)) {
      for (const method of Object.keys(methods)) {
        local.add(group + '/' + method);
        visible.add(group + '/' + method);
      }
    }
    scopeMethods.set(scope, local);
    for (const operation of [...missing, ...changed]) incompatible.add(operation);
    for (const operation of bundled) if (!unmatched.has(operation)) matchedBundled.add(operation);
    const result = { visible: declared, matched, declaredParameters, matchedParameters,
      bundledVisible: bundled.length - hidden, bundledTotal: bundled.length, missing, changed, differences, overrides };
    if (scope === 'controller') {
      // Shared method names can also match the older signature. Never count
      // those as an exact 2.8.0.8 match or fill gaps from a child catalog.
      result.controller28 = {
        visible: controller28.filter(name => !additional.includes(name)).length,
        matched: controller28.filter(name => !unmatched.has(name)
          && (!revised.has(name) || overrides[name] === '2026-12-12')).length,
        total: controller28.length,
      };
    } else if (/^minecraft(?:module)?$/i.test(moduleName)) {
      result.minecraft28 = {
        visible: AMP_MINECRAFT_OPERATIONS.filter(name => local.has(name)).length,
        matched: AMP_MINECRAFT_OPERATIONS.filter(name => !unmatched.has(name)
          && (!AMP_MINECRAFT_REVISIONS.includes(name) || overrides[name] === '2026-12-13')).length,
        total: AMP_MINECRAFT_OPERATIONS.length,
      };
    }
    if (signatures) {
      result.signatures = {};
      for (const name of [...missing, ...changed]) {
        const [group, method] = name.split('/');
        const entry = spec[group][method];
        const type = value => /^[\w<>,\[\] ]{1,120}$/.test(value) ? value : 'unknown';
        result.signatures[name] = [type(entry.ReturnTypeName), entry.Parameters.map(field =>
          [field.Name, type(field.TypeName), field.Optional]), entry.IsComplexType];
      }
    }
    return result;
  }
  function version(info) {
    if (typeof info?.AMPVersion === 'string') return info.AMPVersion.match(/\b\d+\.\d+(?:\.\d+){0,2}\b/)?.[0];
  }
  async function signIn(client, flags, scope = 'controller') {
    const parameters = await loginParameters(flags);
    await check(scope, 'Core/Login', () => client.api.Core.Login(parameters));
    if (scope === 'controller') controllerAccount = parameters.username;
  }

  function withManager(client, scope, id, run) {
    return withManagedLogin(client, controllerAccount, id, run, scope, check);
  }

  async function catalog(client, flags, scope, instanceId, verifyModule) {
    const read = name => flags.public ? client.readPublic(name) : client.executeOperation(name, {}, instanceId);
    const info = await check(scope, metadata[0], async () => {
      const value = await read(metadata[0]);
      if (!Object.hasOwn(value, 'AMPVersion') || !Object.hasOwn(value, 'ModuleName')) invalid('invalid-module-info');
      verifyModule?.(value);
      return value;
    });
    const spec = await check(scope, metadata[1], async () => {
      const spec = await read(metadata[1]);
      if (!spec?.Core?.GetAPISpec?.Parameters) invalid('invalid-method-catalog');
      report.catalogs[scope] = { ...digest(spec, flags.signatures, scope, info.ModuleName), version: version(info) };
      return spec;
    });
    const summary = report.catalogs[scope];
    if (scope === 'controller' && report.requireFullCatalog && summary.version === '2.8.0.8'
        && summary.controller28.matched !== controller28.length) invalid('incomplete-controller-catalog');
    if (report.requireFullCatalog && summary.version === '2.8.0.10' && summary.minecraft28
        && summary.minecraft28.matched !== AMP_MINECRAFT_OPERATIONS.length) invalid('incomplete-minecraft-catalog');
    // Lab execution must check this controller before its first write, even
    // on another AMP version. A manager catalog cannot fill a controller gap.
    if (scope === 'controller' && report.requireFullCatalog && ['preview', 'execute'].includes(report.mode)
        && (summary.bundledVisible !== bundled.length || summary.changed.some(name => bundled.includes(name)))) {
      invalid('incomplete-bundled-catalog');
    }
    return spec;
  }

  function finish() {
    const completed = new Set(report.checks.filter(row => row.ok).map(row => row.operation));
    const controllerCompleted = new Set(report.checks.filter(row => row.ok && row.scope === 'controller').map(row => row.operation));
    report.executed = completed.size;
    const logins = report.checks.filter(row => row.operation === 'Core/Login');
    const sessions = logins.map(login => {
      const logout = report.checks.find(row => row.operation === 'Core/Logout' && row.scope === login.scope);
      return { scope: login.scope, signedIn: login.ok,
        logout: !login.ok ? 'not-applicable' : logout?.ok ? 'confirmed' : logout ? 'failed' : 'unconfirmed' };
    });
    if (sessions.length) report.authentication = sessions[0];
    if (sessions.length > 1) report.managerAuthentication = sessions.slice(1);
    // A signature can vary by module. A cross-catalog match requires every visible variant to match.
    report.coverage = { bundledMatched: matchedBundled.size, bundledTotal: bundled.length,
      visibleDistinct: visible.size, matchedEverywhere: visible.size - incompatible.size };
    // Keep each manager separate. A successful method on one manager cannot
    // fill a gap on another. Login can succeed without appearing in a catalog.
    const byScope = {};
    for (const scope of new Set(report.checks.map(row => row.scope))) {
      const rows = report.checks.filter(row => row.scope === scope);
      const done = new Set(rows.filter(row => row.ok).map(row => row.operation));
      const methods = scopeMethods.get(scope);
      byScope[scope] = {
        succeeded: done.size,
        visibleSucceeded: methods ? [...done].filter(name => methods.has(name)).length : null,
        visibleTotal: methods?.size ?? null,
        skipped: rows.filter(row => row.skipped).length,
        failed: rows.filter(row => row.ok === false).length,
      };
    }
    report.execution = {
      byScope,
      bundledSucceeded: bundled.filter(name => completed.has(name)).length, bundledTotal: bundled.length,
      ...(report.catalogs.controller && {
        controllerSucceeded: controller28.filter(name => controllerCompleted.has(name)).length,
        controllerTotal: controller28.length,
        controllerDefaultReadsSucceeded: defaultReads.filter(name => controllerCompleted.has(name)).length,
      }),
      defaultReadsSucceeded: defaultReads.filter(name => completed.has(name)).length, defaultReadsTotal: defaultReads.length,
      skipped: report.checks.filter(row => row.skipped).length,
      failed: report.checks.filter(row => row.ok === false).length,
    };
    return report;
  }

  function passed() {
    if (report.requireFullCatalog && matchedBundled.size !== bundled.length) invalid('incomplete-bundled-catalog');
    if (report.requireDefaultReads && finish().execution.controllerDefaultReadsSucceeded !== defaultReads.length) invalid('incomplete-default-reads');
    return report.checks.every(row => row.ok || row.skipped)
      && Object.values(report.catalogs).every(item => item.visible === item.matched);
  }

  return { report, check, signIn, withManager, catalog, passed, finish };
}
