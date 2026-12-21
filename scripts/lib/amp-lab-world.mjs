// Run only the installed official game on a validated disposable pair.
// No selectable targets, console commands, world names or custom packages.
import { checkInterval } from './amp-lab-interval.mjs';
import { scoreMarker as marker } from './amp-lab-score.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { normalizeAppState } from '@amp-manager/amp-client';
import { probeMinecraftSLP } from '@amp-manager/diagnostics';
import { gamePort, matchesJavaStatus, singleProperty } from './amp-lab-endpoint.mjs';
import { entry as filename, linked } from './amp-lab-storage.mjs';
import { invalid } from './amp-evidence.mjs';
import { confirmSleepClosed, sleepRestoredCopy, stopRestoredCopy, withEnabledSleep } from './amp-lab-exit.mjs';
import { verifyInstalledGame } from './amp-lab-game.mjs';

const fileOp = name => 'FileManagerPlugin/' + name;
const directory = row => row.IsDirectory ?? row.isDirectory;
const size = row => row.SizeBytes ?? row.sizeBytes ?? row.Size;

function entry(list, name, dir = false, optional = false) {
  const hits = list.filter(row => String(filename(row)).trim().toLowerCase() === name.toLowerCase());
  if (optional && !hits.length) return;
  const [row] = hits;
  if (hits.length !== 1 || filename(row) !== name || directory(row) !== dir || linked(row)) invalid('unexpected-game-file');
  return row;
}

async function read(local, row, path, limit = 128 * 1024) {
  const bytes = size(row);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) invalid('invalid-game-file-size');
  if (bytes === 0) return Buffer.alloc(0);
  const { Result } = await local(fileOp('ReadFileChunk'), { Filename: path, Offset: 0, ChunkSize: bytes });
  const content = Buffer.from(Result, 'base64');
  if (content.length !== bytes) invalid('incomplete-game-file');
  return content;
}

async function emptyLists(local, root) {
  for (const name of ['whitelist.json', 'ops.json']) {
    const row = entry(root, name, false, true);
    if (!row) continue;
    const text = (await read(local, row, name)).toString('utf8').trim();
    if (text && !/^\[\s*\]$/.test(text)) invalid('unexpected-game-users');
  }
}

function enabled(text, property) {
  return singleProperty(text, property) === 'true';
}

export async function readLaunchFiles(local, result) {
  const files = await local(fileOp('GetDirectoryListing'), { Dir: '' });
  await emptyLists(local, files);
  const settings = (await read(local, entry(files, 'server.properties'), 'server.properties')).toString('utf8');
  result.allowlistEnabled = enabled(settings, 'white-list');
  result.allowlistEnforced = enabled(settings, 'enforce-whitelist');
  result.onlineMode = enabled(settings, 'online-mode');
  if (!result.allowlistEnabled || !result.allowlistEnforced || !result.onlineMode) invalid('game-isolation-unconfirmed');
  const agreement = (await read(local, entry(files, 'eula.txt'), 'eula.txt')).toString('utf8');
  if (!enabled(agreement, 'eula')) invalid('game-agreement-unconfirmed');
  result.eulaFile = true;
  return gamePort(settings);
}

async function verifyWorld(local, result) {
  const root = await local(fileOp('GetDirectoryListing'), { Dir: '' });
  entry(root, 'world', true);
  const files = await local(fileOp('GetDirectoryListing'), { Dir: 'world' });
  const bytes = await read(local, entry(files, 'level.dat'), 'world/level.dat', 1024 * 1024);
  let level;
  try { level = gunzipSync(bytes, { maxOutputLength: 8 * 1024 * 1024 }); }
  catch { invalid('invalid-saved-world'); }
  if (level.length < 32 || level[0] !== 10) invalid('invalid-saved-world');
  result.worldBytes = bytes.length;
  result.worldVerified = true;
}

async function state(local) {
  const data = await local('Core/GetStatus');
  return normalizeAppState(data.State ?? data.AppState ?? data.state ?? data.appState);
}

