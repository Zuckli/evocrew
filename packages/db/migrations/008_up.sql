-- WBS-1.2: decision application state, approval request state machine, transactional public stream.
-- application_error already exists since 004; re-declared here so 008 is self-describing.
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS application_error text;
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1;
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS applied_at timestamptz;
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS unknown_state boolean NOT NULL DEFAULT false;
ALTER TABLE decisions ADD CONSTRAINT decisions_attempts_range CHECK(attempts>=1);
-- three states: applied (applied_at set), not applied (application_error set, applied_at null),
-- outcome unknown (unknown_state true, applied_at null).
ALTER TABLE decisions ADD CONSTRAINT decisions_application_state CHECK(applied_at IS NULL OR (unknown_state=false AND application_error IS NULL));
ALTER TABLE decisions ADD CONSTRAINT decisions_unknown_state CHECK(unknown_state=false OR applied_at IS NULL);
CREATE INDEX decisions_application_pending ON decisions(tenant_id,updated_at) WHERE applied_at IS NULL;

CREATE TABLE approval_requests (
 tenant_id text NOT NULL, id text NOT NULL,
 project_id text NOT NULL, workitem_id text,
 plan_digest text NOT NULL,
 actions jsonb NOT NULL DEFAULT '[]'::jsonb,
 targets jsonb NOT NULL DEFAULT '[]'::jsonb,
 expires_at timestamptz NOT NULL,
 requested_by text NOT NULL,
 state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','presented','approved','rejected','expired','revoked')),
 presentation jsonb,
 decided_by text, decision_reason text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id)
);
CREATE INDEX approval_requests_pending ON approval_requests(tenant_id,project_id,state,expires_at);
CREATE INDEX approval_requests_workitem ON approval_requests(tenant_id,workitem_id) WHERE workitem_id IS NOT NULL;

-- Transactional public stream: rows are appended in the same transaction as the state change,
-- so WF6 can cut the SSE projection over to a single committed cursor table.
-- seq is assigned per (tenant_id, project_id) from 1 without holes; the bigserial default is a
-- safety net for ad-hoc writes only and MUST NOT be relied on by the append port.
CREATE TABLE public_stream_events (
 seq bigserial NOT NULL,
 tenant_id text NOT NULL, project_id text NOT NULL,
 kind text NOT NULL, data jsonb NOT NULL,
 committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id,seq)
);
CREATE INDEX public_stream_events_kind ON public_stream_events(tenant_id,project_id,kind,seq);

INSERT INTO schema_migrations(version) VALUES(8);