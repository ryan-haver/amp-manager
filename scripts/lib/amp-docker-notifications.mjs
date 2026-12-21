import { isDeepStrictEqual as same } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { eventually, guid, requireProof as check } from './amp-docker-proof.mjs';

const prefix = 'EmailSenderPlugin.SMTP.';
const local = { Host: '127.0.0.1', Port: '18025', UseSSL: 'false', EmailFrom: 'amp@example.invalid' };
const recipient = 'probe@example.invalid';
const uri = 'http://127.0.0.1:18080/event';

export function mailCheck(counts) {
  return async ({ call, reconnect }) => {
    const read = async () => {
      const fields = Object.keys(local);
      const values = await call('Core/GetConfigs', { nodes: fields.map(name => prefix + name) });
      check(values.length === fields.length && values.every(row => fields.some(name => row.Node === prefix + name)));
      return Object.fromEntries(values.map(row => [row.Node.slice(prefix.length), String(row.CurrentValue)]));
    };
    const configure = async values => {
      const data = Object.fromEntries(Object.entries(values).map(([name, value]) => [prefix + name, value]));
      check(await call('Core/SetConfigs', { data }) === true && same(await read(), values), 'mail-settings');
    };
    const contact = async () => {
      const user = await call('Core/GetAMPUserInfo', { Username: 'LabOwner' });
      check(user.Name === 'LabOwner' && user.IsTwoFactorEnabled === false);
      return user.EmailAddress ?? '';
    };
    const update = EmailAddress => call('Core/UpdateAccountInfo', { EmailAddress, TwoFactorPIN: '' });
    const before = await read();
    check(before.Host === 'localhost' && before.EmailFrom === '' && before.UseSSL === 'false'
      && !await contact(), 'unexpected-mail-settings');
    const baseline = await counts();
    try {
      await configure(local);
      await update(recipient);
      // AMP uses the address stored at login for the test message.
      await reconnect();
      check(await contact() === recipient && same(await read(), local), 'local-delivery-only');
      await call('EmailSenderPlugin/TestSMTPSettings');
      check((await counts()).mail === baseline.mail + 1, 'mail-receipt');
    } finally {
      await configure(before);
      if (await contact() === recipient) await update('');
      check(!await contact() && same(await read(), before), 'mail-restore');
      await reconnect();
    }
  };
}

export function eventCheck(counts, webhook = false) {
  return async ({ call, unconfirmed }) => {
    const read = () => call('Core/GetScheduleData');
    const { AvailableTriggers: available, PopulatedTriggers: rows, AvailableMethods } = await read();
    const [initial] = available;
    const MethodID = 'Event.WebRequestPlugin.MakeGETRequest';
    const ParameterMapping = { URI: uri };
    check(rows.length === 0 && available.length === 1 && guid(initial.Id)
      && initial.TriggerType === 'EventTrigger' && initial.Tasks.length === 0
      && same(initial.Emits, ['Payload', 'Data']) && AvailableMethods.some(method => method.Id === MethodID),
    'event-source');
    const Id = initial.Id;
    const current = async () => {
      const data = await read(), [item] = data.PopulatedTriggers;
      check(data.PopulatedTriggers.length === 1 && !data.AvailableTriggers.length && item.Id === Id
        && item.TriggerType === initial.TriggerType && item.Tasks.length <= 1, 'event-ownership');
      if (item.Tasks.length) {
        const [task] = item.Tasks;
        check(guid(task.Id) && task.TaskMethodName === MethodID && same(task.ParameterMapping, ParameterMapping)
          && task.EnabledState === 1, 'event-task');
      }
      return item;
    };
    const enable = async Enabled => {
      if ((await current()).EnabledState !== Number(Enabled)) {
        await call('Core/SetTriggerEnabled', { Id, Enabled });
      }
      check((await current()).EnabledState === Number(Enabled));
    };
    await call('Core/AddEventTrigger', { triggerId: Id });
    try {
      check(!(await current()).Tasks.length);
      // On a new unlicensed ADS the webhook trigger is read-only (64).
      // Verify the empty event lifecycle without trying to enable it.
      if (!webhook) return;
      check([0, 1].includes((await current()).EnabledState), 'webhook-unavailable');
      await enable(false);
      await call('Core/AddTask', { TriggerID: Id, MethodID, ParameterMapping });
      check((await current()).Tasks.length === 1);
      await enable(true);
      const before = await counts();
      await call('Core/RunEventTriggerImmediately', { triggerId: Id });
      await eventually(async () => (await counts()).event === before.event + 1 && (await current()).LastRun);
      await call('WebhookPlugin/TriggerWebhookEvent', { payload: 'Docker', data: 'Fixture' });
      for (let i = 0; i < 40 && (await counts()).event === before.event + 1; i++) await delay(125);
      const received = (await counts()).event - before.event;
      if (received === 1) unconfirmed('WebhookPlugin/TriggerWebhookEvent', 'event-unobserved');
      else check(received === 2, 'webhook-count');
    } finally {
      const [task] = (await current()).Tasks;
      if (task) {
        await enable(false);
        await call('Core/DeleteTask', { TriggerID: Id, TaskID: task.Id });
      }
      check(!(await current()).Tasks.length);
      await call('Core/DeleteTrigger', { TriggerID: Id });
      const final = await read();
      // AMP returns an unused definition. Its ID, history and enabled state can change.
      const fields = ({ Id, LastRun, EnabledState, ...definition }) => definition;
      check(!final.PopulatedTriggers.length && final.AvailableTriggers.length === 1
        && guid(final.AvailableTriggers[0].Id) && same(fields(initial), fields(final.AvailableTriggers[0])), 'event-restore');
    }
  };
}
