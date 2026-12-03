-- WBS-3.5/3.6: direct upload intents, server-side transfer verification, immutable asset versions.
-- asset_transfers already exists since 001 (tenant_id,id,project_id,object_ref,digest,byte_length,state,...);
-- 009 turns it into the transfer record for intents and adds version/supersede bookkeeping.

CREATE TABLE asset_intents (
 tenant_id text NOT NULL, id text NOT NULL,
 project_id text NOT NULL, workitem_id text,
 attempted_by text NOT NULL,
 declared_name text NOT NULL,
 declared_bytes bigint NOT NULL CHECK(declared_bytes>=0),
 declared_sha256 text NOT NULL CHECK(declared_sha256 ~ '^sha256:[0-9a-f]{64}$'),
 asset_id text,
 content_type text,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','uploading','verified','rejected','expired')),
 reject_reason text,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id)
);
CREATE INDEX asset_intents_pending ON asset_intents(tenant_id,project_id,state,expires_at);

-- project_id is self-describing here; 001 already declared it, so this stays a no-op.
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS project_id text;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS intent_id text;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS expected_sha256 text;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS expected_bytes bigint;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS content_type text;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS supersedes uuid;
ALTER TABLE asset_transfers ADD COLUMN IF NOT EXISTS reject_reason text;
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_version_positive CHECK(version>=1);
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_expected_digest CHECK(expected_sha256 IS NULL OR expected_sha256 ~ '^sha256:[0-9a-f]{64}$');
-- verified_at is written by the verifier, never inferred from an upload; every state after verification keeps it.
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_verified_timestamp CHECK(state NOT IN ('verified','registration_pending','registered') OR verified_at IS NOT NULL);
-- One transfer per intent (intent_id is nullable for snapshot-sourced transfer rows).
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_intent_unique UNIQUE(tenant_id,intent_id);
-- Fixed asset version: the object ref of a (project, version) can never be replaced by another object.
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_object_version_unique UNIQUE(tenant_id,project_id,object_ref,version);
ALTER TABLE asset_transfers ADD CONSTRAINT asset_transfers_intent_fk FOREIGN KEY(tenant_id,intent_id) REFERENCES asset_intents(tenant_id,id);
CREATE INDEX asset_transfers_verified ON asset_transfers(tenant_id,project_id,state) WHERE state IN ('verified','registration_pending','registered');

-- Verified bytes are immutable. Later versions are new rows with version+1 and supersedes=old id;
-- post-verification updates may only move state/registration bookkeeping, never the object identity.
CREATE FUNCTION asset_transfers_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 IF OLD.state IN ('verified','registration_pending','registered','quarantined','archived') THEN
  IF NEW.intent_id IS DISTINCT FROM OLD.intent_id
   OR NEW.object_ref IS DISTINCT FROM OLD.object_ref
   OR NEW.digest IS DISTINCT FROM OLD.digest
   OR NEW.byte_length IS DISTINCT FROM OLD.byte_length
   OR NEW.expected_sha256 IS DISTINCT FROM OLD.expected_sha256
   OR NEW.expected_bytes IS DISTINCT FROM OLD.expected_bytes
   OR NEW.version IS DISTINCT FROM OLD.version
   OR NEW.supersedes IS DISTINCT FROM OLD.supersedes
   OR NEW.verified_at IS DISTINCT FROM OLD.verified_at THEN
   RAISE EXCEPTION 'asset_transfer_immutable' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER asset_transfers_immutable BEFORE UPDATE ON asset_transfers FOR EACH ROW EXECUTE FUNCTION asset_transfers_immutable();

-- The declaration is the contract the verifier checks against, so it never changes after creation.
CREATE FUNCTION asset_intents_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id
  OR NEW.project_id IS DISTINCT FROM OLD.project_id
  OR NEW.declared_name IS DISTINCT FROM OLD.declared_name
  OR NEW.declared_bytes IS DISTINCT FROM OLD.declared_bytes
  OR NEW.declared_sha256 IS DISTINCT FROM OLD.declared_sha256
  OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
  RAISE EXCEPTION 'asset_intent_immutable' USING ERRCODE='23514';
 END IF;
 IF OLD.state IN ('verified','rejected','expired') AND NEW.state<>OLD.state THEN
  RAISE EXCEPTION 'asset_intent_state_terminal' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER asset_intents_immutable BEFORE UPDATE ON asset_intents FOR EACH ROW EXECUTE FUNCTION asset_intents_immutable();

INSERT INTO schema_migrations(version) VALUES(9);