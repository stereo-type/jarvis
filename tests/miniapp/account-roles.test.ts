import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { Accounts, configuredAdmins } from '../../src/accounts.ts';
import { migrate } from '../../src/runner/storage.ts';

test('Явный Telegram ID администратора имеет приоритет над legacy-списком', () => {
  assert.deepEqual([...configuredAdmins({ APP_TELEGRAM_ADMIN_ID: ' 90 ', APP_TELEGRAM_ADMIN_USER_IDS: '91,92' })], ['90']);
  assert.deepEqual([...configuredAdmins({ APP_TELEGRAM_ADMIN_USER_IDS: '91, 92,91' })], ['91', '92']);
  assert.throws(() => configuredAdmins({ APP_TELEGRAM_ADMIN_ID: '91,92' }), /APP_TELEGRAM_ADMIN_ID/);
});

test('Изменение роли и повторное добавление в whitelist требуют новых учётных данных', async t => {
  const schema = 'accounts_' + randomUUID().replaceAll('-', '');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + schema });
  t.after(() => pool.end());
  await pool.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const actor = '90';
  const allowed = new Set([actor]);
  const admin = new Accounts(pool, allowed, new Set([actor]));
  const member = new Accounts(pool, allowed, new Set());
  await admin.ensureTelegram(actor);
  assert.deepEqual(await admin.list(), [{ telegramUserId: actor, login: actor, displayName: null, role: 'admin', hasPassword: false }]);

  const creations = await Promise.allSettled([admin.bootstrap(actor), admin.bootstrap(actor)]);
  const created = creations.filter(result => result.status === 'fulfilled');
  assert.equal(created.length, 1);
  const password = created[0]!.value;
  const original = await admin.passwordLogin(actor, password);
  const otherSession = await admin.passwordLogin(actor, password);
  await admin.logout(otherSession);
  await assert.rejects(admin.webActor(otherSession), {status: 401});
  assert.equal(await admin.webActor(original), actor);

  await admin.ensureTelegram(actor, 'Имя Фамилия');
  await admin.ensureTelegram(actor, 'Обновлённое имя');
  await admin.ensureTelegram(actor);
  assert.equal((await admin.list())[0]?.displayName, 'Обновлённое имя');
  assert.equal(await admin.webActor(original), actor);
  await member.synchronizeRoles();
  await admin.synchronizeRoles();
  await assert.rejects(admin.webActor(original), {status: 401});
  await assert.rejects(admin.passwordLogin(actor, password), {status: 401});
  await member.ensureTelegram(actor);
  assert.deepEqual(await member.list(), [{ telegramUserId: actor, login: actor, displayName: 'Обновлённое имя', role: 'user', hasPassword: false }]);
  await member.setPassword(actor, 'temporary member password');
  const memberSession = await member.passwordLogin(actor, 'temporary member password');
  await new Accounts(pool, new Set(), new Set()).synchronizeRoles();
  await member.synchronizeRoles();
  await assert.rejects(member.webActor(memberSession), {status: 401});
  await assert.rejects(member.passwordLogin(actor, 'temporary member password'), {status: 401});
});