async function updates(local, result) {
  const raw = await local('Core/GetUpdates');
  const entries = raw.ConsoleEntries ?? raw.entries ?? [];
  if (!Array.isArray(entries)) invalid('invalid-game-updates');
  const lines = entries.map(row => String(row.Contents ?? row.contents ?? '').replace(/§[a-z0-9]/gi, ''));
  result.consoleLines = (result.consoleLines ?? 0) + lines.length;
  const indicators = [
    ['javaCompatibility', /unsupportedclassversion|more recent version of the java runtime|requires java/i],
    ['outOfMemory', /outofmemory|could not reserve enough space|cannot allocate memory/i],
    ['portConflict', /failed to bind|address already in use/i],
    ['agreementNeeded', /need to agree to the eula|must accept the eula/i],
    ['serverReadyLine', /\bDone \([\d.]+s\)/i],
    ['worldPrepared', /preparing (?:level|spawn)|loaded \d+ spawn chunks/i],
  ];
  for (const [key, pattern] of indicators) if (lines.some(text => pattern.test(text))) result[key] = true;
  return lines;
}

async function noPlayers(local) {
  if (Object.keys(await local('Core/GetUserList')).length) invalid('unexpected-game-users');
}

async function confirmAgreement(options) {
  const { item, local, result, note, source } = options;
  async function agreed() {
    const files = await local(fileOp('GetDirectoryListing'), { Dir: '' });
    const file = entry(files, 'eula.txt', false, true);
    if (!file) return false;
    const text = (await read(local, file, 'eula.txt')).toString('utf8');
    return enabled(text, 'eula');
  }
  const existing = await agreed();
  if (source.previousAgreement) {
    if (!existing) invalid('game-agreement-changed');
    result.previousAgreement = source.previousAgreement;
    result.agreementRetained = true;
    note('agreement-reverified', item);
    return;
  }
  if (existing) invalid('unexpected-game-agreement');
  // AMP 2.8 can remain at AwaitingUserInput if a first start is requested
  // before acceptance. Confirm the file while the new game is still stopped.
  await options.stopped();
  note('agreement-requested', item);
  result.agreementRequested = true;
  await local('MinecraftModule/AcceptEULA', {}, async value => {
    if (value !== true) invalid('game-agreement-declined');
    if (!await agreed()) invalid('game-agreement-unconfirmed');
    result.agreementAccepted = true;
  });
  note('agreement-accepted', item);
}

export async function awaitReady(options, restart) {
  const { local, result } = options;
  const transitions = result[restart ? 'restartStates' : 'startStates'] = [];
  for (let n = 0; n < 300; n++) {
    const status = await state(local);
    if (transitions.at(-1) !== status && transitions.length < 64) transitions.push(status);
    await updates(local, result);
    if (status === 'AwaitingUserInput' && n >= 5) invalid('unexpected-game-prompt');
    if (status === 'Ready' && (!restart || transitions.some(t => t !== 'Ready'))) {
      await noPlayers(local);
      await readLaunchFiles(local, result);
      return;
    }
    if (status === 'Failed' || status === 'Suspended' || (status === 'Stopped' && n >= 20)) invalid('game-start-failed');
    await delay(2000);
  }
  invalid('game-start-timeout');
}

export async function stopGame(options) {
  const { local, item, note, result } = options;
  const initial = await state(local);
  if (initial === 'Stopped') return;
  await noPlayers(local);
  const confirm = async () => {
    for (let i = 0; i < 120; i++) {
      if (await state(local) === 'Stopped' && !(await local('Core/GetTasks')).length) {
        result.gameStopped = true;
        note('game-stopped', item);
        return;
      }
      await delay(1500);
    }
    invalid('game-stop-unconfirmed');
  };
  // A failure to record cleanup must not keep a game running or cause a
  // second shutdown request when the server is already stopping.
  try { note('game-stop-requested', item); } finally {
    if (initial === 'Stopping') await confirm();
    else await local('Core/Stop', {}, confirm);
  }
}

