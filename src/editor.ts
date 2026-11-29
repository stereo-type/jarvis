import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { compileLegacySnapshot } from './config/legacy-snapshot.ts';
import { id } from './config/schema.ts';
import { ConnectionResolver } from './config/connections.ts';
import type { LegacySnapshot } from './config/legacy-snapshot.ts';
import { qualifiedName, workflowRegistry, WorkflowRegistry } from './config/workflow-registry.ts';
import { compileNativeWorkflow, snapshotNativeWorkflow, WorkflowCompileError, type NativeWorkflowSnapshot } from './config/workflow-v2.ts';
import { nativeEdge, nativeNode, nativeWorkflow } from './config/workflow-v2-schema.ts';
import { HttpError } from './telegram/auth.ts';
import { importQueue, queueGraph, validateQueue, type QueueGraph } from './n8n/graph.ts';

const point = z.number().finite().min(-100000).max(100000);
const draftGraph = z.object({
  schemaVersion: z.literal('jarvis.workflow/v1'), id: z.string(), revision: z.number().int().nonnegative(),
  title: z.string(), entry: z.string(), nodes: z.array(z.object({
    id, type: z.enum(['ui.form','service.call','flow.hasItems','ui.choice','ui.result']),
    position: z.tuple([point, point]), on: z.record(id).optional(),
  }).passthrough()).max(300),
}).strict().refine(g => new Set(g.nodes.map(n => n.id)).size === g.nodes.length, 'Повторяется ID узла');
const nativeDraft = nativeWorkflow.extend({ nodes: z.array(nativeNode).max(300), edges: z.array(nativeEdge).max(3000) });
const editableGraph = z.union([draftGraph, nativeDraft, queueGraph]);
type Graph = z.infer<typeof editableGraph>;
type Snapshot = LegacySnapshot & {graph: Graph; description?: string}
  & Partial<Omit<NativeWorkflowSnapshot, 'graph'>>;
const workflowId = z.string().max(100).regex(/^[A-Za-z][\w.-]*$/);
const metadata = z.object({title: z.string().trim().min(1).max(200), description: z.string().trim().max(2000)});
const newWorkflow = metadata.extend({
  id: workflowId,
  description: metadata.shape.description.default(''),
  schemaVersion: z.enum(['jarvis.workflow/v1','jarvis.workflow/v2']).default('jarvis.workflow/v1'),
  graph: nativeDraft.optional(),
}).strict();

function publicationStatus(row: Row) {
  return row.publishedRevision !== null ? 'published' : row.revision === 0 ? 'draft' : 'unpublished';
}

function checkedSnapshot(
  snapshot: Snapshot, workflow: string, registry: WorkflowRegistry, connections: ConnectionResolver,
): Snapshot {
  try {
    if (snapshot.graph.schemaVersion === 'jarvis.workflow/v2') {
      const graph = compileNativeWorkflow(snapshot.graph, registry, workflow, id=>connections.operationProviders(id));
      return { ...snapshot, ...snapshotNativeWorkflow(graph) };
    }
    if (snapshot.graph.schemaVersion === 'jarvis.n8n/v1') validateQueue(snapshot.graph);
    else compileLegacySnapshot(snapshot, workflow);
    return snapshot;
  } catch (err) {
    if (err instanceof WorkflowCompileError) throw err;
    throw new HttpError(422, err instanceof Error ? err.message : 'Некорректный граф');
  }
}

function forRevision(graph: Graph, revision: number): Graph {
  return graph.schemaVersion === 'jarvis.workflow/v2' ? graph : { ...graph, revision };
}

