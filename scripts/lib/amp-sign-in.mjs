import { AmpClient } from '../../packages/amp-client/dist/index.js';
import { readHiddenLine } from './secret-prompt.mjs';

// Only fixed messages from this class may be printed in diagnostic reports.
export class AmpInputError extends Error {}

export const loginSwitches = ['prompt', 'two-factor', 'service-login', 'prompt-service-login'];
export const usesLoginSwitch = flags => flags['managed-login'] || loginSwitches.some(name => flags[name]);
export function validateLoginMode(flags) {
  const service = flags['service-login'] || flags['prompt-service-login'];
  if ((service && (flags.prompt || flags['two-factor'] || process.env.AMP_PASSWORD))
      || (flags['prompt-service-login'] && (flags['service-login'] || process.env.AMP_SERVICE_LOGIN_TOKEN))) {
    throw new AmpInputError('choose-one-login-method');
  }
}

export function temporaryClient(timeoutMs) {
  const raw = process.env.AMP_API_URL;
  // A pasted multiline PowerShell string can include indentation. Never
  // normalize it into a potentially different controller before login.
  if (raw && /[\r\n]/.test(raw)) throw new AmpInputError('controller-url-must-be-one-line');
  if (!raw || !URL.canParse(raw)) throw new AmpInputError('missing-or-invalid-controller-url');
  const url = new URL(raw);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  // URL.search and URL.hash both hide a trailing delimiter with no value.
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password
      || /[\\\s?#]/.test(raw) || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new AmpInputError('require-verified-https-or-loopback');
  }
  // Only the temporary session belongs to this client. It cannot reuse the login inputs on expiry.
  return new AmpClient({ baseUrl: url.href, timeoutMs });
}

async function hidden(label) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new AmpInputError('interactive-terminal-required');
  try { return await readHiddenLine(label); }
  catch { throw new AmpInputError('input-cancelled'); }
}

export async function loginParameters(flags) {
  validateLoginMode(flags);
  const username = process.env.AMP_USERNAME;
  if (flags['prompt-service-login']) {
    // The copied service login carries its own account name. Keep both parts
    // local to this request and never guess between credentials after a refusal.
    const input = await hidden('AMP service login username:token (hidden)> ');
    const pair = /^([^\s:\p{Cc}]+):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.exec(input);
    if (!pair) throw new AmpInputError('invalid-service-login');
    if (username && pair[1] !== username) throw new AmpInputError('service-login-username-mismatch');
    return { username: pair[1], password: '', token: pair[2], rememberMe: false };
  }
  if (!username?.trim()) throw new AmpInputError('missing-username');
  if (flags['service-login']) {
    const token = process.env.AMP_SERVICE_LOGIN_TOKEN;
    if (!token?.trim()) throw new AmpInputError('missing-service-login-token');
    return { username, password: '', token, rememberMe: false };
  }
  const password = flags.prompt ? await hidden('AMP password (hidden)> ') : process.env.AMP_PASSWORD;
  if (!password) throw new AmpInputError('missing-password');
  const token = flags['two-factor'] ? (await hidden('AMP one-time code (hidden)> ')).replaceAll(' ', '') : '';
  if (flags['two-factor'] && !/^(?:\d{6}|\d{8})$/.test(token)) throw new AmpInputError('invalid-one-time-code');
  return { username, password, token, rememberMe: false };
}

export function hasAmpSettings(flags) {
  validateLoginMode(flags);
  if (flags['prompt-service-login']) return Boolean(process.env.AMP_API_URL);
  if (!flags.live && !flags.execute && !usesLoginSwitch(flags) && process.env.AMP_SERVICE_LOGIN_TOKEN) {
    // An offline doctor validates the MCP launcher's settings without signing in.
    try {
      new AmpClient({ baseUrl: process.env.AMP_API_URL, username: process.env.AMP_USERNAME,
        password: process.env.AMP_PASSWORD, serviceLoginToken: process.env.AMP_SERVICE_LOGIN_TOKEN });
      return true;
    } catch { return false; }
  }
  const supplied = flags['service-login'] ? process.env.AMP_SERVICE_LOGIN_TOKEN?.trim() : flags.prompt || process.env.AMP_PASSWORD;
  return Boolean(process.env.AMP_API_URL && process.env.AMP_USERNAME?.trim() && supplied);
}