async function consoleCheck(options, message, matches) {
  const { local, result } = options;
  await noPlayers(local);
  if (await state(local) !== 'Ready') invalid('game-no-longer-ready');
  await updates(local, result);
  await local('Core/SendConsoleMessage', { message }, async () => {
    for (let i = 0; i < 40; i++) {
      const lines = await updates(local, result);
      if (lines.some(text => !text.includes(message) && matches(text))) return;
      if (i > 0 && i % 5 === 0 && await state(local) !== 'Ready') invalid('game-no-longer-ready');
      await delay(750);
    }
    invalid('game-command-unconfirmed');
  });
}

export async function checkScore(options) {
  const { objective, score } = marker(options);
  await consoleCheck(options, 'scoreboard players get AmpProbe ' + objective, line =>
    line.includes('AmpProbe') && line.includes(objective) && line.includes('has ' + score + ' '));
}

async function createMarker(options) {
  const { objective, score } = marker(options);
  const { item, note, result } = options;
  note('marker-requested', item);
  await consoleCheck(options, 'scoreboard objectives add ' + objective + ' dummy', line =>
    /created new objective/i.test(line) && line.includes(objective));
  result.objectiveCreated = true;
  await consoleCheck(options, 'scoreboard players set AmpProbe ' + objective + ' ' + score, line =>
    /\bset\b/i.test(line) && line.includes('AmpProbe') && line.includes(objective) && line.includes(score));
  result.scoreSet = true;
  await checkScore(options);
  result.scoreRead = true;
  note('marker-verified', item);
  await consoleCheck(options, 'save-all flush', line => /\bsaved the game\b/i.test(line));
  result.flushed = true;
  note('world-flushed', item);
}

export async function verifyStoppedWorld(options) {
  const { result, source, local } = options;
  if (!source.gameProof?.reload) invalid('invalid-game-evidence');
  result.gameProof = source.gameProof;
  await verifyInstalledGame(options);
  const port = await readLaunchFiles(local, result);
  await verifyWorld(local, result);
  await noPlayers(local);
  await options.stopped();
  result.existingWorld = true;
  return port;
}

async function protocolCheck(options, before) {
  const { item, note, result, source, local } = options;
  const port = await readLaunchFiles(local, result);
  const current = await options.gameEndpoint(port);
  if (!current || current.host !== before.host || current.port !== before.port || current.port !== port) invalid('game-endpoint-changed');
  await noPlayers(local);
  note('status-requested', item);
  const status = await probeMinecraftSLP(current.host, current.port, 3000);
  if (!status.online) invalid(/timed? ?out/i.test(status.error) ? 'game-status-timeout' : 'game-status-unavailable');
  if (!matchesJavaStatus(status, current, source.version)) invalid('game-status-mismatch');
  result.javaStatus = { protocol: status.details.protocol, maxPlayers: status.maxPlayers, playersOnline: status.playersOnline,
    versionVerified: true };
  note('status-verified', item);
}

async function restartWorld(options) {
  const { local, item, result, note } = options;
  await noPlayers(local);
  note('game-restart-requested', item);
  await local('Core/Restart', {}, () => awaitReady(options, true));
  result.restarted = true;
  note('game-restart-verified', item);
  await checkScore(options);
  result.scoreAfterRestart = true;
  note('restarted-marker-verified', item);
}