async function setPublication(db: PoolClient, workflow: string, revision: number | null, actor: string) {
  await db.query('UPDATE jarvis_workflows SET published_revision=$2 WHERE workflow=$1', [workflow, revision]);
  await db.query('UPDATE jarvis_workflow_templates SET activated=true WHERE workflow=$1 AND revision=$2', [workflow, revision]);
  await db.query('INSERT INTO jarvis_workflow_publications(workflow,revision,actor) VALUES($1,$2,$3)', [workflow, revision, actor]);
}
const cursor = z.object({ revision: z.number().int().nonnegative(), version: z.string().uuid().nullable() });
type Row = {
  revision: number; latestRevision: number; snapshot: Snapshot | null;
  version: string | null; draft: Graph | null; base: number | null;
  publishedRevision: number | null; description: string;
};
async function lookup(db: Pool | PoolClient, workflow: string) {
  const {rows} = await db.query<Row>(`SELECT coalesce(d.revision,0) AS revision, d.snapshot, w.version, w.graph AS draft,
    w.base_revision AS base, g.published_revision AS "publishedRevision", coalesce(g.description,'') AS description,
    coalesce((SELECT max(revision) FROM jarvis_definitions WHERE workflow=k.workflow),0) AS "latestRevision"
    FROM (VALUES ($1::text)) AS k(workflow)
    LEFT JOIN jarvis_workflow_drafts w ON w.workflow=k.workflow
    LEFT JOIN jarvis_workflows g ON g.workflow=k.workflow
    LEFT JOIN LATERAL (
      SELECT v.revision,v.snapshot FROM jarvis_editor_definitions v WHERE v.workflow=k.workflow
      AND (w.graph IS NULL OR v.snapshot->'graph'->>'schemaVersion'=w.graph->>'schemaVersion')
      ORDER BY (CASE WHEN v.revision=g.published_revision AND (
        v.snapshot->'graph'->>'schemaVersion'='jarvis.workflow/v2' OR EXISTS (
          SELECT 1 FROM jarvis_workflow_templates t WHERE t.workflow=v.workflow AND t.activated
        )
      ) THEN 1 ELSE 0 END) DESC, v.revision DESC LIMIT 1
    ) d ON true
    WHERE d.revision IS NOT NULL OR w.version IS NOT NULL`, [workflow]);
  return rows[0];
}
async function current(db: Pool | PoolClient, workflow: string) {
  const row=await lookup(db,workflow);
  if(!row)throw new HttpError(404,'Workflow не найден.');
  return row;
}
function document(row: Row, registry: WorkflowRegistry) {
  const graph=row.draft ?? row.snapshot!.graph;
  const catalog = graph.schemaVersion!=='jarvis.workflow/v1' || row.snapshot?.config === undefined
    ? undefined
    : compileLegacySnapshot(row.snapshot, 'каталог workflow').catalog;
  return {
    id: graph.id, title: graph.title, description: row.description, status: publicationStatus(row),
    revision: row.revision, version: row.version, base: row.base ?? row.revision,
    publishedRevision: row.publishedRevision, hasDraft: row.draft !== null, graph,
    ...(graph.schemaVersion === 'jarvis.workflow/v2' && { blocks: registry.blocks() }),
    operations: graph.schemaVersion === 'jarvis.workflow/v2' ? registry.operations() : catalog ? [...catalog.operations].map(([operationId, op]) => ({
      operationId, service: catalog.service, apiMajor: catalog.major,
      inputs: [...op.input].map(([key, shape]) => ({key, type: shape.type, required: op.required.has(key)})),
    })) : [],
  };
}

export class WorkflowEditor {
  private pool: Pool;
  private registry: WorkflowRegistry;
  private readonly connections: ConnectionResolver;
  constructor(pool: Pool, registry = workflowRegistry, connections = new ConnectionResolver()) {
    this.pool = pool;
    this.registry = registry;
    this.connections = connections;
  }

  async list() {
    return (await this.pool.query(`WITH latest AS (SELECT DISTINCT ON (workflow) workflow,revision,snapshot
      FROM jarvis_editor_definitions ORDER BY workflow, revision DESC)
      SELECT workflow AS id, coalesce(revision,0) AS revision, coalesce(w.graph,d.snapshot->'graph')->>'title' AS title,
        coalesce(g.description,'') AS description, g.published_revision AS "publishedRevision", w.graph IS NOT NULL AS "hasDraft",
        CASE WHEN g.published_revision IS NOT NULL THEN 'published' WHEN revision IS NULL THEN 'draft' ELSE 'unpublished' END AS status
      FROM latest d FULL JOIN jarvis_workflow_drafts w USING(workflow)
      LEFT JOIN jarvis_workflows g USING(workflow) ORDER BY workflow`)).rows;
  }
  async published(workflow?: string) {
    const {rows} = await this.pool.query(`SELECT d.workflow AS id, d.revision,
      d.snapshot->'graph'->>'title' AS title, coalesce(d.snapshot->>'description','') AS description,
      d.snapshot->'graph'->>'schemaVersion' AS "schemaVersion"
      FROM jarvis_workflows g JOIN jarvis_definitions d ON d.workflow=g.workflow AND d.revision=g.published_revision
      WHERE ($1::text IS NULL OR d.workflow=$1) ORDER BY d.workflow`, [workflow ?? null]);
    const cards=rows.map(({schemaVersion,...card})=>schemaVersion==='jarvis.workflow/v2' ? {...card,schemaVersion} : card);
    if (workflow !== undefined) {
      if (!cards[0]) throw new HttpError(404,'Workflow не найден.');
      return cards[0];
    }
    return cards;
  }

