CREATE TABLE schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE authority (tenant_id text PRIMARY KEY, epoch text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE teams (
 tenant_id text NOT NULL, id text NOT NULL, leader_id text NOT NULL, name text NOT NULL,
 lifecycle text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','suspended','retired')),
 revision integer NOT NULL DEFAULT 1 CHECK (revision > 0), actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE members (
 tenant_id text NOT NULL, id text NOT NULL, team_id text NOT NULL, role text NOT NULL CHECK (role IN ('leader','member')),
 parent_member_id text, fork_snapshot_id text, memory_head text, fork_request_id text,
 lifecycle text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','suspended','retired')),
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,fork_request_id),
 FOREIGN KEY (tenant_id,team_id) REFERENCES teams(tenant_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY (tenant_id,parent_member_id) REFERENCES members(tenant_id,id)
);
CREATE UNIQUE INDEX one_leader_per_team ON members(tenant_id,team_id) WHERE role='leader';
ALTER TABLE teams ADD FOREIGN KEY (tenant_id,leader_id) REFERENCES members(tenant_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION enforce_team_leader() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM members WHERE tenant_id=NEW.tenant_id AND id=NEW.leader_id AND team_id=NEW.id AND role='leader') THEN RAISE EXCEPTION 'invalid fixed team leader' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND NEW.leader_id<>OLD.leader_id THEN RAISE EXCEPTION 'leader identity immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW; END $$;
CREATE CONSTRAINT TRIGGER team_leader_valid AFTER INSERT OR UPDATE ON teams DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION enforce_team_leader();
CREATE TABLE branch_snapshots (
 tenant_id text NOT NULL, id text NOT NULL, source_member_id text NOT NULL, memory_version text,
 manifest_digest text NOT NULL, data jsonb NOT NULL, actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,source_member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE memory_entries (
 tenant_id text NOT NULL, id text NOT NULL, member_id text NOT NULL, predecessor text, data jsonb NOT NULL,
 validation text NOT NULL CHECK(validation IN ('observed','candidate','validated','deprecated','retracted')),
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable record' USING ERRCODE='23514'; END $$;
CREATE TRIGGER immutable_snapshot BEFORE UPDATE OR DELETE ON branch_snapshots FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_memory BEFORE UPDATE OR DELETE ON memory_entries FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE project_projections (
 tenant_id text NOT NULL, id text NOT NULL, team_id text NOT NULL, native_ref jsonb NOT NULL,
 source_revision integer NOT NULL, revision integer NOT NULL DEFAULT 1, digest text NOT NULL, data jsonb NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), stale_reason text, actor_id text NOT NULL, correlation_id text NOT NULL,
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,team_id) REFERENCES teams(tenant_id,id)
);
CREATE TABLE bindings (
 tenant_id text NOT NULL, id text NOT NULL, generation integer NOT NULL CHECK(generation>0), member_id text NOT NULL,
 project_id text NOT NULL, workitem_id text NOT NULL, work_revision integer NOT NULL,
 role text NOT NULL CHECK(role IN ('leader','member')), state text NOT NULL CHECK(state IN ('reserved','active','quiescing','released')),
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id,generation), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,project_id) REFERENCES project_projections(tenant_id,id)
);
CREATE UNIQUE INDEX one_member_occupancy ON bindings(tenant_id,member_id) WHERE role='member' AND state<>'released';
CREATE UNIQUE INDEX one_work_owner ON bindings(tenant_id,project_id,workitem_id,work_revision) WHERE state<>'released';
CREATE UNIQUE INDEX one_binding_generation ON bindings(tenant_id,id) WHERE state<>'released';
CREATE FUNCTION binding_role_valid() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM members WHERE tenant_id=NEW.tenant_id AND id=NEW.member_id AND role=NEW.role) THEN RAISE EXCEPTION 'binding role must match server identity' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
CREATE TRIGGER binding_role_valid BEFORE INSERT OR UPDATE ON bindings FOR EACH ROW EXECUTE FUNCTION binding_role_valid();
CREATE TABLE context_manifests (
 tenant_id text NOT NULL, id text NOT NULL, digest text NOT NULL, data jsonb NOT NULL, actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id)
);
CREATE TRIGGER immutable_manifest BEFORE UPDATE OR DELETE ON context_manifests FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE attempts (
 tenant_id text NOT NULL, id text NOT NULL, binding_id text NOT NULL, binding_generation integer NOT NULL,
 predecessor text, epoch integer NOT NULL, authority_epoch text NOT NULL, assigned_by_leader_epoch integer NOT NULL,
 phase text NOT NULL CHECK(phase IN ('created','running','waiting_external','recovering','succeeded','failed','cancelled','unknown')),
 writable boolean NOT NULL DEFAULT true, runtime_ref text, context_manifest_ref text, recovery_cursor jsonb NOT NULL DEFAULT '{}',
 event_highwater integer NOT NULL DEFAULT 0, snapshot_ref jsonb, snapshot_generation integer NOT NULL DEFAULT 0,
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,binding_id,epoch),
 FOREIGN KEY(tenant_id,binding_id,binding_generation) REFERENCES bindings(tenant_id,id,generation),
 FOREIGN KEY(tenant_id,predecessor) REFERENCES attempts(tenant_id,id),
 FOREIGN KEY(tenant_id,context_manifest_ref) REFERENCES context_manifests(tenant_id,id)
);
CREATE UNIQUE INDEX one_writable_attempt ON attempts(tenant_id,binding_id) WHERE writable;
CREATE TABLE leader_sessions (
 tenant_id text NOT NULL, project_id text NOT NULL, leader_id text NOT NULL, epoch integer NOT NULL DEFAULT 0,
 holder text, lease_deadline timestamptz, mailbox_cursor bigint NOT NULL DEFAULT 0,
 slot text CHECK(slot IN ('decision','direct_execution')), revision integer NOT NULL DEFAULT 1,
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id), FOREIGN KEY(tenant_id,leader_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,project_id) REFERENCES project_projections(tenant_id,id)
);
CREATE TABLE commands (
 tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, actor_id text NOT NULL,
 idempotency_key text NOT NULL, payload_digest text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL,
 expected_revision integer, status text NOT NULL CHECK(status IN ('accepted','awaiting_pm','awaiting_approval','running','confirmed','rejected','conflict','outcome_unknown')),
 dispatch_state text NOT NULL DEFAULT 'pending', external_request_ref text, receipt jsonb, unknown_reason text,
 revision integer NOT NULL DEFAULT 1, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,project_id,actor_id,idempotency_key)
);
CREATE TABLE logical_effects (
 tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, execution_intent_id text NOT NULL,
 step_id text NOT NULL, action_generation integer NOT NULL CHECK(action_generation>0), predecessor text,
 action text NOT NULL, target text NOT NULL, payload jsonb NOT NULL, payload_digest text NOT NULL,
 plan_digest text NOT NULL, state text NOT NULL CHECK(state IN ('planned','admitted','possibly_dispatched','confirmed','rejected','cancelled','quarantined')),
 receipt jsonb, command_id text, revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id),
 UNIQUE(tenant_id,execution_intent_id,step_id,action_generation), FOREIGN KEY(tenant_id,predecessor) REFERENCES logical_effects(tenant_id,id),
 FOREIGN KEY(tenant_id,command_id) REFERENCES commands(tenant_id,id)
);
CREATE TABLE effect_invocations (
 tenant_id text NOT NULL, attempt_id text NOT NULL, tool_call_id text NOT NULL, effect_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,attempt_id,tool_call_id),
 FOREIGN KEY(tenant_id,attempt_id) REFERENCES attempts(tenant_id,id), FOREIGN KEY(tenant_id,effect_id) REFERENCES logical_effects(tenant_id,id)
);
CREATE TABLE operations (
 tenant_id text NOT NULL, id text NOT NULL, effect_id text NOT NULL, request_key text NOT NULL,
 state text NOT NULL CHECK(state IN ('dispatch_committed','confirmed','rejected','outcome_unknown')),
 envelope jsonb NOT NULL, receipt jsonb, unknown_reason text, evidence jsonb,
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,effect_id), UNIQUE(tenant_id,request_key), FOREIGN KEY(tenant_id,effect_id) REFERENCES logical_effects(tenant_id,id)
);
CREATE TABLE policy_projections (
 tenant_id text NOT NULL, scope text NOT NULL, mode text CHECK(mode IN ('request_approval','full_access')),
 version integer NOT NULL, epoch integer NOT NULL DEFAULT 1, barrier boolean NOT NULL DEFAULT false,
 confirmed boolean NOT NULL DEFAULT false, fresh boolean NOT NULL DEFAULT false, data jsonb NOT NULL DEFAULT '{}',
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,scope)
);
CREATE TABLE barriers (
 tenant_id text NOT NULL, id text NOT NULL, scope text NOT NULL, epoch integer NOT NULL, state text NOT NULL CHECK(state IN ('revocation_pending','confirmed')),
 command_id text NOT NULL, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,scope) REFERENCES policy_projections(tenant_id,scope)
);
CREATE TABLE approvals (
 tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, plan_digest text NOT NULL, policy_version integer NOT NULL,
 decision text NOT NULL CHECK(decision IN ('approved','rejected','revoked')), expires_at timestamptz NOT NULL, data jsonb NOT NULL,
 pm_confirmed boolean NOT NULL DEFAULT false, revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id)
);
CREATE TABLE inbox (
 tenant_id text NOT NULL, source text NOT NULL, message_id text NOT NULL, project_id text NOT NULL, source_revision integer,
 payload_digest text NOT NULL, payload jsonb NOT NULL, actor_id text NOT NULL, correlation_id text NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,source,message_id)
);
CREATE TABLE outbox (
 tenant_id text NOT NULL, id text NOT NULL, aggregate_id text NOT NULL, aggregate_revision integer NOT NULL, kind text NOT NULL, payload jsonb NOT NULL,
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(), claim_until timestamptz, claimed_by text, claim_generation integer NOT NULL DEFAULT 0,
 attempt_count integer NOT NULL DEFAULT 0, next_retry_at timestamptz, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','done','unknown','dead')),
 last_error text, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id)
);
CREATE INDEX outbox_ready ON outbox(available_at) WHERE state IN ('pending','claimed');
CREATE TABLE timers (
 tenant_id text NOT NULL, id text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL, next_run_at timestamptz NOT NULL,
 claim_until timestamptz, claimed_by text, claim_generation integer NOT NULL DEFAULT 0, attempt_count integer NOT NULL DEFAULT 0,
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id)
);
CREATE TABLE mailbox (
 seq bigserial UNIQUE NOT NULL, tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL,
 source text NOT NULL, source_message_id text NOT NULL, state text NOT NULL DEFAULT 'accepted' CHECK(state IN ('accepted','included','resolved')),
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,source,source_message_id)
);
CREATE INDEX mailbox_project_cursor ON mailbox(tenant_id,project_id,seq);
CREATE TABLE execution_leases (
 tenant_id text NOT NULL, id text NOT NULL, attempt_id text NOT NULL, worker_id text, deadline timestamptz,
 claim_generation integer NOT NULL DEFAULT 0, state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','active','settled','expired')),
 capabilities jsonb NOT NULL, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,attempt_id), FOREIGN KEY(tenant_id,attempt_id) REFERENCES attempts(tenant_id,id)
);
CREATE TABLE worker_events (
 tenant_id text NOT NULL, attempt_id text NOT NULL, local_seq integer NOT NULL CHECK(local_seq>0), batch_id text NOT NULL,
 payload_digest text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL, observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,attempt_id,local_seq), FOREIGN KEY(tenant_id,attempt_id) REFERENCES attempts(tenant_id,id)
);
CREATE TABLE job_handles (
 tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, workitem_id text NOT NULL,
 platform text NOT NULL, namespace text NOT NULL, external_job_id text, request_key text NOT NULL,
 origin_attempt text NOT NULL, predecessor_job text, desired_state text NOT NULL, observed_state text NOT NULL,
 observed_at timestamptz, lease_ref text, reconciliation_state text NOT NULL, data jsonb NOT NULL,
 revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,platform,namespace,request_key), UNIQUE(tenant_id,platform,namespace,external_job_id),
 FOREIGN KEY(tenant_id,origin_attempt) REFERENCES attempts(tenant_id,id)
);
CREATE TABLE asset_transfers (
 tenant_id text NOT NULL, id text NOT NULL, project_id text NOT NULL, object_ref jsonb, digest text, byte_length bigint,
 state text NOT NULL CHECK(state IN ('uploading','uploaded_unverified','verified','registered','registration_pending','quarantined','archived')),
 data jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, actor_id text NOT NULL, correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id)
);
CREATE TABLE project_events (
 seq bigserial UNIQUE NOT NULL, tenant_id text NOT NULL, project_id text NOT NULL, kind text NOT NULL, data jsonb NOT NULL,
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,seq)
);
CREATE INDEX event_project_cursor ON project_events(tenant_id,project_id,seq);
INSERT INTO schema_migrations(version) VALUES(1);
