import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  type CinemaCommand, parseCinemaReply, parseTorrentReceipt, sendCinemaCommand, sendTorrentDocument, TelegramDeliveryError,
} from '../src/cinema/telegram.ts';

const token = '91:mock-token';
const peer = '7000001234';
const chat = { id: Number(peer), type: 'private' };
const from = { id: Number(peer), is_bot: true };
const bytes = Buffer.from([0x64, 0xff, 0, 0x65]);
const command = 'abcdef12-3456-4789-8123-456789abcdef';
const digest = createHash('sha256').update(bytes).digest('hex');
const caption = `jarvis.torrent/1 ${command} ${digest}`;
const stored = `filmobot.torrent/1 ${command} ${digest} stored`;
const receipt = { from, chat, text: stored };
const sent = { message_id: 72, chat, caption, document: { file_id: 'tg-file' } };

test('sendDocument загружает исходные байты с точной подписью в личный чат Filmobot', async () => {
  let calls = 0;
  const request: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(url, `https://api.telegram.org/bot${token}/sendDocument`);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.ok(init?.body instanceof FormData);
    assert.equal(init.body.get('chat_id'), peer);
    assert.equal(init.body.get('caption'), caption);
    const document = init.body.get('document');
    assert.ok(document instanceof File);
    assert.equal(document.name, `${command}.torrent`);
    assert.equal(document.type, 'application/x-bittorrent');
    assert.deepEqual(Buffer.from(await document.arrayBuffer()), bytes);
    return Response.json({ ok: true, result: sent });
  };
  await sendTorrentDocument(token, peer, command, digest, bytes, request);
  assert.equal(calls, 1);
});

function deliveryCode(code: TelegramDeliveryError['code']) {
  return (error: unknown) => error instanceof TelegramDeliveryError && error.code === code &&
    !error.message.includes(token) && error.cause === undefined;
}

test('диагностика сохраняет ответ Bot API, retry_after и HTTP-статус прокси', async()=>{
  const invalid=Response.json({ok:false,error_code:429,description:'Too Many Requests: '+token+'\nhttps://proxy.invalid/secret',
    parameters:{retry_after:3}},{status:429});
  const send=(response:Response)=>sendTorrentDocument(token,peer,command,digest,bytes,async()=>response);
  await assert.rejects(send(invalid),(e:TelegramDeliveryError)=>e.code==='transient' &&
    e.message==='Telegram sendDocument · HTTP 429 · error_code=429 · Too Many Requests: [скрыто] [URL] · retry_after=3 с');
  await assert.rejects(send(new Response('<html>secret</html>',{status:502})),(e:TelegramDeliveryError)=>
    e.code==='uncertain' && e.message==='Telegram sendDocument · HTTP 502 · ответ без описания ошибки Bot API');
});

test('при первом контакте только приветствие идёт по username, обе попытки отправки файла адресованы числовому ID', async () => {
  const username = '@cinema_bot';
  const missing = () => Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, { status: 400 });
  for (const openedChat of [chat, { ...chat, id: 42 }, { ...chat, type: 'group' }]) {
    const calls: string[] = [];
    const request: typeof fetch = async (url, init) => {
      const method = String(url).split('/').pop()!;
      calls.push(method);
      if (method === 'sendMessage') {
        assert.ok(init?.body instanceof URLSearchParams);
        assert.deepEqual([...init.body], [['chat_id', username], ['text', 'Hello.']]);
        return Response.json({ ok: true, result: { message_id: 1, chat: openedChat, text: 'Hello.' } });
      }
      assert.ok(init?.body instanceof FormData);
      assert.equal(init.body.get('chat_id'), peer);
      assert.equal(init.body.get('caption'), caption);
      assert.ok(init.body.get('document') instanceof File);
      return calls.length === 1 ? missing() : Response.json({ ok: true, result: sent });
    };
    const delivery = sendTorrentDocument(token, peer, command, digest, bytes, request, username);
    if (openedChat === chat) {
      await delivery;
      assert.deepEqual(calls, ['sendDocument', 'sendMessage', 'sendDocument']);
    } else {
      await assert.rejects(delivery, deliveryCode('rejected'));
      assert.deepEqual(calls, ['sendDocument', 'sendMessage']);
    }
  }
});

test('инициализация через username требует точного ответа 400 о неизвестном чате', async () => {
  for (const [status, errorCode, description, username, expected] of [
    [400, 400, 'Bad Request: other', '@cinema_bot', 'rejected'],
    [400, 403, 'Bad Request: chat not found', '@cinema_bot', 'uncertain'],
    [500, 500, 'Bad Request: chat not found', '@cinema_bot', 'uncertain'],
    [400, 400, 'Bad Request: chat not found', undefined, 'rejected'],
  ] as const) {
    let calls = 0;
    const request: typeof fetch = async () => {
      calls++;
      return Response.json({ ok: false, error_code: errorCode, description }, { status });
    };
    await assert.rejects(sendTorrentDocument(token, peer, command, digest, bytes, request, username), deliveryCode(expected));
    assert.equal(calls, 1);
  }
});

