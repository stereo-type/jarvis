import assert from 'node:assert/strict';
import test from 'node:test';
import { readJson } from '../src/config/schema.ts';
import { compileCatalog, normalizeStoredConnection } from '../src/config/catalog.ts';
import { ConnectionResolver, familyTelegramConnection, workflowEnvReference } from '../src/config/connections.ts';
import { sendCinemaCommand } from '../src/cinema/telegram.ts';
import { pollCinemaUpdates } from '../src/cinema/updates.ts';

test('каталог распознаёт полные имена, раскрывает только CFG и описывает ошибки без значений', () => {
  const resolver = new ConnectionResolver({
    JARVIS_CRED_YANDEX_SPEECH__API_KEY: 'private-speech-token',
    JARVIS_CRED_TELEGRAM__BOT_TOKEN: ' ',
    JARVIS_CFG_CINEMA__SEARCH_LIMIT: '5',
    JARVIS_CFG_TELEGRAM___FILMOBOT_ID: 'invalid-setting-sentinel',
    APP_CREDENTIAL_MASTER_KEY: 'private-master-key',
    DATABASE_URL: 'private-db-url',
  });
  const catalog = resolver.catalog();
  assert.deepEqual(catalog.entries, [
    { kind: 'CFG', group: 'CINEMA', field: 'SEARCH_LIMIT', name: 'JARVIS_CFG_CINEMA__SEARCH_LIMIT', present: true, value: '5' },
    { kind: 'CRED', group: 'TELEGRAM', field: 'BOT_TOKEN', name: 'JARVIS_CRED_TELEGRAM__BOT_TOKEN', present: false },
    { kind: 'CRED', group: 'YANDEX_SPEECH', field: 'API_KEY', name: 'JARVIS_CRED_YANDEX_SPEECH__API_KEY', present: true },
  ]);
  assert.equal(catalog.diagnostics[0]?.name, 'JARVIS_CFG_TELEGRAM___FILMOBOT_ID');
  assert.doesNotMatch(JSON.stringify(catalog), /private-|invalid-setting-sentinel/);
  assert.equal(resolver.setting('JARVIS_CRED_YANDEX_SPEECH__API_KEY'), undefined);
  assert.equal(resolver.credential('JARVIS_CFG_CINEMA__SEARCH_LIMIT'), undefined);
  for (const name of ['JARVIS_CFG_CINEMA__SEARCH_LIMIT\n', 'jarvis_CFG_CINEMA__SEARCH_LIMIT', 'JARVIS_CFG_2GROUP__VALUE',
    'JARVIS_CFG_A_B__ONE__TWO', 'JARVIS_CFG_GROUP_FIELD', 'APP_CREDENTIAL_MASTER_KEY']) {
    assert.equal(workflowEnvReference(name), undefined, name);
  }
});

test('Telegram использует общее подключение, закреплённый peer и текущий токен', async () => {
  const env = { JARVIS_CFG_TELEGRAM__FILMOBOT_ID: '2000', JARVIS_CRED_TELEGRAM__BOT_TOKEN: '' };
  const resolver = new ConnectionResolver(env);
  const graphs = ['cinema', 'second'].map(id => ({ id, connection: familyTelegramConnection }));
  const origins: string[] = [];
  const http: typeof fetch = async (input, init) => {
    const request = new URL(String(input));
    origins.push(request.href);
    const body = init?.body as URLSearchParams;
    assert.equal(body.get('chat_id'), '2000');
    return Response.json({ ok: true, result: { message_id: 5, text: body.get('text'), chat: { id: 2000, type: 'private' } } });
  };
  assert.deepEqual(resolver.telegramPeer(), { peer: '2000', username: undefined });
  assert.equal(resolver.list()[0]?.ready, false);
  await assert.rejects(pollCinemaUpdates(env, new AbortController().signal, async () => {}, async () => {}, http));
  assert.deepEqual(origins, []);

  for (const [index, graph] of graphs.entries()) {
    env.JARVIS_CRED_TELEGRAM__BOT_TOKEN = '1000:rotation-' + index;
    const connection = resolver.telegram(graph.connection);
    assert.ok(connection);
    const runInput = { query: graph.id, limit: 1, peer: '3000', origin: 'https://example.invalid' };
    await sendCinemaCommand(connection.token, connection.peer,
      { op: 'search', id: '26812a5b-f532-4df5-abb1-97ab0c8c22bb', query: runInput.query, limit: runInput.limit }, http);
  }
  assert.deepEqual(origins, [
    'https://api.telegram.org/bot1000:rotation-0/sendMessage',
    'https://api.telegram.org/bot1000:rotation-1/sendMessage',
  ]);
  assert.doesNotMatch(JSON.stringify(resolver.list()), /rotation/);
  assert.equal(resolver.telegram('unknown'), undefined);
});

test('v1 переводит архивные ссылки Filmobot, отклоняет ссылки на служебные env и перестановку слотов', async () => {
  const config = await readJson('examples/services/filmobot.connection.json') as Record<string, unknown>;
  const api = await readJson('examples/services/filmobot.openapi.json');
  const old = { ...config, baseUrlEnv: 'FILMOBOT_BASE_URL', credential: { type: 'bearer', tokenEnv: 'FILMOBOT_SERVICE_TOKEN' } };
  assert.deepEqual(compileCatalog(old, api, 'fixture').config, compileCatalog(config, api, 'fixture').config);
  assert.throws(() => compileCatalog({ ...config, baseUrlEnv: 'DATABASE_URL' }, api, 'fixture'), /baseUrlEnv/);
  assert.throws(() => compileCatalog({ ...config, credential: { type: 'bearer', tokenEnv: 'JARVIS_CFG_FILMOBOT__BASE_URL' } }, api, 'fixture'), /tokenEnv/);
});

test('архивный пользовательский v1 использует защищённые имена прежних слотов', async () => {
  const raw=await readJson('examples/services/filmobot.connection.json') as Record<string,unknown>;
  const api=await readJson('examples/services/filmobot.openapi.json');
  const config={...raw,id:'library',baseUrlEnv:'LIBRARY_URL',credential:{type:'bearer',tokenEnv:'LIBRARY_TOKEN'}};
  const {config:stored}=compileCatalog(normalizeStoredConnection(config),api,'fixture');
  assert.equal(stored.baseUrlEnv,'JARVIS_CFG_LEGACY__X4C4942524152595F55524C');
  assert.equal(stored.credential.tokenEnv,'JARVIS_CRED_LEGACY__X4C4942524152595F544F4B454E');
  const resolver=new ConnectionResolver({LIBRARY_URL:'https://old.example',LIBRARY_TOKEN:'old-secret'});
  assert.equal(resolver.bearer(stored.baseUrlEnv,stored.credential.tokenEnv),undefined);
});
