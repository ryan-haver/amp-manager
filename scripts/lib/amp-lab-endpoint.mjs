// Normalize only AMP's declared Java endpoint. Never try more than one
// destination or accept host/port overrides, redirects or guessed defaults.
import { isIPv4 } from 'node:net';

export function privateAddress(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function parseEndpoint(value) {
  if (typeof value !== 'string') return;
  const match = /^(?:(?:minecraft|tcp):\/\/)?(\[[^\]]+\]|[^\s/:]+):([1-9]\d{0,4})\/?$/i.exec(value);
  if (!match || Number(match[2]) > 65535) return;
  return { host: match[1], port: Number(match[2]) };
}

// Only canonical key=value lines can confirm launch settings. Count all
// ordinary Java property separators when checking for competing values.
export function singleProperty(text, key) {
  const rows = text.split(/\r\n?|\n/).map(line => line.trim())
    .filter(line => line.split(/[\s=:]/, 1)[0] === key);
  if (rows.length === 1 && rows[0].startsWith(key + '=')) return rows[0].slice(key.length + 1);
}

export function gamePort(text) {
  const single = key => singleProperty(text, key);
  if (!['white-list', 'enforce-whitelist', 'online-mode', 'enable-status'].every(k => single(k) === 'true')) return;
  const raw = single('server-port');
  if (!/^[1-9]\d{3,4}$/.test(raw)) return;
  const port = Number(raw);
  if (port >= 1024 && port <= 65535) return port;
}

export function managedEndpoint(fleet, target, row, summaries, port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
  const parent = fleet.parents.get(target);
  if (parent?.IsRemote !== false || !Array.isArray(parent.AvailableIPs)) return;
  const candidates = [...new Set(parent.AvailableIPs.filter(privateAddress))];
  if (candidates.length !== 1) return;
  const [host] = candidates;
  const bindingOK = value => [host, '0.0.0.0', '::', '[::]', '*'].includes(value);
  if (![host, '0.0.0.0', '::', '127.0.0.1'].includes(row.IP) || Number(parent.Port) === port) return;
  const peers = fleet.all.filter(item => item.parent === target);
  if (peers.filter(item => item.row === row).length !== 1 || row.Running !== true) return;
  const claims = endpoint => [Number(endpoint?.Port), Number(endpoint?.PortNumber), parseEndpoint(endpoint?.Endpoint)?.port].includes(port);
  for (const peer of peers) {
    if ([peer.row.Port, peer.row.SFTPPort].map(Number).includes(port)) return;
    if (peer.row !== row && (peer.row.ApplicationEndpoints ?? []).some(claims)) return;
  }
  const matches = (row.ApplicationEndpoints ?? []).filter(claims);
  const endpoint = matches[0];
  const parsed = parseEndpoint(endpoint?.Endpoint);
  if (matches.length !== 1 || parsed?.port !== port || !bindingOK(parsed.host) ||
      [endpoint.Port, endpoint.PortNumber].some(p => p != null && Number(p) !== port) ||
      !/minecraft|game|java/i.test(endpoint.DisplayName) || /management|rcon|query|web|sftp/i.test(endpoint.DisplayName)) return;
  const summariesForPort = summaries.filter(summary => Number(summary.Port ?? summary.PortNumber) === port);
  if (summariesForPort.length !== 1 || /^udp$/i.test(summariesForPort[0].Protocol)) return;
  return { host, port };
}

export function matchesJavaStatus(reply, destination, version) {
  return reply?.online === true && reply.protocol === 'mineflayer' && reply.host === destination.host &&
    reply.port === destination.port && typeof version === 'string' && /^\d+\.\d+(?:\.\d+)?$/.test(version) &&
    reply.version === version && reply.playersOnline === 0 && reply.maxPlayers === 1 && !reply.playerList?.length &&
    Number.isSafeInteger(reply.details?.protocol) && reply.details.protocol > 0;
}
