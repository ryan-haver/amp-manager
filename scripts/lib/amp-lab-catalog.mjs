// Both preflight and offline review must use the same pinned controller
// catalog and the same manager restart checks.
import { readFileSync } from 'node:fs';
import { compareAmpContracts, compareControllerExecution, restartValidator } from './amp-contracts.mjs';

export const loadSpec = file => JSON.parse(readFileSync(new URL('../../packages/amp-client/spec/' + file, import.meta.url), 'utf8'));

export function restartCheck(source) {
  const spec = loadSpec('2.8.0.8-controller.json');
  return restartValidator(source.sourceSHA256, compareAmpContracts(spec),
    compareControllerExecution(spec, loadSpec('2.8.0.8-execution.json')));
}
