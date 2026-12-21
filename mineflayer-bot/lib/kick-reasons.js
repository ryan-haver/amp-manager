'use strict';

/** Normalises a mineflayer `kicked` reason (string or chat component) to text. */
function kickReasonText(reason) {
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

// Messages Forge/FML/NeoForge send when the *client's mod set* is rejected.
// Deliberately specific: a bare "forge" would also match a ban message from
// "Forge Realms" and report a server the bot cannot join as healthy.
const MOD_REQUIREMENT_KICK = new RegExp([
  'mod rejections',
  'MissingMod',
  'missing mods?',
  'mismatched mod channel list',
  'Channels? \\[[^\\]]*\\] rejected',
  'has mods that require (?:Forge|FML|NeoForge)',
  'requires? (?:Forge|FML|NeoForge) to be installed',
  '(?:FML|Forge|NeoForge) handshake',
  'incompatible (?:FML|Forge|NeoForge) modded (?:server|client)'
].join('|'), 'i');

function isModRequirementKick(reason) {
  return MOD_REQUIREMENT_KICK.test(kickReasonText(reason));
}

module.exports = { kickReasonText, isModRequirementKick };