  async create(input: unknown) {
    const {id, title, description, schemaVersion, graph: source} = newWorkflow.parse(input);
    if (schemaVersion==='jarvis.workflow/v2' && !qualifiedName.safeParse(id).success)
      throw new HttpError(400,'Используйте ID из латинских букв, цифр, дефисов и точек между сегментами.');
    if (source && (schemaVersion!=='jarvis.workflow/v2' || id!==source.id))
      throw new HttpError(400,'ID или формат workflow не совпадает.');
    return this.edit(async client => {
      if (await lookup(client,id)) throw new HttpError(409,'ID занят другим workflow.');
      const inserted = await client.query('INSERT INTO jarvis_workflows(workflow,description) VALUES($1,$2) ON CONFLICT DO NOTHING', [id,description]);
      if (!inserted.rowCount) throw new HttpError(409,'ID занят другим workflow.');
      const graph: Graph = source ? {...source,title} : schemaVersion === 'jarvis.workflow/v2'
        ? {schemaVersion, id, title, entry:'start', nodes:[], edges:[], triggers:[{id:'manual',type:'manual'}]}
        : {schemaVersion, id, revision:0, title, entry:'start', nodes:[]};
      await saveDraft(client,id,0,graph);
      return document(await current(client,id), this.registry);
    });
  }

  async update(workflow: string, input: unknown) {
    const expected = cursor.merge(metadata.partial()).strict().parse(input);
    return this.edit(async client => {
      const row = await current(client,workflow);
      checkCursor(row,expected);
      if (row.base !== null && row.base !== row.revision)
        throw new HttpError(409,'Опубликована новая ревизия. Экспортируйте нужные правки и сбросьте старый черновик.');
      const graph = row.draft ?? row.snapshot!.graph;
      await client.query('UPDATE jarvis_workflows SET description=$2 WHERE workflow=$1',
        [workflow,expected.description ?? row.description]);
      await saveDraft(client,workflow,row.revision,{...graph,title:expected.title ?? graph.title});
      return document(await current(client,workflow), this.registry);
    });
  }

  async validate(workflow: string, input: unknown) {
    const expected = cursor.extend({graph:editableGraph.optional()}).strict().parse(input);
    const row = await current(this.pool,workflow);
    checkCursor(row,expected);
    const graph = expected.graph ?? row.draft ?? row.snapshot!.graph;
    if (graph.id!==workflow || graph.schemaVersion!==(row.draft ?? row.snapshot!.graph).schemaVersion)
      throw new HttpError(400,'ID или формат workflow не совпадает.');
    checkedSnapshot({...row.snapshot,graph:forRevision(graph,Math.max(1,row.revision+1))},workflow,this.registry,this.connections);
    return {valid:true};
  }

  async revisions(workflow: string, revision?: number) {
    await current(this.pool,workflow);
    if (revision !== undefined) {
      const {rows} = await this.pool.query<{snapshot:Snapshot}>('SELECT snapshot FROM jarvis_definitions WHERE workflow=$1 AND revision=$2',[workflow,revision]);
      if (!rows[0]) throw new HttpError(404,'Ревизия не найдена.');
      return {revision,graph:rows[0].snapshot.graph,description:rows[0].snapshot.description ?? ''};
    }
    const {rows} = await this.pool.query(`SELECT revision,snapshot->'graph'->>'title' AS title,
      coalesce(snapshot->>'description','') AS description, coalesce(revision=published_revision,false) AS active,
      EXISTS (SELECT 1 FROM jarvis_workflow_templates t WHERE t.workflow=d.workflow AND t.revision=d.revision AND NOT t.activated) AS prepared
      FROM jarvis_definitions d JOIN jarvis_workflows USING(workflow) WHERE workflow=$1 ORDER BY revision DESC`,[workflow]);
    return rows;
  }

  async changePublication(workflow: string, actor: string, action: 'publish'|'unpublish', input: unknown) {
    const expected = z.object({publishedRevision: z.number().int().positive().nullable(),
      revision: z.number().int().positive().optional()}).strict().parse(input);
    return this.edit(async client => {
      const row = await current(client,workflow);
      if (row.publishedRevision !== expected.publishedRevision)
        throw new HttpError(409,'Активная публикация изменилась.');
      const revision = action==='publish' ? expected.revision : null;
      if (revision === undefined || (action==='unpublish' && expected.revision !== undefined))
        throw new HttpError(400,'Проверьте ревизию публикации.');
      if (revision !== null) {
        const def = await client.query<{snapshot: Snapshot}>(
          'SELECT snapshot FROM jarvis_definitions WHERE workflow=$1 AND revision=$2',[workflow,revision]);
        const snapshot = def.rows[0]?.snapshot;
        if (!snapshot) throw new HttpError(404,'Ревизия не найдена.');
        if (snapshot.graph.schemaVersion==='jarvis.n8n/v1') throw new HttpError(422,'У очереди n8n отдельный режим исполнения.');
        if (snapshot.graph.schemaVersion==='jarvis.workflow/v2') {
          const registry = snapshot.blocks && snapshot.operations
            ? new WorkflowRegistry(snapshot.blocks,snapshot.operations) : this.registry;
          checkedSnapshot(snapshot,workflow,registry,this.connections);
        }
      }
      if (row.publishedRevision !== revision) await setPublication(client,workflow,revision,actor);
      return document(await current(client,workflow), this.registry);
    });
  }

