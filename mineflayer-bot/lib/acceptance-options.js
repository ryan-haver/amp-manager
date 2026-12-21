'use strict';

// This file has no game dependencies. The parent can validate the same settings
// as the bot before it starts the staging transaction.
function acceptanceOptions(env) {
  const auth = env.MC_AUTH;
  if (!['offline', 'microsoft'].includes(auth)) throw new Error('Set MC_AUTH explicitly to offline or microsoft.');
  const host = env.MC_SERVER_HOST, username = env.MC_BOT_USERNAME;
  if (!host || /[\s/\\]/.test(host) || !username?.trim()) throw new Error('Set MC_SERVER_HOST and MC_BOT_USERNAME.');
  const loader = env.MC_LOADER || 'vanilla';
  if (!['vanilla', 'forge-legacy'].includes(loader)) throw new Error('This bot supports vanilla and legacy Forge. Modern Forge and NeoForge require a matching modded client.');
  if (loader === 'forge-legacy' && !/^1\.(7|8|9|10|11|12)\.\d+$/.test(env.MC_VERSION || '')) throw new Error('Legacy Forge requires an explicit supported 1.7–1.12 version.');
  const rawPort = env.MC_SERVER_PORT ?? '25565', port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MC_SERVER_PORT.');
  return {
    loader,
    options: { host, port, username, auth, version: env.MC_VERSION || false,
      ...(env.MC_AUTH_CACHE ? { profilesFolder: env.MC_AUTH_CACHE } : {}) },
  };
}

// Use the installed Java edition data and Mineflayer's compatibility
// bounds. Several patch releases can use the same protocol number.
function supportsBotVersion(version, client, data) {
  if (typeof version !== 'string' || !version.trim()) return false;
  const oldest = client.oldestSupportedVersion, latest = client.latestSupportedVersion;
  if (!oldest || !latest) return false;
  try {
    const requested = data(version)?.version;
    const latestProtocol = data.versionsByMinecraftVersion.pc[latest]?.version;
    if (requested?.type !== 'pc' || !Number.isSafeInteger(requested.version) || !Number.isSafeInteger(latestProtocol)) return false;
    return !requested['<'](oldest) && (!requested['>'](latest) || requested.version === latestProtocol);
  } catch {
    return false;
  }
}

module.exports = { acceptanceOptions, supportsBotVersion };
