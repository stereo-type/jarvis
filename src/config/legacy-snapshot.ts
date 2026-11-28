import { compileCatalog, normalizeStoredConnection } from './catalog.ts';
import { compileWorkflow } from './workflow.ts';

export type LegacySnapshot = {graph: unknown; config?: unknown; api?: unknown};

export function compileLegacySnapshot(snapshot: LegacySnapshot, source: string) {
  const catalog = snapshot.config === undefined && snapshot.api === undefined
    ? undefined
    : compileCatalog(normalizeStoredConnection(snapshot.config), snapshot.api, source);
  const graph = compileWorkflow(snapshot.graph, catalog ?? {service: '', major: 0, operations: new Map()}, source);
  return {catalog, graph};
}
