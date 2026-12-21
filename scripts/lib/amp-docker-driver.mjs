// Isolated Docker Desktop only. No host mounts, published ports, shared
// controller URLs or reuse of existing containers, logins or service tokens.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { AmpClient } from '../../packages/amp-client/dist/index.js';

const image = 'ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391';
const label = 'io.amp-manager.amp-lab';
const origin = 'http://127.0.0.1:8080';
const desktop = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const source = name => readFileSync(new URL('./amp-docker-' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const ensure = condition => { if (!condition) throw new Error('docker-fixture-check'); };
const idPattern = /^[a-f0-9]{64}$/;

function docker(args) {
  const child = spawn('docker', ['--context', 'desktop-linux', ...args], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false,
  });
  child.stdin.on('error', () => {}); // The close event reports startup / pipe failure.
  child.done = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  return child;
}

async function command(args, input, capture = true) {
  const child = docker(args);
  let output = '';
  child.stdout.on('data', part => {
    if (capture && output.length <= 65536) output += part.toString();
  });
  child.stdin.end(input);
  ensure(await child.done && output.length <= 65536);
  return output.trim();
}

const execArgs = id => ['exec', '-i', '--user', 'amp', '--workdir', '/home/amp', '--env', 'HOME=/home/amp', id];
const pythonArgs = (id, file, ...extra) => [...execArgs(id), 'python3', '-I', '-u', '-c', source(file), ...extra];

async function channel(args) {
  const child = docker(args);
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  // Serialize the stream so simultaneous observers cannot consume another
  // request's response. Dropped calls never trigger a replay.
  let tail = Promise.resolve();
  const exchange = (line, signal) => {
    const work = tail.then(async () => {
      signal?.throwIfAborted();
      if (line) child.stdin.write(line + '\n');
      const row = await reader.next();
      ensure(!row.done);
      return row.value;
    });
    tail = work.catch(() => {});
    return work;
  };
  const close = async () => {
    child.stdin.end();
    ensure(await child.done);
  };
  try {
    ensure(await exchange() === 'ready');
    return { exchange, close };
  } catch {
    child.stdin.end();
    throw new Error('docker-channel');
  }
}

export function localFetch(exchange) {
  return async (url, options) => {
    ensure(typeof url === 'string' && url.startsWith(origin + '/API/') && options.method === 'POST'
      && options.redirect === 'error' && typeof options.body === 'string');
    const path = url.slice(origin.length);
    ensure(/^\/API\/(?:ADSModule\/Servers\/[a-f0-9-]{36}\/API\/)?\w+\/\w+$/i.test(path));
    const raw = await exchange(JSON.stringify([path, options.headers, options.body]), options.signal);
    ensure(raw !== 'failed');
    const [status, payload] = JSON.parse(raw);
    ensure(Number.isInteger(status) && (status >= 200 && status < 300 || status >= 400 && status < 600)
      && typeof payload === 'string' && payload.length <= 44739244);
    return new Response(status === 204 || status === 205 ? null : Buffer.from(payload, 'base64'),
      { status, headers: { 'content-type': 'application/json' } });
  };
}

export function verifyContainer(info, expected) {
  const { Id, Config, HostConfig: host, Mounts, NetworkSettings } = info;
  ensure(idPattern.test(expected.id) && Id === expected.id && Config.Labels?.[label] === expected.owner
    && info.Name === '/' + expected.name && Config.Image === image && Config.Hostname === 'amp-lab'
    && host.Privileged === false && host.NanoCpus === 1e9 && host.Memory === 2 ** 31
    && host.MemorySwap === host.Memory && host.PidsLimit === 512 && host.RestartPolicy.Name === 'no'
    && host.SecurityOpt.includes('no-new-privileges') && host.NetworkMode === expected.network
    && host.CapDrop?.includes('CAP_NET_RAW') && !host.CapAdd?.length && !host.Devices?.length
    && !host.Binds?.length && host.LogConfig.Type === 'none'
    && !host.PublishAllPorts && !Object.keys(host.PortBindings ?? {}).length
    && !Object.keys(NetworkSettings.Ports ?? {}).length && Mounts.length === 0);
}

async function boot(id, action, progress) {
  await command(['exec', '-i', id, 'bash', '-se'], source('install.sh'), false);
  progress('quick');
  const password = randomBytes(32).toString('hex') + 'Va!2';
  await command(pythonArgs(id, 'peer.py', 'quick'), password + '\n', false);
  progress('transport');
  const transport = await channel(pythonArgs(id, 'peer.py', 'transport'));
  try {
    progress('receivers');
    const signals = await channel(pythonArgs(id, 'receivers.py'));
    try {
      const fetchImpl = localFetch(transport.exchange);
      const client = new AmpClient({ baseUrl: origin, fetchImpl, username: 'LabOwner',
        password, timeoutMs: 70000, sessionTransport: 'bearer' });
      const counts = async () => {
        const row = JSON.parse(await signals.exchange('counts'));
        ensure(['file', 'mail', 'event', 'catalog'].every(key => Number.isSafeInteger(row[key]) && row[key] >= 0));
        return row;
      };
      // The manager must use this exact stdio link. A client using global
      // fetch here would send requests to an unrelated Windows loopback port.
      const manager = managedInstanceId => new AmpClient({ baseUrl: origin, fetchImpl,
        managedInstanceId, timeoutMs: 70000, sessionTransport: 'bearer' });
      const installJava = () => command(['exec', '--env', 'DEBIAN_FRONTEND=noninteractive', id,
        'apt-get', '-o', 'Acquire::Retries=2', '-o', 'Acquire::http::Timeout=30',
        'install', '-y', '-qq', '--no-install-recommends', 'openjdk-25-jre-headless'], undefined, false);
      return await action({ client, counts, manager, installJava });
    } finally { await signals.close(); }
  } finally { await transport.close(); }
}

// Random IDs and one-use labels are both checked before touching a resource.
// If Docker cannot verify custody, leave it for review instead of guessing.
export async function runLocalLab(action, run = command, start = boot) {
  const owner = randomBytes(16).toString('hex'), name = 'mm-amp-lab-' + owner.slice(0, 12);
  const network = name + '-net';
  const tag = label + '=' + owner;
  const state = { name, network, owner };
  const inspect = async () => {
    const [info] = JSON.parse(await run(['container', 'inspect', state.id]));
    verifyContainer(info, state);
    return info.State;
  };
  const inspectNetwork = async () => {
    const [info] = JSON.parse(await run(['network', 'inspect', state.networkId]));
    ensure(info.Id === state.networkId && info.Name === network && info.Labels?.[label] === owner
      && info.Driver === 'bridge');
    return Object.keys(info.Containers ?? {});
  };
  const result = { name, phase: 'desktop', removed: false };
  try {
    ensure(await run(['context', 'inspect', 'desktop-linux', '--format', '{{.Endpoints.docker.Host}}']) === desktop);
    ensure(await run(['info', '--format', '{{.Name}} {{.OSType}} {{.Architecture}}']) === 'docker-desktop linux x86_64');
    ensure(!await run(['ps', '--all', '--filter', 'label=' + label, '--format', '{{.ID}}']));
    result.phase = 'network';
    const networkId = await run(['network', 'create', '--label', tag, '--driver', 'bridge', network]);
    ensure(idPattern.test(networkId));
    state.networkId = networkId;
    ensure(!(await inspectNetwork()).length);
    result.phase = 'create';
    const id = await run(['create', '--init', '--restart=no', '--name', name, '--hostname', 'amp-lab',
      '--network', network, '--label', tag, '--cpus=1', '--memory=2g', '--memory-swap=2g', '--pids-limit=512',
      '--security-opt=no-new-privileges', '--cap-drop=NET_RAW', '--ulimit', 'core=0:0',
      '--log-driver=none', image, 'sleep', 'infinity']);
    ensure(idPattern.test(id));
    state.id = id;
    ensure((await inspect()).Status === 'created');
    result.phase = 'start';
    await run(['start', id]);
    ensure((await inspect()).Running === true);
    const members = await inspectNetwork();
    ensure(members.length === 1 && members[0] === id);
    result.phase = 'install';
    result.proof = await start(id, async context => {
      result.phase = 'checks';
      return action(context);
    }, phase => { result.phase = phase; });
    result.phase = 'complete';
  } catch {
    result.failed = true;
  } finally {
    try {
      if (state.id) {
        if ((await inspect()).Running) {
          if (['transport', 'receivers', 'checks', 'complete'].includes(result.phase)) {
            await run([...execArgs(state.id), 'ampinstmgr', 'stop', 'ADS01'], undefined, false);
          }
          await run(['stop', '--time=-1', state.id]);
        }
        ensure(!(await inspect()).Running);
        try {
          const size = Number(await run(['container', 'inspect', '--size', state.id, '--format', '{{.SizeRw}}']));
          if (Number.isSafeInteger(size) && size >= 0) result.layerBytes = size;
        } catch { /* Accounting is optional if this Docker version lacks SizeRw. */ }
        ensure(await run(['rm', state.id]) === state.id);
        result.containerRemoved = true;
      }
      if (state.networkId) {
        ensure(!(await inspectNetwork()).length);
        await run(['network', 'rm', state.networkId]);
        result.networkRemoved = true;
      }
      result.removed = !!(result.containerRemoved && result.networkRemoved);
    } catch { result.cleanupFailed = true; }
  }
  return result;
}
