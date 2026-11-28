import type { Pool } from 'pg';
import { readCatalogFiles } from '../config/catalog.ts';
import { compileLegacySnapshot } from '../config/legacy-snapshot.ts';
import { readJson } from '../config/schema.ts';
import type { WorkflowRegistry } from '../config/workflow-registry.ts';
import { compileNativeWorkflow, snapshotNativeWorkflow } from '../config/workflow-v2.ts';

export const cinemaWorkflowId='cinema.search-and-download';
const templateId='cinema';
const legacyGraph='examples/workflows/cinema-search.json';
const connection='examples/services/filmobot.connection.json';
const nativeGraph='examples/workflows/cinema-search-v2.json';

export async function installCinema(pool: Pool, registry: WorkflowRegistry, publishNativeOnFresh = false) {
  const legacy={...await readCatalogFiles(connection),graph:await readJson(legacyGraph)};
  const original=compileLegacySnapshot(legacy,legacyGraph).graph;
  const native=compileNativeWorkflow(await readJson(nativeGraph),registry,nativeGraph);
  if (original.id!==cinemaWorkflowId || native.graph.id!==cinemaWorkflowId) throw new Error('ID установочного workflow «Кино» изменился.');
  const snapshot={...snapshotNativeWorkflow(native),description:'Поиск фильма и передача раздачи в uTorrent.'};
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    // Те же блокировки применяет редактор при выдаче номера версии.
    await client.query('LOCK TABLE jarvis_definitions IN SHARE ROW EXCLUSIVE MODE');
    const existing=await client.query<{revision:number}>(
      'SELECT revision FROM jarvis_workflow_templates WHERE template=$1',[templateId]);
    let revision=existing.rows[0]?.revision;
    if (revision===undefined) {
      const previous=await client.query<{revision:number|null}>(
        'SELECT max(revision) AS revision FROM jarvis_definitions WHERE workflow=$1',[cinemaWorkflowId]);
      const latest=previous.rows[0]?.revision ?? null;
      const catalog=await client.query('SELECT 1 FROM jarvis_workflows WHERE workflow=$1',[cinemaWorkflowId]);
      if (latest===null) {
        await client.query('INSERT INTO jarvis_definitions(workflow,revision,snapshot) VALUES($1,$2,$3)',
          [cinemaWorkflowId,original.revision,legacy]);
      }
      revision=(latest ?? original.revision)+1;
      await client.query('INSERT INTO jarvis_definitions(workflow,revision,snapshot) VALUES($1,$2,$3)',[cinemaWorkflowId,revision,snapshot]);
      const initial=latest===null && !catalog.rowCount ? publishNativeOnFresh ? revision : original.revision : null;
      await client.query('INSERT INTO jarvis_workflows(workflow,published_revision) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [cinemaWorkflowId,initial]);
      await client.query('INSERT INTO jarvis_workflow_templates(template,workflow,revision,activated) VALUES($1,$2,$3,$4)',
        [templateId,cinemaWorkflowId,revision,initial===revision]);
    }
    await client.query('COMMIT');
    return {id:cinemaWorkflowId,revision};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
