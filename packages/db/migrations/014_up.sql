-- WBS-10.1: Live worker steering queue for mid-stream Leader directives & scoped team broadcasts.

CREATE TABLE IF NOT EXISTS attempt_steers (
  tenant_id text NOT NULL,
  id text NOT NULL,
  project_id text NOT NULL,
  workitem_id text NOT NULL,
  attempt_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('direct_worker', 'team_broadcast')),
  message text NOT NULL CHECK (char_length(message) <= 4000),
  source_attempt_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS attempt_steers_pending_idx
  ON attempt_steers(tenant_id, attempt_id, created_at ASC)
  WHERE delivered_at IS NULL;

INSERT INTO schema_migrations(version) VALUES(14);
