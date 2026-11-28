import type { QueueIO, QueueResult, QueueRow } from './execute.ts';
import type { QueueGraph } from './graph.ts';

export type QueueCall =
  | ['readSheet', nodeId: string, doc: string, sheet: string]
  | ['updateSheet', nodeId: string, doc: string, sheet: string, key: string, row: QueueRow]
  | ['http', nodeId: string, method: string, url: string, body: unknown]
  | ['telegram', nodeId: string, chat: string, text: string, options: QueueRow];

export type QueueInput =
  | { type: 'start'; graph: QueueGraph; settings: Record<string, string> }
  | { type: 'reply'; id: number; data: QueueRow | QueueRow[] }
  | { type: 'reply'; id: number; failed: true };

export type QueueOutput =
  | { type: 'io'; id: number; call: QueueCall }
  | { type: 'result'; result: QueueResult };

export async function queueOperation(io: QueueIO, nodes: ReadonlyMap<string, QueueGraph['nodes'][number]>, call: QueueCall) {
  const node = nodes.get(call[1]);
  switch (call[0]) {
    case 'readSheet':
      if (node?.type === 'n8n.googleSheets' && node.parameters.operation !== 'update') {
        return io.readSheet(node, call[2], call[3]);
      }
      break;
    case 'updateSheet':
      if (node?.type === 'n8n.googleSheets' && node.parameters.operation === 'update') {
        return io.updateSheet(node, call[2], call[3], call[4], call[5]);
      }
      break;
    case 'http':
      if (node?.type === 'n8n.httpRequest' && node.parameters.method === call[2]) {
        return io.http(node, call[2], call[3], call[4]);
      }
      break;
    case 'telegram':
      if (node?.type === 'n8n.telegram') return io.telegram(node, call[2], call[3], call[4]);
      break;
  }
  throw new Error('Invalid queue operation');
}
