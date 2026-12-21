import fs from 'node:fs';
import path from 'node:path';
import { operationStateDir } from '../../packages/sync-engine/dist/index.js';

export function supportsNodeVersion(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

// Find the nearest directory we could use without creating a state tree.
// On an absent volume, dirname(root) is root and the search must stop.
export function stateStorageAvailable() {
  try {
    let existing = operationStateDir();
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) return false;
      existing = parent;
    }
    if (!fs.statSync(existing).isDirectory()) return false;
    fs.accessSync(existing, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
