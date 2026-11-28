import { executeQueue, type QueueIO, type QueueRow, type QueueResult } from './execute.ts';
import type { QueueCall, QueueInput, QueueOutput } from './ipc.ts';

let nextId = 0;
let started = false;
let pending: { id: number; resolve(data: QueueRow | QueueRow[]): void; reject(error: Error): void } | undefined;

function call<T extends QueueRow | QueueRow[]>(request: QueueCall) {
  return new Promise<T>((resolve, reject) => {
    const id = ++nextId;
    pending = { id, resolve: data => resolve(data as T), reject };
    const message: QueueOutput = { type: 'io', id, call: request };
    process.send!(message);
  });
}

const io: QueueIO = {
  readSheet: (node, doc, sheet) => call<QueueRow[]>(['readSheet', node.id, doc, sheet]),
  updateSheet: (node, doc, sheet, key, row) => call<QueueRow>(['updateSheet', node.id, doc, sheet, key, row]),
  http: (node, method, url, body) => call<QueueRow>(['http', node.id, method, url, body]),
  telegram: (node, chat, text, options) => call<QueueRow>(['telegram', node.id, chat, text, options]),
};

process.on('message', async (message: QueueInput) => {
  if (message.type === 'reply') {
    if (pending?.id !== message.id) return;
    const waiting = pending;
    pending = undefined;
    if ('failed' in message) waiting.reject(new Error('I/O operation failed'));
    else waiting.resolve(message.data);
    return;
  }
  if (started) return;
  started = true;
  let result: QueueResult;
  try {
    result = await executeQueue(message.graph, io, message.settings);
  } catch {
    result = { status: 'failed', steps: 0, trace: [], error: 'Не удалось выполнить граф.' };
  }
  const output: QueueOutput = { type: 'result', result };
  process.send!(output, () => process.disconnect());
});

process.on('disconnect', () => process.exit(0));
