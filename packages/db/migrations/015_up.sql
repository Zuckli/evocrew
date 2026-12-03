-- Superagent -> Leader "customer-service style" handoff on a single conversation timeline.
-- Adds the handoff state table, the conversation attachment staging table, extends
-- conversation_messages / decisions, and widens the conversation event + role/status domains.

-- A. conversation_handoffs: exactly one active handoff per conversation and per project.
CREATE TABLE conversation_handoffs (
  tenant_id text NOT NULL,
  id text NOT NULL,
  conversation_id text NOT NULL,
  project_id text NOT NULL,
  team_id text NOT NULL,
  leader_member_id text NOT NULL,
  decision_id text,
  mode text NOT NULL CHECK (mode IN ('planning', 'in_progress_followup')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended')),
  handoff_summary text NOT NULL DEFAULT '',
  last_activity_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- planning handoffs never idle-out; in_progress_followup uses last_activity_at + 10 min.
  idle_timeout_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  ended_reason text CHECK (ended_reason IN ('plan_confirmed', 'idle_timeout', 'user_exit', 'project_closed', 'superseded_handoff')),
  created_by text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, id)
);

-- Invariant 1: at most one active handoff per conversation (Superagent sleeps while a Leader holds the floor).
CREATE UNIQUE INDEX conversation_handoffs_one_active
  ON conversation_handoffs (tenant_id, conversation_id)
  WHERE state = 'active';

-- Invariant 2: at most one active handoff per project, so two conversations can never cross-talk on one team.
CREATE UNIQUE INDEX conversation_handoffs_one_active_project
  ON conversation_handoffs (tenant_id, project_id)
  WHERE state = 'active';

-- Drives the background idle-timeout sweep.
CREATE INDEX conversation_handoffs_idle_due
  ON conversation_handoffs (idle_timeout_at)
  WHERE state = 'active' AND idle_timeout_at IS NOT NULL;

CREATE INDEX conversation_handoffs_conversation_page
  ON conversation_handoffs (tenant_id, conversation_id, started_at DESC);

-- B. conversation_attachments: staged conversation uploads, later materialized into a project VFS.
-- The 2-step upload protocol is made atomic in this one table: the POST that creates the upload intent
-- inserts a row with state='uploading' while byte_length/digest/object_ref are still NULL (the bytes have
-- not been PUT and verified yet). Only after the binary PUT + SHA-256 verification succeed does the row move
-- to state='staged' with byte_length, digest and object_ref filled in. That lets a pending intent, a failed
-- PUT and a staged file live in the same table without a second "intent" side table, while the
-- conversation_attachments_verified_bytes constraint guarantees no non-uploading row can be missing bytes.
CREATE TABLE conversation_attachments (
  tenant_id text NOT NULL,
  id text NOT NULL,
  conversation_id text NOT NULL,
  message_id text, -- bound when the message is sent; NULL while upload is staged pre-send
  decision_id text, -- the pending/confirmed decision this attachment belongs to
  project_id text, -- set once materialized into a project VFS
  name text NOT NULL CHECK (length(btrim(name)) > 0 AND char_length(name) <= 500),
  content_type text,
  byte_length bigint CHECK (byte_length >= 0), -- NULL only while state='uploading'
  digest text, -- sha256:... ; NULL only while state='uploading'
  object_ref jsonb, -- { key, digest, byte_length, object_version } ; NULL only while state='uploading'
  state text NOT NULL DEFAULT 'staged' CHECK (state IN ('uploading', 'staged', 'materialized', 'expired')),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  materialized_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, id),
  -- Verified bytes are immutable evidence: once upload finished, all three must be present.
  CONSTRAINT conversation_attachments_verified_bytes
    CHECK (state = 'uploading' OR (byte_length IS NOT NULL AND digest IS NOT NULL AND object_ref IS NOT NULL)),
  CONSTRAINT conversation_attachments_materialized_at
    CHECK (state <> 'materialized' OR materialized_at IS NOT NULL)
);

CREATE INDEX conversation_attachments_conv ON conversation_attachments (tenant_id, conversation_id, created_at ASC);
CREATE INDEX conversation_attachments_msg ON conversation_attachments (tenant_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX conversation_attachments_staged ON conversation_attachments (tenant_id, conversation_id, created_at ASC) WHERE state = 'staged';

-- C. conversation_messages: leader/system turns, handoff scoping and rendering metadata.
-- The 003 inline CHECK is replaced; its auto-generated name is resolved from pg_constraint so this
-- also works when a database was created through a different naming path.
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'conversation_messages'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])role([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE conversation_messages DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE conversation_messages
  ADD CONSTRAINT conversation_messages_role_check CHECK (role IN ('user', 'superagent', 'leader', 'system'));

ALTER TABLE conversation_messages ADD COLUMN handoff_id text; -- NULL = Superagent plane / global system notice
ALTER TABLE conversation_messages ADD COLUMN speaker_member_id text; -- Leader member_id for avatar + display name
ALTER TABLE conversation_messages ADD COLUMN source_attempt_id text; -- leader attempt id, for idempotent settlement
ALTER TABLE conversation_messages ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Re-settling the same leader attempt (retry / outbox redelivery) can never insert a second Leader bubble.
CREATE UNIQUE INDEX conversation_messages_leader_attempt_unique
  ON conversation_messages (tenant_id, conversation_id, source_attempt_id)
  WHERE role = 'leader' AND source_attempt_id IS NOT NULL;

-- The Superagent prompt only ever reads its own (handoff-free) history, so give it a covering scan.
CREATE INDEX conversation_messages_superagent_ctx
  ON conversation_messages (tenant_id, conversation_id, seq DESC)
  WHERE handoff_id IS NULL;

-- D. decisions: Option C confirm/override lifecycle plus the one-way summary handed to the Leader.
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'decisions'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])status([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE decisions DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE decisions
  ADD CONSTRAINT decisions_status_check CHECK (status IN ('proposed', 'accepted', 'overridden', 'superseded'));

ALTER TABLE decisions ADD COLUMN project_brief jsonb; -- { name, description, objectives, constraints } for new_project
ALTER TABLE decisions ADD COLUMN handoff_summary text; -- this-turn request summary for attach_to_existing
ALTER TABLE decisions ADD COLUMN superseded_by text; -- decision.id that replaced this proposal
ALTER TABLE decisions ADD COLUMN confirm_key text; -- confirmDecision idempotency key

CREATE INDEX decisions_confirm_key ON decisions (tenant_id, confirm_key) WHERE confirm_key IS NOT NULL;
CREATE INDEX decisions_pending_conversation ON decisions (tenant_id, conversation_id, created_at DESC) WHERE status = 'proposed';

-- E. conversation_events: the new handoff / decision lifecycle event kinds must be storable.
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'conversation_events'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])kind([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE conversation_events DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE conversation_events
  ADD CONSTRAINT conversation_events_kind_check
  CHECK (kind IN ('message.created', 'message.delta', 'message.completed', 'decision.recorded', 'decision.updated', 'handoff.started', 'handoff.updated', 'handoff.ended'));

INSERT INTO schema_migrations(version) VALUES(15);