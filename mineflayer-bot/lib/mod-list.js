'use strict';

/**
 * Pure helpers for mod-validator.js. Kept free of mineflayer so they can be
 * unit-tested without a server (see packages/adapters/minecraft/test).
 */

// 15.2.0.27, 0.5.1f, 1.2+1.20.1, 4.4.9-beta.1
const VERSION = '[0-9][0-9A-Za-z.+_-]*';
const LIST_ENTRY = new RegExp(`^([A-Za-z0-9_.-]+)(?:\\s*\\(\\s*v?(${VERSION})\\s*\\)|@v?(${VERSION})|\\s+v?(${VERSION}))?$`);
const BRACKETED = new RegExp(`\\[([^\\]]+)\\]\\s+v?(${VERSION})`, 'g');
const PARENTHESISED = new RegExp(`([A-Za-z0-9_.-]+)\\s+\\(\\s*v?(${VERSION})\\s*\\)`, 'g');

function normalizeName(name) {
  return String(name == null ? '' : name).trim().toLowerCase();
}

function normalizeVersion(version) {
  return String(version == null ? '' : version).trim().replace(/^v/i, '');
}

function parseListEntry(item) {
  const text = String(item).trim().replace(/[.;]+$/, '');
  if (!text) return null;
  const match = LIST_ENTRY.exec(text);
  if (!match) return { name: normalizeName(text) };
  const version = match[2] || match[3] || match[4];
  return version ? { name: normalizeName(match[1]), version } : { name: normalizeName(match[1]) };
}

/**
 * Parses one chat line of a `/mods`-style response.
 * Recognised shapes: "Mods: jei, create (0.5.1f), geckolib@4.4.9",
 * "5 mods loaded", "[JEI] v15.2.0.27", "create (0.5.1f)".
 * @returns {{ mods: Array<{name: string, version?: string}>, modCount?: number }}
 */
function parseModListMessage(message) {
  const text = String(message == null ? '' : message);
  const parsed = { mods: [] };

  const count = /(\d+)\s+mods?\s+loaded/i.exec(text);
  if (count) parsed.modCount = parseInt(count[1], 10);

  const list = /\bMods(?:\s*\(\d+\))?\s*:\s*(.+)/i.exec(text);
  if (list) {
    for (const item of list[1].split(',')) {
      const mod = parseListEntry(item);
      if (mod) parsed.mods.push(mod);
    }
    return parsed;
  }

  for (const match of text.matchAll(BRACKETED)) {
    parsed.mods.push({ name: normalizeName(match[1]), version: match[2] });
  }
  for (const match of text.matchAll(PARENTHESISED)) {
    parsed.mods.push({ name: normalizeName(match[1]), version: match[2] });
  }
  return parsed;
}

/**
 * Checks expected mods against what the server reported. Names match exactly
 * (case-insensitive): "create_deco" does not satisfy "create".
 * @param {Array<string | {name: string, version?: string}>} foundMods
 * @param {string[]} expectedMods
 * @param {string[]} [expectedVersions] positional, parallel to expectedMods
 */
function evaluateExpectedMods(foundMods, expectedMods, expectedVersions = []) {
  const reported = new Map();
  for (const mod of foundMods || []) {
    const name = normalizeName(typeof mod === 'string' ? mod : mod && mod.name);
    if (!name) continue;
    const version = mod && typeof mod === 'object' && mod.version ? String(mod.version) : undefined;
    if (!reported.has(name) || (version && !reported.get(name))) reported.set(name, version);
  }

  const tests = [];
  let allPassed = true;
  (expectedMods || []).forEach((expected, index) => {
    const name = normalizeName(expected);
    if (!name) return;
    const expectedVersion = normalizeVersion(expectedVersions[index]);

    if (!reported.has(name)) {
      tests.push({ name: `Mod: ${name}`, passed: false, message: `${name} NOT FOUND` });
      allPassed = false;
      return;
    }

    const actualVersion = reported.get(name);
    if (!expectedVersion) {
      tests.push({ name: `Mod: ${name}`, passed: true, message: `${name} found on server${actualVersion ? ` (version ${actualVersion})` : ''}` });
      return;
    }
    if (!actualVersion) {
      tests.push({ name: `Mod: ${name}`, passed: true, message: `${name} found on server (server did not report a version; expected ${expectedVersion} is unverified)` });
      return;
    }
    const matches = normalizeVersion(actualVersion) === expectedVersion;
    tests.push({
      name: matches ? `Mod: ${name}` : `Mod: ${name} (version)`,
      passed: matches,
      message: `${name} found on server (version ${actualVersion}${matches ? ' ✓' : ` - expected ${expectedVersion}`})`
    });
    if (!matches) allPassed = false;
  });

  return { tests, allPassed, foundModNames: [...reported.keys()] };
}

module.exports = { parseModListMessage, evaluateExpectedMods, normalizeName };
