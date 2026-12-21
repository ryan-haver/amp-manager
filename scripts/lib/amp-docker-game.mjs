// The one-manager test is deliberately separate from the unlicensed suite.
// The manager gets its own scoped client over the Docker transport. Nothing
// here accepts a host, an existing manager ID, or a console command.
import { createHash } from 'node:crypto';
import { normalizeAppState } from '@amp-manager/amp-client';
import { exerciseFiles, validateManagerModule } from './amp-lab.mjs';
import { configureGame, installGame } from './amp-lab-game.mjs';
import { runWorld } from './amp-lab-world.mjs';
import { checkMinecraftSpec, eventually, minecraftOperations, requireProof as check, version } from './amp-docker-proof.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

async function launchGame(options) {
  const { result, source, item } = options;
  await configureGame(options);
  check(result.whitelisted && result.configured, 'configuration');
  await installGame(options);
  check(result.installed && result.configurationRetained && result.jar?.fingerprint, 'installation');
  // Same-run inputs only. No stored reports, game paths or checksums from a
  // different lab can authorize a launch.
  source.package = result.jar;
  source.version = result.gameVersion;
  source.gameProof.install = digest([item.id, source.package, source.version]);
  const boot = {};
  await runWorld({ ...options, exercise: 'boot', result: boot, acceptEula: true });
  check(boot.agreementAccepted && boot.gameStopped && boot.worldVerified && boot.scoreRead && boot.flushed, 'boot');
  const reload = {};
  await runWorld({ ...options, exercise: 'reload', result: reload, acceptEula: false });
  check(reload.gameStopped && reload.worldVerified && reload.scoreReloaded && reload.restarted
    && reload.scoreAfterRestart, 'reload');
  result.worldRestored = true;
}

export async function manageGame({ item, call, manager, running, acceptEula }) {
  const endpoint = manager(item.id);
  check(endpoint.getApiUrl() === 'http://127.0.0.1:8080' && !endpoint.getSessionId(), 'manager-origin');
  // ADS may announce a running manager before it will serve module metadata.
  // Only the anonymous readiness read may be retried.
  await eventually(async () => {
    await running();
    let info;
    try { info = await endpoint.readPublic('Core/GetModuleInfo'); }
    catch (e) {
      check(!e.statusCode || [502, 503, 504].includes(e.statusCode), 'manager-metadata');
      return false;
    }
    if (!info || !Object.hasOwn(info, 'ModuleName') || !Object.hasOwn(info, 'AMPVersion')) return false;
    if (info.ModuleName) validateManagerModule(info, item);
    return true;
  }, 90, 1000);
  await running();
  const { Result: token } = await call('ADSModule/ManageInstance', { InstanceId: item.id });
  check(typeof token === 'string' && token.length > 0 && token.length <= 4096
    && !/[\s\p{Cc}]/u.test(token), 'manager-authorization');
  const methods = new Set();
  const local = async (method, parameters = {}, verify) => {
    check(minecraftOperations.includes(method) && endpoint.getSessionId(), 'manager-scope');
    const value = await endpoint.executeOperation(method, parameters, undefined, '2026-12-13');
    if (verify) await verify(value);
    methods.add(method);
    return value;
  };
  const result = {};
  const stopped = async () => {
    await running();
    const state = await local('Core/GetStatus');
    check(normalizeAppState(state.State ?? state.AppState ?? state.state ?? state.appState) === 'Stopped', 'game-active');
  };
  const idle = async () => {
    await stopped();
    check(!(await local('Core/GetTasks')).length && !Object.keys(await local('Core/GetUserList')).length, 'game-busy');
  };
  let parameters;
  try {
    await endpoint.api.Core.Login({ username: 'LabOwner', password: '', token, rememberMe: false });
    methods.add('Core/Login');
    const info = await local('Core/GetModuleInfo');
    validateManagerModule(info, item);
    check((info.InstanceId ?? info.InstanceID) === item.id && info.AMPVersion === version, 'manager-identity');
    parameters = checkMinecraftSpec(await local('Core/GetAPISpec'));
    await eventually(async () => {
      await stopped();
      check(!Object.keys(await local('Core/GetUserList')).length, 'game-busy');
      return !(await local('Core/GetTasks')).length;
    }, 120, 500);
    const note = () => {};
    await exerciseFiles(item, local, stopped, result, note);
    check(result.restored, 'file-restore');
    if (acceptEula === true) {
      const source = { sourceSHA256: digest([item.id, item.name, version]), gameProof: {} };
      await launchGame({ item, local, stopped, result, note, source });
    }
    await idle();
  } finally {
    if (endpoint.getSessionId()) {
      await local('Core/Logout');
      check(!endpoint.getSessionId(), 'manager-logout');
    }
  }
  return { scope: 'docker-minecraft', version, parameters, declared: minecraftOperations.length,
    methods: [...methods].sort(), fileRestored: true, worldReloaded: result.worldRestored === true, loggedOut: true };
}
