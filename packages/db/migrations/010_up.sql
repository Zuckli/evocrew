-- WBS-3.1/3.3/3.4: idempotent member lifecycle, validated experience versions and scoped retrieval.
-- Members are never deleted: lifecycle moves active -> suspended -> retired, retired is terminal.

ALTER TABLE members ADD COLUMN IF NOT EXISTS hire_request_id text;
ALTER TABLE members ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE members ADD COLUMN IF NOT EXISTS retired_at timestamptz;
ALTER TABLE members ADD COLUMN IF NOT EXISTS lifecycle_reason text;
CREATE UNIQUE INDEX IF NOT EXISTS members_hire_request ON members(tenant_id,hire_request_id) WHERE hire_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS members_team_lifecycle ON members(tenant_id,team_id,lifecycle);
ALTER TABLE members ADD CONSTRAINT members_hire_request_shape CHECK(hire_request_id IS NULL OR length(hire_request_id)>0);

-- 002 already freezes team/role/ancestry; this guard freezes hire idempotency and lifecycle direction.
CREATE FUNCTION member_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 IF NEW.hire_request_id IS DISTINCT FROM OLD.hire_request_id THEN
  RAISE EXCEPTION 'member_hire_request_immutable' USING ERRCODE='23514';
 END IF;
 IF OLD.lifecycle='retired' AND NEW.lifecycle<>'retired' THEN
  RAISE EXCEPTION 'retired_member_is_terminal' USING ERRCODE='23514';
 END IF;
 IF NEW.lifecycle='active' AND OLD.lifecycle<>'active' THEN
  RAISE EXCEPTION 'member_lifecycle_transition' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER member_lifecycle_guard BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION member_lifecycle_guard();

CREATE TABLE member_lifecycle_events (
 tenant_id text NOT NULL, id text NOT NULL, member_id text NOT NULL, team_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('hired','suspended','retired')),
 from_lifecycle text, to_lifecycle text NOT NULL CHECK(to_lifecycle IN ('active','suspended','retired')),
 request_id text, reason text, member_revision integer NOT NULL,
 actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,member_id,kind,request_id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE INDEX member_lifecycle_events_member ON member_lifecycle_events(tenant_id,member_id,created_at);
CREATE TRIGGER immutable_member_lifecycle BEFORE UPDATE OR DELETE ON member_lifecycle_events FOR EACH ROW EXECUTE FUNCTION immutable_record();

-- Experience rows are immutable versions; `supersedes` names the version this row replaces.
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'team';
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS source_attempt_id text;
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS validated_by text;
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS supersedes text;
ALTER TABLE memory_entries ADD CONSTRAINT memory_entries_scope_valid CHECK(scope IN ('member','team'));
ALTER TABLE memory_entries ADD CONSTRAINT memory_entries_supersedes_fk FOREIGN KEY(tenant_id,supersedes) REFERENCES memory_entries(tenant_id,id);
ALTER TABLE memory_entries ADD CONSTRAINT memory_entries_source_attempt_fk FOREIGN KEY(tenant_id,source_attempt_id) REFERENCES attempts(tenant_id,id);
-- `validated` must carry who verified it and when; observed/candidate must not claim verification.
ALTER TABLE memory_entries ADD CONSTRAINT memory_entries_validation_evidence CHECK(validation<>'validated' OR (validated_by IS NOT NULL AND validated_at IS NOT NULL));
-- One observed entry per settled attempt: re-settling the same attempt is idempotent, not a promotion.
CREATE UNIQUE INDEX memory_entries_observed_attempt ON memory_entries(tenant_id,member_id,source_attempt_id) WHERE source_attempt_id IS NOT NULL AND validation='observed';
CREATE INDEX memory_entries_member_head ON memory_entries(tenant_id,member_id,created_at DESC);

-- Adopting a memory version into a context manifest records the exact version and digest used.
CREATE TABLE memory_adoptions (
 tenant_id text NOT NULL, id text NOT NULL, manifest_id text NOT NULL, member_id text NOT NULL,
 memory_id text NOT NULL, memory_version text NOT NULL, validation text NOT NULL, digest text NOT NULL,
 reason text, actor_id text NOT NULL, correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,manifest_id,memory_id),
 FOREIGN KEY(tenant_id,manifest_id) REFERENCES context_manifests(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,memory_id) REFERENCES memory_entries(tenant_id,id),
 FOREIGN KEY(tenant_id,memory_version) REFERENCES memory_entries(tenant_id,id)
);
CREATE INDEX memory_adoptions_manifest ON memory_adoptions(tenant_id,manifest_id);
CREATE TRIGGER immutable_memory_adoption BEFORE UPDATE OR DELETE ON memory_adoptions FOR EACH ROW EXECUTE FUNCTION immutable_record();

INSERT INTO schema_migrations(version) VALUES(10);