export async function runWorld(options) {
  const { exercise, local, item, result, note, source } = options;
  const first = exercise === 'boot';
  const protocol = exercise === 'protocol';
  let destination;
  const forced = exercise === 'forceexit';
  const sleep = exercise === 'sleepcycle';
  const scheduled = exercise === 'scorepulse';
  const playback = exercise === 'playback' || forced || sleep || scheduled;
  if ((forced || sleep || scheduled) && (!source.gameProof?.playback || !result.entryHeld || !result.extractedSave || !result.uploadVerified ||
      typeof options.verifyManager !== 'function')) invalid('unverified-restored-copy');
  if (playback && (!source.gameProof?.stageworld || !result.restoredWorldActive)) invalid('unconfirmed-restored-world');
  if (!first && exercise !== 'reload' && !protocol && !playback) invalid('invalid-game-exercise');
  if (first !== options.acceptEula) invalid('explicit-minecraft-agreement-required');
  result.gameProof = source.gameProof;
  const root = await verifyInstalledGame(options);
  await emptyLists(local, root);
  if (first && root.some(row => /^world(?:$|[_-])/i.test(filename(row)))) invalid('unexpected-existing-world');
  if (first) {
    await confirmAgreement(options);
  } else {
    const port = await readLaunchFiles(local, result);
    if (protocol || sleep) {
      if (!source.version || !source.gameProof.reload) invalid('game-version-unconfirmed');
      destination = await options.gameEndpoint(port);
      if (!destination || destination.port !== port || (sleep && result.portChecks?.[0] !== false)) invalid('game-endpoint-unconfirmed');
      result.endpointVerified = true;
      note('endpoint-verified', item);
    }
    await verifyWorld(local, result);
    result.existingWorld = true;
    delete result.worldVerified;
  }
  await noPlayers(local);
  await options.stopped();
  const launch = async () => {
    note('game-start-requested', item);
    try {
      await local('Core/Start', {}, () => awaitReady(options, false));
      result.gameReady = true;
      note('game-ready', item);
      if (first) {
        await createMarker(options);
      } else {
        if (scheduled) {
          const ready = async () => {
            await options.verifyManager();
            if (await state(local) !== 'Ready') invalid('game-no-longer-ready');
          };
          await checkInterval({ ...options, ready, updates: () => updates(local, result) });
        } else await checkScore(options);
        result.scoreReloaded = true;
        note('saved-marker-verified', item);
        if (forced) await stopRestoredCopy(options);
        else if (sleep) await sleepRestoredCopy(options, destination);
        else if (protocol) await protocolCheck(options, destination);
        else if (!playback) await restartWorld(options);
      }
    } finally {
      try { await stopGame(options); }
      finally {
        if (sleep && result.manualSleep?.owned) await confirmSleepClosed(options, destination);
      }
      if (result.gameStopped && result.gameReady) {
        await verifyWorld(local, result);
        note('saved-world-verified', item);
      }
    }
  };
  if (sleep) await withEnabledSleep(options, launch);
  else await launch();
  if (!result.gameStopped) invalid('game-stop-unconfirmed');
}

export async function inspectStartup(local) {
  const files = await local(fileOp('GetDirectoryListing'), { Dir: '' });
  const label = entry(files, 'eula.txt', false, true);
  const agreement = label ? (await read(local, label, 'eula.txt')).toString('utf8') : '';
  const config = entry(files, 'server.properties', false, true);
  const settings = config ? (await read(local, config, 'server.properties')).toString('utf8') : '';
  const reason = await local('MinecraftModule/GetFailureReason');
  const settingsRow = await local('Core/GetConfig', { node: 'MinecraftModule.Java.JavaVersion' });
  const version = settingsRow.EnumValues?.[settingsRow.CurrentValue];
  const runtime = typeof version === 'string' && /(?:java|jdk|jre|temurin|corretto|graalvm)\D{0,8}(\d{1,2})\b/i.exec(version);
  const state = { hasAgreementFile: Boolean(label), agreement: enabled(agreement, 'eula'), world: Boolean(entry(files, 'world', true, true)),
    properties: Boolean(settings), whitelist: enabled(settings, 'white-list'), enforcement: enabled(settings, 'enforce-whitelist'),
    agreementPending: /eula|end.user.license/i.test(reason), javaIssue: /jdk|jre|java|runtime/i.test(reason),
    addressIssue: /port|address|bind/i.test(reason), hasReason: Boolean(reason.trim()) };
  if (runtime) state.java = Number(runtime[1]);
  return state;
}
