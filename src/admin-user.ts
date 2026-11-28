import { Pool } from 'pg';
import { Accounts, configuredAdmins } from './accounts.ts';
import { HttpError } from './telegram/auth.ts';

async function main() {
  const command = process.argv[2];
  if (process.argv.length !== 3 || (command !== 'create' && command !== 'reset'))
    throw new Error('Используйте make create-admin или make reset-admin.');
  const admins = configuredAdmins(process.env);
  if (admins.size !== 1) throw new Error('Укажите единственный Telegram ID в APP_TELEGRAM_ADMIN_ID.');
  const [actor] = [...admins];
  const allowed = new Set((process.env.APP_TELEGRAM_ALLOWED_USER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean));
  if (!actor || !allowed.has(actor)) throw new Error('Добавьте Telegram ID администратора в APP_TELEGRAM_ALLOWED_USER_IDS.');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const password = await new Accounts(pool, allowed, admins).bootstrap(actor, command === 'reset');
    process.stdout.write('Логин: ' + actor + '\nПароль: ' + password + '\n');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new Error('Не удалось записать пароль администратора в PostgreSQL.');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Не удалось подготовить веб-вход администратора.');
  process.exitCode = 1;
});
