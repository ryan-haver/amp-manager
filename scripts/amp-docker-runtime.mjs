// Private pipe endpoint for amp-docker-runtime.py. Never accept secrets from
// process arguments, an interactive terminal, a file path or an environment.
import { Socket } from 'node:net';
import { runLocalLab } from './lib/amp-docker-driver.mjs';
import { licensedSuite, runtimeKey } from './lib/amp-docker-runtime.mjs';

const flags = process.argv.slice(2);
const acceptEula = flags[1] === '--accept-minecraft-eula';

async function readKey() {
  // Win32 anonymous pipes arrive as a Node Socket. isFIFO() is false for
  // those handles. Regular files and terminals are both rejected.
  if (process.platform !== 'win32' || process.stdin.isTTY || !(process.stdin instanceof Socket)
    || flags[0] !== '--runtime-stdin' || flags.length !== (acceptEula ? 2 : 1)) throw new Error();
  let value = '';
  for await (const part of process.stdin) {
    if (value.length + part.length > 128) throw new Error();
    value += part.toString('utf8');
  }
  return runtimeKey(value);
}

try {
  const key = await readKey();
  const result = await runLocalLab(context => licensedSuite(context, key, acceptEula));
  const { proof, phase, layerBytes, removed, name } = result;
  const passed = phase === 'complete' && removed === true && proof?.ok === true
    && proof.game?.loggedOut === true && proof.game?.fileRestored === true
    && proof.game.worldReloaded === acceptEula && !proof.unconfirmed.length;
  const row = { name, phase, layerBytes, removed, passed, failure: proof?.failure,
    loggedOut: proof?.loggedOut, controller: proof?.successful, game: proof?.game,
    unconfirmed: proof?.unconfirmed };
  const output = JSON.stringify(row);
  if (output.includes(key)) throw new Error();
  console.log(output);
  if (!passed) process.exitCode = 1;
} catch {
  console.error('Docker runtime requires the private Windows launcher.');
  process.exitCode = 2;
}