test('ошибка или неполный ответ Telegram не подтверждают доставку', async () => {
  const failed = (status: number) => Response.json({ ok: false, error_code: status, description: token }, { status });
  for (const [code, response] of [
    ['rejected', failed(403)], ['transient', failed(429)], ['uncertain', failed(500)],
    ['uncertain', failed(408)], ['uncertain', new Response('invalid response')],
    ['uncertain', Response.json({ ok: true, result: { ...sent, chat: { ...chat, id: 42 } } })],
    ['uncertain', Response.json({ ok: true, result: { ...sent, chat: { ...chat, type: 'group' } } })],
    ['uncertain', Response.json({ ok: true, result: { ...sent, caption: '', document: {} } })],
  ] as const) {
    await assert.rejects(sendTorrentDocument(token, peer, command, digest, bytes, async () => response), deliveryCode(code));
  }
  await assert.rejects(sendTorrentDocument(token, peer, command, digest, bytes, async () => {
    throw new TypeError(`network failure /bot${token}`);
  }), deliveryCode('uncertain'));
});

test('недопустимые адресаты, идентификаторы и несовпадающий digest отклоняются до обращения в сеть', async () => {
  let calls = 0;
  const request: typeof fetch = async () => { calls++; return new Response(); };
  for (const [recipient, id, hash] of [
    ['@bot', command, digest], ['-123', command, digest], ['9007199254740992', command, digest],
    [peer, command.toUpperCase(), digest], [peer, command, '0'.repeat(64)], [peer, command, digest.toUpperCase()],
  ] as const) {
    await assert.rejects(sendTorrentDocument(token, recipient, id, hash, bytes, request), deliveryCode('rejected'));
  }
  assert.equal(calls, 0);
});

test('принимаются три статуса только в собственном сообщении бота из его личного чата', () => {
  for (const status of ['stored', 'rejected', 'uncertain']) {
    const text = `filmobot.torrent/1 ${command} ${digest} ${status}`;
    assert.deepEqual(parseTorrentReceipt({ message: { from, chat, text } }, peer), { command, digest, status });
  }
  for (const fields of [
    { from: { ...from, id: 41 } }, { from: { ...from, is_bot: false } }, { from: undefined },
    { chat: { ...chat, id: 42 } }, { chat: { ...chat, type: 'group' } },
    { forward_origin: { type: 'user' } }, { forward_date: 1 }, { is_automatic_forward: true },
    { via_bot: from }, { sender_chat: chat }, { business_connection_id: 'business' },
  ]) assert.equal(parseTorrentReceipt({ message: { ...receipt, ...fields } }, peer), null);

  for (const update of [null, [], {}, { edited_message: receipt }, { channel_post: receipt },
    { business_message: receipt }, { callback_query: { message: receipt } }]) {
    assert.equal(parseTorrentReceipt(update, peer), null);
  }
  assert.equal(parseTorrentReceipt({ message: receipt }, '@filmobot'), null);
});

test('парсер требует точный протокол квитанции, UUID, digest и статус', () => {
  for (const text of [
    caption, stored.toUpperCase(), stored + '\n', ' ' + stored, stored + ' ',
    stored.replace('/1', '/2'), stored.replace(command, command.toUpperCase()),
    stored.replace(command, 'not-a-uuid'), stored.replace(digest, digest.slice(1)),
    stored.replace('stored', 'delivered'), stored.replace(' stored', '  stored'),
  ]) assert.equal(parseTorrentReceipt({ message: { ...receipt, text } }, peer), null);
});

const searchId = 'd32d4f74-1d42-41fa-ad19-5f970943dc91';
const search: CinemaCommand = { op: 'search', id: command, query: 'Кино', limit: 5 };
const select: CinemaCommand = { op: 'select', id: command, searchId, releaseId: 'rutor:107' };
const release = { releaseId: 'rutor:107', title: 'Кино', size: '1.38 GB', seeds: 12, leeches: 0 };
const searchResult = { op: 'search', id: command, ok: true, expiresAt: '2026-11-28T09:14:00Z', searchId, releases: [release] };

function replyUpdate(payload: unknown, fields = {}) {
  return { message: { chat, from, text: 'filmobot.cinema/1 ' + JSON.stringify(payload), ...fields } };
}