  async import(raw:unknown) {
    const graph=importQueue(raw);
    const row=await lookup(this.pool,graph.id);
    if(row && (row.draft??row.snapshot?.graph)?.schemaVersion!==graph.schemaVersion)throw new HttpError(409,'ID занят другим workflow.');
    return {...document(row??{revision:0,latestRevision:0,snapshot:null,version:null,draft:graph,base:null,publishedRevision:null,description:''}, this.registry),
      graph:{...graph,revision:row?.revision??0}};
  }

  async read(workflow: string) { return document(await current(this.pool, workflow), this.registry); }

  async write(workflow: string, action: 'draft' | 'publish' | 'discard', input: unknown, actor: string) {
    const expected = cursor.parse(input);
    const draft = action === 'draft' ? cursor.extend({
      graph: editableGraph, description: metadata.shape.description.optional(),
    }).strict().parse(input) : undefined;
    const graph = draft?.graph;
    if (graph && (graph.id !== workflow || (graph.schemaVersion !== 'jarvis.workflow/v2' && graph.revision !== expected.revision))) throw new HttpError(400,'ID или ревизия графа не совпадает.');
    return this.edit(async client => {
      const existing=await lookup(client,workflow);
      if(!existing && (!graph || graph.schemaVersion!=='jarvis.n8n/v1'))throw new HttpError(404,'Workflow не найден.');
      const row=existing??{revision:0,latestRevision:0,snapshot:null,version:null,draft:null,base:null,publishedRevision:null,description:''};
      await client.query('INSERT INTO jarvis_workflows(workflow) VALUES($1) ON CONFLICT DO NOTHING',[workflow]);
      const format=(row.draft??row.snapshot?.graph)?.schemaVersion;
      if(graph && format && format!==graph.schemaVersion)throw new HttpError(400,'Формат workflow изменён.');
      checkCursor(row,expected);
      if (action !== 'discard' && row.base !== null && row.base !== row.revision) {
        throw new HttpError(409,'Опубликована новая ревизия. Экспортируйте нужные правки и сбросьте старый черновик.');
      }
      if (graph) {
        if (draft?.description!==undefined)
          await client.query('UPDATE jarvis_workflows SET description=$2 WHERE workflow=$1',[workflow,draft.description]);
        await saveDraft(client,workflow,row.revision,graph);
      } else {
        if (!row.draft) throw new HttpError(409,'Сохранённого черновика нет.');
        if (action === 'publish') {
          const revision = row.latestRevision + 1;
          const snapshot = checkedSnapshot({
            ...row.snapshot, description:row.description, graph:forRevision(row.draft,revision),
          },workflow,this.registry,this.connections);
          await client.query('INSERT INTO jarvis_definitions(workflow,revision,snapshot) VALUES($1,$2,$3)', [workflow,revision,snapshot]);
          if (row.draft.schemaVersion!=='jarvis.n8n/v1') await setPublication(client,workflow,revision,actor);
        }
        await client.query('DELETE FROM jarvis_workflow_drafts WHERE workflow=$1',[workflow]);
        if (action==='discard') {
          if (row.latestRevision===0) await client.query('DELETE FROM jarvis_workflows WHERE workflow=$1',[workflow]);
          else await client.query('UPDATE jarvis_workflows SET description=$2 WHERE workflow=$1',[workflow,row.snapshot?.description ?? '']);
        }
      }
      const remaining=await lookup(client,workflow);
      return remaining ? document(remaining, this.registry) : {deleted:true};
    });
  }

  private async edit<T>(apply: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Сериализуем изменения каталога с CLI, который также добавляет ревизии.
      await client.query('LOCK TABLE jarvis_definitions IN SHARE ROW EXCLUSIVE MODE');
      const result = await apply(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }
}

function checkCursor(row: Row, expected: z.infer<typeof cursor>) {
  if (expected.revision !== row.revision || expected.version !== row.version) {
    throw new HttpError(409,'Граф изменён в другом окне. Откройте актуальную версию.');
  }
}

async function saveDraft(client: PoolClient, workflow: string, revision: number, graph: Graph) {
  await client.query(`INSERT INTO jarvis_workflow_drafts(workflow,base_revision,version,graph) VALUES($1,$2,$3,$4)
    ON CONFLICT(workflow) DO UPDATE SET base_revision=excluded.base_revision, version=excluded.version, graph=excluded.graph`,
    [workflow,revision || null,randomUUID(),graph]);
}
