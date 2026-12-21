'use strict';

// Exercise the built staging CLI and real bot on loopback, with synthetic
// files and a minimal AMP lifecycle fixture. No caller settings are passed.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { withProtocolServer } = require('./protocol-smoke.cjs');

async function stage(bot, expected) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'amp-bot-fixture-'));
  const mods = path.join(root, 'mods'), save = path.join(root, 'save'), staging = path.join(root, 'staging');
  const archive = path.join(root, 'archive'), profiles = path.join(root, 'profiles.json');
  const report = path.join(root, 'result.json'), world = path.join(save, 'save.dat');
  const host = '127.0.0.1', calls = [];
  let state = 'Stopped';
  const control = http.createServer((request, response) => {
    request.resume();
    const method = request.url.split('/API/').at(-1);
    calls.push(method);
    let result = { Status: true };
    switch (method) {
      case 'Core/Login': result = { success: true, sessionID: 'loopback-fixture-session' }; break;
      case 'Core/Logout': break;
      case 'Core/Start': state = 'Ready'; fs.appendFileSync(world, '+boot'); break;
      case 'Core/GetStatus': result = { State: state, Running: state === 'Ready' }; break;
      case 'Core/Stop': state = 'Stopped'; break;
      default: result = { Status: false, Reason: 'Unexpected operation' };
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(result));
  });
  try {
    for (const folder of [mods, save, staging, archive, path.join(save, 'empty')]) fs.mkdirSync(folder);
    fs.writeFileSync(world, 'before');
    fs.writeFileSync(path.join(mods, 'original.jar'), 'original');
    fs.writeFileSync(path.join(staging, 'update.jar'), 'updated');
    control.listen(0, host);
    await once(control, 'listening');
    const port = control.address().port, apiUrl = 'http://' + host + ':' + port;
    fs.writeFileSync(profiles, JSON.stringify({ profiles: { fixture: {
      profileName: 'fixture', displayName: 'Fixture', gameFamily: 'generic-amp', enabled: true, purpose: 'staging',
      transport: 'local', amp: { instanceId: 'fixture', apiUrl }, healthProbe: { host, port, protocol: 'tcp' },
      paths: { localStagingMods: staging, remoteMods: mods, remoteSavePath: save, localBackupDir: archive },
    } } }));
    const env = { ...bot, AMP_API_URL: apiUrl, AMP_USERNAME: 'fixture', AMP_PASSWORD: 'loopback-fixture-password',
      AMP_PROFILES_PATH: profiles, AMP_STATE_DIR: path.join(root, 'state'), TEMP: root, TMP: root, TMPDIR: root };
    const result = await new Promise(resolve => execFile(process.execPath, [
      path.resolve(__dirname, '../scripts/acceptance.mjs'), '--profile', 'fixture', '--execute', '--bot', '--report', report,
    ], { env, windowsHide: true, timeout: 45000, encoding: 'utf8', maxBuffer: 65536 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
    assert.doesNotMatch(result.stdout + result.stderr, /loopback-fixture-(password|session)/);
    assert.equal(result.code, expected ? 0 : 1, result.stderr);
    const saved = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(JSON.parse(result.stdout), { ...saved, reportPath: report });
    assert.equal(saved.success, expected);
    assert.equal(saved.recoveryError, undefined);
    assert.deepEqual(saved.checks.map(check => [check.name, check.ok]), [
      ['initial-state', true], ['baseline-health', true], ['deploy', true],
      ['injected-failure', true], ['bot-spawn', expected], ['cleanup', true],
    ]);
    assert.equal(calls[0], 'Core/Login');
    assert.equal(calls.at(-1), 'Core/Logout');
    for (const method of ['Core/Login', 'Core/Logout']) assert.equal(calls.filter(call => call === method).length, 1);
    assert.equal(state, 'Stopped');
    assert.equal(fs.readFileSync(world, 'utf8'), 'before');
    assert.ok(fs.statSync(path.join(save, 'empty')).isDirectory());
    assert.deepEqual(fs.readdirSync(mods), ['original.jar']);
    assert.equal(fs.readFileSync(path.join(mods, 'original.jar'), 'utf8'), 'original');
  } finally {
    if (control.listening) {
      control.closeAllConnections();
      await new Promise(resolve => control.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  await withProtocolServer('health-first', bot => stage(bot, true));
  await withProtocolServer('health-only', bot => stage(bot, false));
  console.log('Staging passed spawn and rejection, rollback, single JSON report, entry restoration and AMP logout.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
