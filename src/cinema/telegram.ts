import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fetchTelegram } from './telegram-fetch.ts';
import { telegramFailure } from './telegram-error.ts';
import { networkReason } from './webhook.ts';

type DeliveryCode = 'transient' | 'rejected' | 'uncertain';

export class TelegramDeliveryError extends Error {
  readonly code: DeliveryCode;

  constructor(code: DeliveryCode, detail='') {
    super(detail || `Telegram delivery: ${code}`);
    this.name = 'TelegramDeliveryError';
    this.code = code;
  }
}

export interface TorrentReceipt {
  command: string;
  digest: string;
  status: 'stored' | 'rejected' | 'uncertain';
}

const commandId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const telegramTimeoutMs = 15_000;
const telegramTextLimit = 4_096;
const uuid = z.string().regex(commandId);
const releaseId = z.string().regex(/^rutor:[1-9]\d{0,15}$/);
const peerCount = z.number().int().safe().nonnegative();

function plainText(limit: number) {
  return z.string().min(1).max(limit).refine(value =>
    Boolean(value.trim()) && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value));
}

const cinemaCommand = z.discriminatedUnion('op', [
  z.object({ op: z.literal('search'), id: uuid, query: plainText(200), limit: z.number().int().min(1).max(5) }).strict(),
  z.object({ op: z.literal('select'), id: uuid, searchId: uuid, releaseId }).strict(),
]);

const publicRelease = z.object({
  releaseId, title: plainText(512), size: plainText(64), seeds: peerCount, leeches: peerCount,
}).strict();
const releases = z.array(publicRelease).max(5).refine(items =>
  new Set(items.map(item => item.releaseId)).size === items.length);
const cinemaReply = z.union([
  z.object({
    op: z.literal('search'), id: uuid, ok: z.literal(true), searchId: uuid,
    expiresAt: z.string().datetime().regex(/T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/), releases,
  }).strict(),
  z.object({ op: z.literal('select'), id: uuid, ok: z.literal(true), submissionId: uuid }).strict(),
  z.object({
    op: z.enum(['search', 'select']), id: uuid, ok: z.literal(false),
    code: z.enum(['SEARCH_UNAVAILABLE', 'SELECTION_EXPIRED', 'HANDOFF_UNCERTAIN', 'REQUEST_IN_PROGRESS', 'HANDOFF_REJECTED']),
  }).strict(),
]);

export type CinemaCommand = z.infer<typeof cinemaCommand>;
export type CinemaReply = z.infer<typeof cinemaReply>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validPeer(peerId: string): boolean {
  return /^[1-9]\d{0,15}$/.test(peerId) && Number.isSafeInteger(Number(peerId));
}

function privatePeer(chat: unknown, peerId: string): boolean {
  return record(chat) && chat.type === 'private' && chat.id === Number(peerId);
}

interface TelegramAnswer {
  response: Response;
  payload: unknown;
  method: string;
}

function returnedMessage({ response, payload, method }: TelegramAnswer, ambiguous: DeliveryCode, token:string): Record<string, unknown> {
  const failure=(code:DeliveryCode)=>new TelegramDeliveryError(code,telegramFailure(method,response.status,payload,token));
  if (record(payload) && payload.ok === false && payload.error_code === response.status) {
    if (response.status === 429) throw failure('transient');
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      throw failure('rejected');
    }
  }
  if (!response.ok || !record(payload) || payload.ok !== true || !record(payload.result)) {
    throw failure(ambiguous);
  }
  return payload.result;
}

async function sendPinned(
  token: string, peerId: string, method: 'sendDocument' | 'sendMessage', body: FormData | URLSearchParams,
  fetchImpl: typeof fetch, peerUsername?: string, stop?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token) || !validPeer(peerId))
    throw new TelegramDeliveryError('rejected','Запрос не отправлен · недопустимый формат токена Jarvis или ID Filmobot');
  body.set('chat_id', peerId);
  const deadline = AbortSignal.timeout(telegramTimeoutMs);
  const signal = stop ? AbortSignal.any([deadline, stop]) : deadline;
  async function post(method: 'sendDocument' | 'sendMessage', form: FormData | URLSearchParams, ambiguous: DeliveryCode): Promise<TelegramAnswer> {
    try {
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', body: form, redirect: 'error', signal,
      });
      return { response, method, payload: await response.json().catch(()=>null) };
    } catch (error) {
      throw new TelegramDeliveryError(ambiguous,'Telegram '+method+' · '+(networkReason(error)??'HTTP-ответ не получен'));
    }
  }

  let reply = await post(method, body, 'uncertain');
  if (peerUsername && /^@[a-zA-Z0-9_]{1,32}$/.test(peerUsername) && reply.response.status === 400 &&
      record(reply.payload) && reply.payload.ok === false && reply.payload.error_code === 400 &&
      reply.payload.description === 'Bad Request: chat not found') {
    // A username can change owners. Only a neutral greeting may be sent to that address.
    const greeting = new URLSearchParams({ chat_id: peerUsername, text: 'Hello.' });
    const opened = returnedMessage(await post('sendMessage', greeting, 'transient'), 'transient',token);
    if (!privatePeer(opened.chat, peerId)) throw new TelegramDeliveryError('rejected','Telegram sendMessage · ID чата по username не совпал с ID Filmobot');
    reply = await post(method, body, 'uncertain');
  }
  const message = returnedMessage(reply, 'uncertain',token);
  if (!privatePeer(message.chat, peerId) ||
      typeof message.message_id !== 'number' || !Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
    throw new TelegramDeliveryError('uncertain','Telegram '+method+' · ответ не подтвердил ID получателя или сообщения');
  }
  return message;
}