test('типизированные команды отправляются по числовому ID, username получает только приветствие', async () => {
  for (const action of [search, select]) {
    const destinations: string[] = [];
    const request: typeof fetch = async (url, init) => {
      assert.equal(url, `https://api.telegram.org/bot${token}/sendMessage`);
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.body instanceof URLSearchParams);
      destinations.push(init.body.get('chat_id')!);
      const text = init.body.get('text');
      if (destinations.length === 2) {
        assert.equal(text, 'Hello.');
      } else {
        assert.equal(text, 'jarvis.cinema/1 ' + JSON.stringify(action));
        if (destinations.length === 1) {
          return Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, { status: 400 });
        }
      }
      return Response.json({ ok: true, result: { message_id: 55, chat, text } });
    };
    await sendCinemaCommand(token, peer, action, request, '@cinema_bot');
    assert.deepEqual(destinations, [peer, '@cinema_bot', peer]);
  }
});

test('неоднозначная отправка команды не повторяется и не переходит на username', async () => {
  for (const [code, respond] of [
    ['uncertain', () => { throw new Error(token); }],
    ['uncertain', () => Response.json({ ok: true, result: { message_id: 55, chat, text: 'altered' } })],
    ['transient', () => Response.json({ ok: false, error_code: 429 }, { status: 429 })],
    ['rejected', () => Response.json({ ok: false, error_code: 403 }, { status: 403 })],
  ] as const) {
    let calls = 0;
    await assert.rejects(sendCinemaCommand(token, peer, select, async () => { calls++; return respond(); }, '@cinema_bot'), deliveryCode(code));
    assert.equal(calls, 1);
  }
});

test('некорректные команды поиска и выбора отклоняются до отправки', async () => {
  let calls = 0;
  for (const invalid of [
    { ...search, url: 'https://example.test' }, { ...search, query: '  ' }, { ...search, query: 'a\nb' },
    { ...search, query: 'a'.repeat(201) }, { ...search, id: command.toUpperCase() }, { ...search, limit: 0 },
    { ...search, limit: 1.5 }, { ...search, limit: 6 }, { ...select, searchId: 'no-uuid' },
    { ...select, releaseId: 'rutor:12/../44' }, { ...select, releaseId: 'https://example.test/12' },
  ]) {
    await assert.rejects(sendCinemaCommand(token, peer, invalid as CinemaCommand, async () => { calls++; return new Response(); }), deliveryCode('rejected'));
  }
  assert.equal(calls, 0);
});

test('принимаются результаты поиска и отправки и типизированные ошибки только от доверенного бота', () => {
  for (const value of [
    searchResult, { ...searchResult, releases: [] }, { op: 'select', id: command, ok: true, submissionId: searchId },
    ...['SEARCH_UNAVAILABLE', 'SELECTION_EXPIRED', 'HANDOFF_UNCERTAIN', 'REQUEST_IN_PROGRESS', 'HANDOFF_REJECTED']
      .map(code => ({ op: 'select', id: command, ok: false, code })),
  ]) assert.deepEqual(parseCinemaReply(replyUpdate(value), peer), value);

  for (const fields of [
    { chat: { ...chat, type: 'group' } }, { chat: { ...chat, id: 22 } }, { from: { ...from, id: 41 } },
    { from: { ...from, is_bot: false } }, { forward_origin: {} }, { forward_from: from }, { via_bot: from },
    { business_connection_id: 'test' }, { sender_chat: chat }, { text: 'filmobot.cinema/2 {}' },
    { text: 'filmobot.cinema/1 {' }, { text: 'filmobot.cinema/1 ' + ' '.repeat(4096) + JSON.stringify(searchResult) },
  ]) assert.equal(parseCinemaReply(replyUpdate(searchResult, fields), peer), null);
  assert.equal(parseCinemaReply({ edited_message: replyUpdate(searchResult).message }, peer), null);
});

test('ответы требуют точной схемы, календарной даты UTC и допустимых полей релиза', () => {
  for (const invalid of [
    { ...searchResult, expiresAt: '2026-02-30T12:00:00Z' }, { ...searchResult, expiresAt: '2026-11-28T09:14:00' },
    { ...searchResult, searchId: 'not-a-uuid' }, { ...searchResult, query: 'extra' },
    { ...searchResult, releases: Array(6).fill(release) }, { ...searchResult, releases: [release, release] },
    ...[{ infoHash: digest }, { title: '' }, { title: 'a\u202eb' }, { size: 'x'.repeat(65) }, { releaseId: '12' },
      { seeds: -1 }, { leeches: Number.MAX_SAFE_INTEGER + 1 }]
      .map(fields => ({ ...searchResult, releases: [{ ...release, ...fields }] })),
    { op: 'select', id: command, ok: true, submissionId: 'abc' },
    { op: 'select', id: command, ok: false, code: 'UNKNOWN_CODE' },
    { op: 'search', id: command, ok: false, code: 'SEARCH_UNAVAILABLE', detail: token },
  ]) assert.equal(parseCinemaReply(replyUpdate(invalid), peer), null);
});
