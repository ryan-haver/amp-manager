import { operations, requireProof } from './amp-docker-proof.mjs';

// A passing check on a managed server does not remove the ADS obligation.
// A new method needs an explicit place in this plan. A verified method drops
// out when the reviewed live record advances.
const prerequisites = [
  ['One licensed manager',
    'Verify creation, management, file transfer preparation, settings and deletion against a single new instance. The optional runner starts with direct creation.',
    [
      'ADSModule/CreateInstance',
      'ADSModule/DeleteInstance',
      'ADSModule/ManageInstance',
      'ADSModule/PrepareFileTransfer',
      'ADSModule/RefreshInstanceConfig',
      'ADSModule/RestartInstance',
      'ADSModule/SetInstanceConfig',
      'ADSModule/SetInstanceNetworkInfo',
      'ADSModule/SetInstanceSuspended',
      'ADSModule/StartInstance',
      'ADSModule/StopInstance',
      'ADSModule/UpdateInstanceInfo',
      'Core/ActivateAMPLicence',
    ]],
  ['Provisioning variants',
    'Use fresh instances for each creation and template path. Reserve capacity for a clone and compare files on both sides of a move.',
    [
      'ADSModule/ApplyInstanceConfiguration',
      'ADSModule/ApplyTemplate',
      'ADSModule/CloneInstance',
      'ADSModule/CreateInstanceFromSpec',
      'ADSModule/CreateLocalInstance',
      'ADSModule/DeployTemplate',
      'ADSModule/MoveInstanceDatastore',
    ]],
  ['Dedicated fleet',
    'Use independent disposable targets with reserved capacity. Verify target membership, settings and lifecycle effects without involving the shared controller.',
    [
      'ADSModule/AttachADS',
      'ADSModule/AttachADSWithPairingCode',
      'ADSModule/CancelPairing',
      'ADSModule/DetachTarget',
      'ADSModule/ExtractEverywhere',
      'ADSModule/GetTargetPairingCode',
      'ADSModule/HandoutInstanceConfigs',
      'ADSModule/RegisterTarget',
      'ADSModule/RegisterTargetWithCode',
      'ADSModule/StartAllInstances',
      'ADSModule/StopAllInstances',
      'ADSModule/UpdateTargetInfo',
    ]],
  ['Upgrade and reactivation',
    'Use a restorable earlier build and a separately approved entitlement. Verify each version and activation transition.',
    [
      'ADSModule/ReactivateInstance',
      'ADSModule/ReactivateLocalInstances',
      'ADSModule/UpdateTarget',
      'ADSModule/UpgradeAllInstances',
      'ADSModule/UpgradeInstance',
      'Core/AcknowledgeAMPUpdate',
      'Core/UpdateAMPInstance',
      'Core/UpdateTools',
      'Core/UpgradeAMP',
    ]],
  ['Identity',
    'Use disposable identities, an isolated identity provider and an operator with appropriate authenticators. Verify resulting state and restoration.',
    [
      'ADSModule/DeleteInstanceUsers',
      'Core/ChangeUserPassword',
      'Core/ConfirmTwoFactorSetup',
      'Core/ConvertUserToOIDC',
      'Core/DeleteInstanceUsers',
      'Core/DisableTwoFactor',
      'Core/EnableTwoFactor',
      'Core/EndUserSession',
      'Core/GetOIDCLoginURL',
      'Core/GetOIDCLogoutUrl',
      'Core/GetRemoteLoginToken',
      'Core/GetWebauthnChallenge',
      'Core/OIDCLogin',
      'Core/ResetUserPassword',
      'Core/RevertUserFromOIDC',
      'Core/RevokeWebauthnCredential',
      'Core/UpdateOIDCSub',
      'Core/UpdatePublicKey',
      'Core/WebauthnRegister',
    ]],
  ['Store packages',
    'Use a populated store with a trusted, disposable package. Verify contents, state and removal.',
    [
      'StorePlugin/ClearStoreData',
      'StorePlugin/GetStoreEntry',
      'StorePlugin/InstallStoreEntry',
      'StorePlugin/SetStoreEntryAutoUpdate',
      'StorePlugin/SetStoreEntryDisabled',
      'StorePlugin/UninstallStoreEntry',
      'StorePlugin/UpdateStoreEntry',
    ]],
  ['Webhook',
    'Use an eligible runtime edition and confirm one delivery to the local receiver.',
    [
      'WebhookPlugin/TriggerWebhookEvent',
    ]],
  ['Legacy file append',
    'Require a byte-for-byte result on a scratch file. The tested server acknowledged the operation without adding bytes.',
    [
      'FileManagerPlugin/AppendFileChunk',
    ]],
  ['Controller applicability',
    'Establish whether ADS supports the advertised application operations and direct server route. Manager calls and proxy traffic alone do not prove them.',
    [
      'ADSModule/Servers',
      'Core/Kill',
      'Core/Restart',
      'Core/Resume',
      'Core/SendConsoleMessage',
      'Core/Sleep',
      'Core/Start',
      'Core/Stop',
      'Core/Suspend',
      'Core/UpdateApplication',
    ]],
  ['Host administration',
    'Leave host and firewall administration to a separately reviewed disposable system.',
    [
      'ADSModule/ModifyCustomFirewallRule',
      'Core/RunSecurityCheck',
    ]],
];

export function dockerPlan(remaining) {
  const pending = new Set(remaining);
  const plan = [];
  const known = new Set();
  for (const [name, requirement, methods] of prerequisites) {
    for (const method of methods) {
      requireProof(operations.includes(method) && !known.has(method), 'invalid-prerequisite');
      known.add(method);
    }
    const outstanding = methods.filter(method => pending.delete(method));
    if (outstanding.length) plan.push({ name, requirement, methods: outstanding });
  }
  requireProof(pending.size === 0 && remaining.length === plan.reduce((sum, row) => sum + row.methods.length, 0),
    'unassigned-docker-method');
  return plan;
}