export async function sendTorrentDocument(
  token: string, peerId: string, command: string, digest: string, bytes: Buffer,
  fetchImpl: typeof fetch = fetchTelegram, peerUsername?: string, stop?: AbortSignal,
): Promise<void> {
  if (!commandId.test(command) || !sha256.test(digest) || !bytes.length ||
      createHash('sha256').update(bytes).digest('hex') !== digest) throw new TelegramDeliveryError('rejected');
  const caption = `jarvis.torrent/1 ${command} ${digest}`;
  const body = new FormData();
  body.set('caption', caption);
  body.set('document', new Blob([new Uint8Array(bytes)], { type: 'application/x-bittorrent' }), `${command}.torrent`);
  const message = await sendPinned(token, peerId, 'sendDocument', body, fetchImpl, peerUsername, stop);
  if (message.caption !== caption || !record(message.document) || typeof message.document.file_id !== 'string' ||
      !message.document.file_id) {
    throw new TelegramDeliveryError('uncertain');
  }
}

export async function sendCinemaCommand(
  token: string, peerId: string, request: CinemaCommand, fetchImpl: typeof fetch = fetchTelegram, peerUsername?: string, stop?: AbortSignal,
): Promise<void> {
  const parsed = cinemaCommand.safeParse(request);
  if (!parsed.success) throw new TelegramDeliveryError('rejected');
  const text = 'jarvis.cinema/1 ' + JSON.stringify(parsed.data);
  const body = new URLSearchParams({ text, link_preview_options: '{"is_disabled":true}' });
  const message = await sendPinned(token, peerId, 'sendMessage', body, fetchImpl, peerUsername, stop);
  if (message.text !== text) throw new TelegramDeliveryError('uncertain');
}

export async function sendFilmobotPing(token:string,peer:string,id:string,http=fetchTelegram,username?:string) {
  if (!commandId.test(id)) throw new Error('Некорректный ID проверки');
  const text='jarvis.ping/1 '+id;
  const message=await sendPinned(token,peer,'sendMessage',new URLSearchParams({text}),http,username);
  if (message.text!==text) throw new TelegramDeliveryError('uncertain','Telegram sendMessage · возвращённый текст не совпал с отправленным ping');
}

export function filmobotPong(update:unknown,peer:string) {
  const text=peerText(update,peer);
  if (!text?.startsWith('filmobot.pong/1 ')) return;
  const id=text.slice('filmobot.pong/1 '.length);
  return commandId.test(id)?id:undefined;
}

function peerText(update: unknown, peerId: string): string | null {
  if (!validPeer(peerId) || !record(update) || !record(update.message)) return null;
  const message = update.message;
  if (!privatePeer(message.chat, peerId) || !record(message.from) || message.from.id !== Number(peerId) ||
      message.from.is_bot !== true || typeof message.text !== 'string' ||
      Object.keys(message).some(key => key.startsWith('forward_')) || 'is_automatic_forward' in message ||
      'sender_chat' in message || 'via_bot' in message || 'sender_business_bot' in message ||
      'business_connection_id' in message) return null;

  return message.text;
}

export function parseCinemaReply(update: unknown, peerId: string): CinemaReply | null {
  const text = peerText(update, peerId);
  const prefix = 'filmobot.cinema/1 ';
  if (!text || text.length > telegramTextLimit || !text.startsWith(prefix)) return null;
  try {
    const parsed = cinemaReply.safeParse(JSON.parse(text.slice(prefix.length)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseTorrentReceipt(update: unknown, peerId: string): TorrentReceipt | null {
  const text = peerText(update, peerId);
  if (!text) return null;
  const fields = text.split(' ');
  const [protocol, command, digest, status] = fields;
  if (fields.length !== 4 || protocol !== 'filmobot.torrent/1' ||
      !command || !commandId.test(command) || !digest || !sha256.test(digest) ||
      (status !== 'stored' && status !== 'rejected' && status !== 'uncertain')) return null;
  return { command, digest, status };
}
