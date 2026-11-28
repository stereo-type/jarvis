import type { Pool } from 'pg';
import { nativeCinemaTables } from '../cinema/native-local.ts';
import { nativeTelegramTables } from '../cinema/native-telegram.ts';
import { migrateNative } from './native-storage.ts';

export async function migrate(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(68131001)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS jarvis_accounts (
        actor text PRIMARY KEY, role text NOT NULL CHECK (role IN ('admin','user')), password_salt bytea, password_hash bytea,
        password_role text CHECK (password_role IN ('admin','user')),
        CHECK (password_role IS NULL OR password_role=role),
        CHECK (num_nonnulls(password_salt,password_hash,password_role) IN (0,3))
      );
      ALTER TABLE jarvis_accounts ADD COLUMN IF NOT EXISTS display_name text;
      CREATE TABLE IF NOT EXISTS jarvis_web_sessions (
        digest bytea PRIMARY KEY, actor text NOT NULL REFERENCES jarvis_accounts ON DELETE CASCADE,
        role text NOT NULL CHECK (role IN ('admin','user')), expires timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jarvis_web_sessions_actor ON jarvis_web_sessions(actor);
      CREATE INDEX IF NOT EXISTS jarvis_web_sessions_expiry ON jarvis_web_sessions(expires);
      CREATE TABLE IF NOT EXISTS jarvis_login_limits (
        bucket integer PRIMARY KEY CHECK (bucket BETWEEN 0 AND 256),
        window_start timestamptz NOT NULL, attempts integer NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jarvis_definitions (
        workflow text NOT NULL, revision integer NOT NULL, snapshot jsonb NOT NULL,
        PRIMARY KEY (workflow, revision)
      );
      CREATE TABLE IF NOT EXISTS jarvis_workflows (
        workflow text PRIMARY KEY, published_revision integer, description text NOT NULL DEFAULT '',
        FOREIGN KEY (workflow, published_revision) REFERENCES jarvis_definitions(workflow, revision)
      );
      INSERT INTO jarvis_workflows(workflow,published_revision)
      SELECT workflow,max(revision) FILTER (
        WHERE workflow='cinema.search-and-download' AND snapshot->'graph'->>'schemaVersion'='jarvis.workflow/v1'
      )
      FROM jarvis_definitions GROUP BY workflow ON CONFLICT DO NOTHING;
      CREATE TABLE IF NOT EXISTS jarvis_workflow_templates (
        template text PRIMARY KEY, workflow text NOT NULL REFERENCES jarvis_workflows, revision integer NOT NULL,
        activated boolean NOT NULL DEFAULT false,
        FOREIGN KEY (workflow,revision) REFERENCES jarvis_definitions(workflow,revision)
      );
      CREATE OR REPLACE VIEW jarvis_editor_definitions AS
      SELECT d.* FROM jarvis_definitions d
      WHERE NOT EXISTS (SELECT 1 FROM jarvis_workflow_templates t
        WHERE t.workflow=d.workflow AND t.revision=d.revision AND NOT t.activated);
      CREATE TABLE IF NOT EXISTS jarvis_workflow_publications (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, workflow text NOT NULL REFERENCES jarvis_workflows,
        actor text NOT NULL, revision integer, changed_at timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (workflow,revision) REFERENCES jarvis_definitions(workflow,revision)
      );
      CREATE TABLE IF NOT EXISTS jarvis_workflow_drafts (
        workflow text PRIMARY KEY, base_revision integer NOT NULL, version uuid NOT NULL, graph jsonb NOT NULL,
        FOREIGN KEY (workflow, base_revision) REFERENCES jarvis_definitions(workflow, revision)
      );
      CREATE TABLE IF NOT EXISTS jarvis_runs (
        id uuid PRIMARY KEY, actor text NOT NULL, workflow text NOT NULL, revision integer NOT NULL,
        step text NOT NULL, status text NOT NULL CHECK (status IN ('waiting','ready','done')),
        outputs jsonb NOT NULL DEFAULT '{}', command uuid NOT NULL, attempts integer NOT NULL DEFAULT 0,
        lease uuid, due timestamptz NOT NULL DEFAULT now(), expires timestamptz,
        FOREIGN KEY (workflow, revision) REFERENCES jarvis_definitions
      );
      ALTER TABLE jarvis_workflow_drafts ALTER COLUMN base_revision DROP NOT NULL;
      CREATE TABLE IF NOT EXISTS jarvis_queue_runs (
        id uuid PRIMARY KEY, actor text NOT NULL, workflow text NOT NULL, revision integer NOT NULL,
        request_id uuid NOT NULL, mode text NOT NULL CHECK(mode IN ('test','live')),
        status text NOT NULL CHECK(status IN ('queued','running','done','failed')),
        created timestamptz NOT NULL DEFAULT now(), heartbeat timestamptz, result jsonb,
        FOREIGN KEY(workflow,revision) REFERENCES jarvis_definitions,
        UNIQUE(actor,request_id)
      );
      CREATE INDEX IF NOT EXISTS jarvis_queue_pending ON jarvis_queue_runs(created) WHERE status='queued';
      CREATE UNIQUE INDEX IF NOT EXISTS jarvis_queue_live ON jarvis_queue_runs(mode) WHERE mode='live' AND status IN ('queued','running');
      CREATE INDEX IF NOT EXISTS jarvis_work ON jarvis_runs(due) WHERE status='ready';
      ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS uncertain boolean NOT NULL DEFAULT false;
      ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS resumed_run uuid REFERENCES jarvis_runs(id);
      ALTER TABLE jarvis_runs ADD COLUMN IF NOT EXISTS request_id uuid;
      CREATE UNIQUE INDEX IF NOT EXISTS jarvis_run_request ON jarvis_runs(actor,workflow,request_id);
      CREATE INDEX IF NOT EXISTS jarvis_actor_run_page ON jarvis_runs(actor,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS jarvis_actor_runs ON jarvis_runs(actor, workflow, created_at DESC);
      CREATE INDEX IF NOT EXISTS jarvis_expiry ON jarvis_runs(expires) WHERE status='waiting';
      CREATE TABLE IF NOT EXISTS jarvis_attempts (
        request uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs, step text NOT NULL,
        operation text NOT NULL, attempt integer NOT NULL, started timestamptz NOT NULL DEFAULT now(),
        finished timestamptz, outcome text
      );
      ALTER TABLE jarvis_attempts ADD COLUMN IF NOT EXISTS command uuid;
      ALTER TABLE jarvis_attempts ADD COLUMN IF NOT EXISTS detail text;
      CREATE TABLE IF NOT EXISTS jarvis_cinema_searches (
        id uuid PRIMARY KEY, actor text NOT NULL, expires timestamptz NOT NULL, releases jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jarvis_cinema_search_expiry ON jarvis_cinema_searches(expires);
      ALTER TABLE jarvis_cinema_searches ADD COLUMN IF NOT EXISTS remote_id uuid;
      ALTER TABLE jarvis_cinema_searches ADD COLUMN IF NOT EXISTS peer text;
      CREATE TABLE IF NOT EXISTS jarvis_filmobot_commands (
        command uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs ON DELETE CASCADE,
        step text NOT NULL, peer text NOT NULL, request jsonb NOT NULL, reply jsonb,
        tries integer NOT NULL DEFAULT 0, next_send timestamptz NOT NULL DEFAULT now(),
        deadline timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
        local_detail text NOT NULL DEFAULT '', refused boolean NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS jarvis_filmobot_run_step ON jarvis_filmobot_commands(run,step);
      ALTER TABLE jarvis_filmobot_commands ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
      CREATE TABLE IF NOT EXISTS jarvis_filmobot_routes (
        bot text NOT NULL, peer text NOT NULL, ready boolean NOT NULL, PRIMARY KEY(bot,peer)
      );
      CREATE TABLE IF NOT EXISTS jarvis_cinema_probe (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), id uuid NOT NULL, actor text NOT NULL,
        started timestamptz NOT NULL DEFAULT now(), app text NOT NULL DEFAULT 'queued',
        worker text NOT NULL DEFAULT 'queued', events jsonb NOT NULL DEFAULT '[]',
        ping_started timestamptz, pong timestamptz
      );
      CREATE TABLE IF NOT EXISTS jarvis_cinema_deliveries (
        command uuid PRIMARY KEY, run uuid NOT NULL REFERENCES jarvis_runs ON DELETE CASCADE,
        step text NOT NULL, peer text NOT NULL, digest text NOT NULL, document bytea,
        tries integer NOT NULL DEFAULT 0, next_send timestamptz NOT NULL DEFAULT now(),
        deadline timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
        receipt text CHECK(receipt IN ('stored','uncertain','rejected')),
        local_failure boolean NOT NULL DEFAULT false
      );
    `);
    await migrateNative(client);
    await client.query(nativeCinemaTables);
    await client.query(nativeTelegramTables);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
