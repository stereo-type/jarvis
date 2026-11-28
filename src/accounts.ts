import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { HttpError } from './telegram/auth.ts';

export const WEB_SESSION_SECONDS = 12 * 60 * 60;
type Role = 'admin' | 'user';
type PasswordRecord = { password_hash: Buffer | null; password_salt: Buffer | null; password_role: Role | null };
type Account = { telegramUserId: string; displayName: string | null; login: string; role: Role; hasPassword: boolean };

export function configuredAdmins(env: NodeJS.ProcessEnv): Set<string> {
  const single = env.APP_TELEGRAM_ADMIN_ID?.trim();
  const ids = single ? [single] : (env.APP_TELEGRAM_ADMIN_USER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean);
  if (ids.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new Error(single ? 'Некорректный APP_TELEGRAM_ADMIN_ID' : 'Некорректный APP_TELEGRAM_ADMIN_USER_IDS');
  }
  return new Set(ids);
}

function invalidLogin(): never {
  throw new HttpError(401, 'Неверный логин или пароль.');
}

function tooMany(): never {
  throw new HttpError(429, 'Слишком много попыток. Попробуйте через минуту.');
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export class Accounts {
  private readonly pool: Pool;
  private readonly allowed: ReadonlySet<string>;
  private readonly admins: ReadonlySet<string>;
  private readonly dummySalt = randomBytes(16);
  private readonly dummyHash = randomBytes(32);
  private activeHashes = 0;

  constructor(pool: Pool, allowed: ReadonlySet<string>, admins: ReadonlySet<string>) {
    this.pool = pool;
    this.allowed = allowed;
    this.admins = admins;
  }

  private role(actor: string): Role {
    return this.admins.has(actor) ? 'admin' : 'user';
  }

  async synchronizeRoles(): Promise<void> {
    await this.transaction(async client => {
      const revoked = await client.query<{actor: string}>(`
        WITH configured AS (
          SELECT actor, CASE WHEN actor=ANY($1::text[]) THEN 'admin' ELSE 'user' END AS role
          FROM jarvis_accounts
        )
        UPDATE jarvis_accounts a SET role=c.role, password_hash=NULL, password_salt=NULL, password_role=NULL
        FROM configured c
        WHERE a.actor=c.actor AND (a.role<>c.role OR (a.password_hash IS NOT NULL AND a.actor<>ALL($2::text[])))
        RETURNING a.actor
      `, [[...this.admins], [...this.allowed]]);
      if (revoked.rows.length)
        await client.query('DELETE FROM jarvis_web_sessions WHERE actor=ANY($1::text[])', [revoked.rows.map(row => row.actor)]);
    });
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async derive(password: string, salt: Buffer): Promise<Buffer> {
    if (this.activeHashes >= 2) tooMany();
    this.activeHashes++;
    try {
      return await new Promise<Buffer>((resolve, reject) =>
        scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
          (error, value) => error ? reject(error) : resolve(value)));
    } finally {
      this.activeHashes--;
    }
  }

  private async allowAttempt(bucket: number, limit: number): Promise<boolean> {
    const result = await this.pool.query(`
      INSERT INTO jarvis_login_limits AS previous(bucket,window_start,attempts)
      VALUES($1,date_trunc('minute',statement_timestamp()),1)
      ON CONFLICT (bucket) DO UPDATE SET window_start=EXCLUDED.window_start,
        attempts=CASE WHEN previous.window_start=EXCLUDED.window_start THEN previous.attempts+1 ELSE 1 END
      WHERE previous.window_start<EXCLUDED.window_start
         OR (previous.window_start=EXCLUDED.window_start AND previous.attempts<$2)
    `, [bucket, limit]);
    return result.rowCount === 1;
  }

  async ensureTelegram(actor: string, displayName: string | null = null): Promise<void> {
    if (!this.allowed.has(actor)) throw new HttpError(403, 'Доступ к Jarvis ограничен.');
    await this.transaction(async client => {
      const changed = await client.query(
        'INSERT INTO jarvis_accounts(actor,role) VALUES($1,$2) ON CONFLICT(actor) DO UPDATE SET ' +
        'role=EXCLUDED.role,password_hash=NULL,password_salt=NULL,password_role=NULL WHERE jarvis_accounts.role<>EXCLUDED.role',
        [actor, this.role(actor)]);
      if (changed.rowCount) await client.query('DELETE FROM jarvis_web_sessions WHERE actor=$1', [actor]);
      if (displayName !== null) {
        await client.query('UPDATE jarvis_accounts SET display_name=$2 WHERE actor=$1 AND display_name IS DISTINCT FROM $2',
          [actor, displayName]);
      }
    });
  }

  async passwordLogin(login: string, password: string): Promise<string> {
    if (!/^[1-9]\d{0,18}$/.test(login) || !password || Buffer.byteLength(password) > 256) invalidLogin();
    // Fixed buckets keep storage bounded even for an arbitrary number of invented logins.
    if (!await this.allowAttempt(1 + digest(login).readUInt8(0), 8) || !await this.allowAttempt(0, 80)) tooMany();
    const { rows } = await this.pool.query<PasswordRecord>(
      'SELECT password_hash,password_salt,password_role FROM jarvis_accounts WHERE actor=$1', [login]);
    const record = rows[0];
    const role = this.role(login);
    const key = await this.derive(password, record?.password_salt ?? this.dummySalt);
    if (!timingSafeEqual(key, record?.password_hash ?? this.dummyHash) || !this.allowed.has(login) || record?.password_role !== role) invalidLogin();

    const token = randomBytes(32).toString('base64url');
    await this.transaction(async client => {
      // Password replacement holds the same account row until it has deleted previous sessions.
      const current = await client.query(
        'SELECT 1 FROM jarvis_accounts WHERE actor=$1 AND password_hash=$2 AND password_role=$3 AND role=$3 FOR SHARE',
        [login, key, role]);
      if (!current.rowCount) invalidLogin();
      await client.query(
        'DELETE FROM jarvis_web_sessions WHERE digest IN (SELECT digest FROM jarvis_web_sessions ' +
        'WHERE expires<=now() ORDER BY expires LIMIT 100 FOR UPDATE SKIP LOCKED)');
      await client.query(
        "INSERT INTO jarvis_web_sessions(digest,actor,role,expires) VALUES($1,$2,$3,now()+$4*interval '1 second')",
        [digest(token), login, role, WEB_SESSION_SECONDS]);
    });
    return token;
  }

  async webActor(rawToken: string): Promise<string> {
    if (!/^[\w-]{43}$/.test(rawToken)) throw new HttpError(401, 'Войдите в Jarvis.');
    const { rows } = await this.pool.query<{actor: string; role: Role}>(
      'SELECT actor,role FROM jarvis_web_sessions WHERE digest=$1 AND expires>now()', [digest(rawToken)]);
    const session = rows[0];
    if (!session || !this.allowed.has(session.actor) || this.role(session.actor) !== session.role)
      throw new HttpError(401, 'Войдите в Jarvis.');
    return session.actor;
  }

  async logout(rawToken: string): Promise<void> {
    if (/^[\w-]{43}$/.test(rawToken))
      await this.pool.query('DELETE FROM jarvis_web_sessions WHERE digest=$1', [digest(rawToken)]);
  }

  async list(): Promise<Account[]> {
    const { rows } = await this.pool.query<{actor: string; role: Role; password_role: Role | null; display_name: string | null}>(
      'SELECT actor,role,password_role,display_name FROM jarvis_accounts WHERE actor=ANY($1::text[]) ORDER BY length(actor), actor',
      [[...this.allowed]]);
    return rows.map(({actor, role, password_role, display_name}) => ({
      telegramUserId: actor, displayName: display_name, login: actor, role, hasPassword: password_role === role,
    }));
  }

  async setPassword(targetId: string, password: string): Promise<void> {
    if (this.admins.has(targetId)) throw new HttpError(403, 'Пароль администратора меняется через CLI.');
    if (!this.allowed.has(targetId)) throw new HttpError(404, 'Пользователь не найден.');
    const characters = [...password].length;
    if (characters < 12 || characters > 128 || Buffer.byteLength(password) > 256)
      throw new HttpError(400, 'Длина пароля должна быть от 12 до 128 символов и до 256 байт.');
    const salt = randomBytes(16);
    const hash = await this.derive(password, salt);
    await this.transaction(async client => {
      const result = await client.query(
        "UPDATE jarvis_accounts SET role='user',password_salt=$2,password_hash=$3,password_role='user' WHERE actor=$1",
        [targetId, salt, hash]);
      if (!result.rowCount) throw new HttpError(404, 'Пользователь не найден.');
      await client.query('DELETE FROM jarvis_web_sessions WHERE actor=$1', [targetId]);
    });
  }

  async bootstrap(actor: string, reset = false): Promise<string> {
    if (!this.allowed.has(actor) || !this.admins.has(actor)) throw new HttpError(403, 'Проверьте Telegram ID администратора и список доступа.');
    const password = randomBytes(24).toString('base64url');
    const salt = randomBytes(16);
    const hash = await this.derive(password, salt);
    await this.transaction(async client => {
      if (!reset) {
        const result = await client.query(
          "INSERT INTO jarvis_accounts(actor,role,password_salt,password_hash,password_role) VALUES($1,'admin',$2,$3,'admin') " +
          'ON CONFLICT(actor) DO UPDATE SET role=EXCLUDED.role,password_salt=$2,password_hash=$3,password_role=EXCLUDED.password_role ' +
          "WHERE jarvis_accounts.password_role IS DISTINCT FROM 'admin'", [actor, salt, hash]);
        if (!result.rowCount) throw new HttpError(409, 'Пароль уже задан. Для смены используйте make reset-admin.');
      } else {
        const result = await client.query(
          "UPDATE jarvis_accounts SET password_salt=$2,password_hash=$3 WHERE actor=$1 AND password_role='admin'",
          [actor, salt, hash]);
        if (!result.rowCount) throw new HttpError(404, 'Сначала выполните make create-admin.');
      }
      await client.query('DELETE FROM jarvis_web_sessions WHERE actor=$1', [actor]);
    });
    return password;
  }
}
