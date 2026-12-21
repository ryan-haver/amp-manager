// Parse optional bot entry points on every supported host without importing any client or opening a connection.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bot = fileURLToPath(new URL('../mineflayer-bot/', import.meta.url));
let checked = 0;
for (const dir of [bot, path.join(bot, 'lib')]) {
  const scripts = readdirSync(dir, { withFileTypes: true }).filter(item => item.isFile() && /\.(?:c|m)?js$/.test(item.name));
  if (!scripts.length) throw new Error('Missing optional bot scripts in ' + dir);
  for (const script of scripts) {
    const result = spawnSync(process.execPath, ['--check', path.join(dir, script.name)], { stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Bot syntax check failed for ' + script.name);
    checked++;
  }
}
console.log('Bot syntax passed for ' + checked + ' entry points and helpers.');