const isManagerId = id => typeof id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);

// Use a new, single-manager client. Only the short-lived ADS authorization
// goes to the nested login, never the operator's password or service token.
export async function withManagedLogin(client, username, id, run, scope = 'profile', observe) {
  if (!username || !client.getSessionId() || !isManagerId(id) || scope === 'controller') {
    throw new AmpInputError('invalid-managed-target');
  }
  const check = observe ?? ((_scope, _operation, action) => action());
  const manager = new AmpClient({ baseUrl: client.getApiUrl(), managedInstanceId: id });
  async function login() {
    const token = await check('controller', 'ADSModule/ManageInstance', async () => {
      const { Result } = await client.api.ADSModule.ManageInstance({ InstanceId: id });
      if (typeof Result !== 'string' || !Result.trim() || Result.length > 4096 || /[\s\p{Cc}]/u.test(Result)) {
        throw new AmpInputError('invalid-instance-authorization');
      }
      return Result;
    });
    await check(scope, 'Core/Login', () => manager.api.Core.Login({ username, password: '', token, rememberMe: false }));
  }
  try { await login(); }
  catch (error) {
    if (observe) throw error;
    throw new AmpInputError('manager-login-failed');
  }
  try { return await run(manager); }
  finally {
    if (manager.getSessionId()) {
      try { await check(scope, 'Core/Logout', () => manager.api.Core.Logout()); }
      catch {
        // Evidence records the failure separately. A completed recovery must
        // never be replayed because a later sign-out was unconfirmed.
        if (!observe) console.error('AMP manager logout could not be confirmed. Check the temporary session in AMP.');
      }
    }
  }
}

async function verifiedProfileManager(client, id, username, run) {
  const moduleName = value => typeof value === 'string' ? value.toLowerCase().replace(/module$/, '') : '';
  const targets = await client.api.ADSModule.GetInstances();
  if (!Array.isArray(targets)) throw new AmpInputError('expected-one-running-manager');
  const matches = targets.flatMap(target =>
    target?.AvailableInstances ?? target?.Instances ?? [target]).filter(row => [row?.InstanceID, row?.InstanceId]
      .some(value => typeof value === 'string' && value.toLowerCase() === id.toLowerCase()));
  const [row] = matches;
  const sameId = value => value == null || (typeof value === 'string' && value.toLowerCase() === id.toLowerCase());
  if (matches.length !== 1 || !sameId(row.InstanceID) || !sameId(row.InstanceId) || row.Running !== true
      || !moduleName(row.Module) || moduleName(row.Module) === 'ads') throw new AmpInputError('expected-one-running-manager');
  return withManagedLogin(client, username, id, async manager => {
    const info = await manager.api.Core.GetModuleInfo();
    if (!info || !sameId(info.InstanceID) || !sameId(info.InstanceId) || moduleName(info.ModuleName) !== moduleName(row.Module)) {
      throw new AmpInputError('unexpected-instance-module');
    }
    return run(manager);
  });
}

export async function withProfileClient(flags, run, instanceId) {
  if (flags['managed-login'] && !isManagerId(instanceId)) throw new AmpInputError('managed-login-requires-profile-guid');
  // Unattended profiles sign in lazily. Close any active session in either mode.
  const explicit = usesLoginSwitch(flags);
  const client = explicit ? temporaryClient() : new AmpClient({
    baseUrl: process.env.AMP_API_URL, username: process.env.AMP_USERNAME, password: process.env.AMP_PASSWORD,
  });
  try {
    if (explicit) {
      const parameters = await loginParameters(flags);
      try { await client.api.Core.Login(parameters); }
      catch { throw new AmpInputError('temporary-login-failed'); }
      if (flags['managed-login']) return await verifiedProfileManager(client, instanceId, parameters.username, run);
    }
    return await run(client);
  } finally {
    if (client.getSessionId()) {
      try { await client.api.Core.Logout(); }
      // Never turn successful restoration into an instruction to retry the drill.
      catch { console.error('AMP logout could not be confirmed. Check the temporary session in AMP.'); }
    }
  }
}
