// Scratch records in a newly installed, loopback-only ADS. Never modify
// real users, change a password or assign any role to the fixture operator.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { guid, requireProof as check } from './amp-docker-proof.mjs';

export async function syntheticUser({ call, inventory }) {
  await inventory();
  const tag = randomBytes(8).toString('hex');
  const Name = 'LabRole' + tag, NewName = Name + 'Renamed', Username = 'LabUser' + tag;
  const roles = () => call('Core/GetRoleIds');
  const users = async () => (await call('Core/GetAMPUsersSummary')).map(row => [row.ID, row.Username]);
  const initialRoles = await roles(), initialUsers = await users();
  check(initialUsers.length === 1 && initialUsers[0][1] === 'LabOwner' && Object.keys(initialRoles).length === 1
    && !Object.values(initialRoles).includes(Name), 'nonempty-fixture');
  const { Result: RoleId } = await call('Core/CreateRole', { Name, AsCommonRole: false });
  const role = () => call('Core/GetRole', { RoleId });
  const permissions = () => call('Core/GetAMPRolePermissions', { RoleId });
  const created = await role();
  check(guid(RoleId) && !Object.hasOwn(initialRoles, RoleId) && created.ID === RoleId
    && created.Name === Name && !created.IsCommonRole && !created.Members.length
    && !(await permissions()).length, 'role-creation');
  try {
    await call('Core/RenameRole', { RoleId, NewName });
    check((await roles())[RoleId] === NewName && (await role()).Name === NewName);
    const PermissionNode = 'Core.Scheduler.ViewSchedule';
    await call('Core/SetAMPRolePermission', { RoleId, PermissionNode, Enabled: true });
    check(same(await permissions(), [PermissionNode]));
    await call('Core/SetAMPRolePermission', { RoleId, PermissionNode, Enabled: null });
    check(!(await permissions()).length);
    await membership();
  } finally {
    const item = await role();
    check(item.ID === RoleId && [Name, NewName].includes(item.Name)
      && item.Members.length === 0 && !item.IsCommonRole, 'role-ownership');
    await call('Core/DeleteRole', { RoleId });
    check(same(initialRoles, await roles()), 'role-restore');
  }

  async function membership() {
    const { Result: UserId } = await call('Core/CreateUser', { Username });
    const read = async () => {
      const row = await call('Core/GetAMPUserInfo', { Username });
      check(guid(UserId) && UserId !== initialUsers[0][0] && row.Name === Username
        && row.ID === UserId && !row.IsSuperUser && !row.IsOIDCUser, 'user-ownership');
      return row;
    };
    const user = await read();
    const member = IsMember => call('Core/SetAMPUserRoleMembership', { UserId, RoleId, IsMember });
    try {
      const { PasswordExpires, CannotChangePassword, MustChangePassword } = user;
      const EmailAddress = 'probe@example.invalid';
      await call('Core/UpdateUserInfo', { Username, Disabled: true, EmailAddress,
        PasswordExpires, CannotChangePassword, MustChangePassword });
      const updated = await read();
      check(updated.Disabled && updated.EmailAddress === EmailAddress && !updated.Roles.includes(RoleId));
      await member(true);
      const joined = await read();
      const { Members } = await role();
      check(joined.Roles.includes(RoleId) && Members.length === 1
        && Members[0].ID === UserId && Members[0].Name === Username, 'membership');
      await member(false);
      check(same((await read()).Roles, updated.Roles) && !(await role()).Members.length, 'membership-restore');
    } finally {
      await read();
      await call('Core/DeleteUser', { Username });
      check(same(initialUsers, await users()), 'user-restore');
    }
  }
}
