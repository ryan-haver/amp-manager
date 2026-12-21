// Check only the current login's ability to manage the already verified
// disposable instance. Do not accept names, permission strings or account
// identifiers from the operator. No roles or assignments are inspected.
import { invalid } from './amp-evidence.mjs';

export const accessMethods = ['Core/GetPermissionsSpec', 'Core/CurrentSessionHasPermission'];
const idFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const manage = /^(?:adsmodule\.)?(?:instances|instancemanagement)\.(?:@\.manage(?:instance)?|manage(?:instance)?\.@)$/;

function managerPermission(rows, id, proof) {
  if (typeof id !== 'string' || !idFormat.test(id)) invalid('invalid-lab-manager-id');
  let count = 0, permission;
  const uid = id.replaceAll('-', '');
  function visit(nodes, depth) {
    if (depth > 10 || !Array.isArray(nodes)) invalid('invalid-instance-permission-spec');
    for (const row of nodes) {
      if (++count > 8192 || !row || typeof row !== 'object' || Array.isArray(row)) invalid('invalid-instance-permission-spec');
      if (typeof row.Node === 'string' && row.Node.length < 160 && /^[a-z0-9.-]+$/i.test(row.Node)) {
        const parts = row.Node.toLowerCase().split('.');
        const index = parts.findIndex(value => value === id || value === uid);
        if (index !== -1) {
          proof.bound = true;
          parts[index] = '@';
          if (manage.test(parts.join('.'))) {
            if (permission || row.Children?.length) invalid('ambiguous-manager-permission');
            permission = row.Node;
          }
        }
      }
      if (row.Children != null) visit(row.Children, depth + 1);
    }
  }
  visit(rows, 0);
  if (!permission) invalid(proof.bound ? 'unsupported-manager-permission' : 'no-manager-permission');
  return permission;
}

export async function checkManagerAccess({ item, controller, recheck, result, execute, note }) {
  const proof = result.managerAccess = { bound: false };
  const PermissionNode = managerPermission(await controller(accessMethods[0]), item.id, proof);
  proof.declared = true;
  if (!execute) return;
  await recheck();
  note('manager-permission-requested', item);
  await controller(accessMethods[1], { PermissionNode }, async allowed => {
    if (allowed !== true) invalid('manager-permission-unconfirmed');
    await recheck();
    proof.permitted = true;
    result.stopped = true;
    note('manager-permission-verified', item);
  });
  if (!proof.permitted) invalid('manager-permission-unconfirmed');
}
