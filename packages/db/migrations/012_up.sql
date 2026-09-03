-- WBS-8.1: Bounded Team Playbook, Ephemeral Fork Roster Tier, and Immutable Team Dream Consolidation Ledger.

CREATE TABLE team_playbooks (
 tenant_id text NOT NULL,
 team_id text NOT NULL,
 playbook_md text NOT NULL DEFAULT '' CHECK(char_length(playbook_md) <= 2000),
 shared_assets jsonb NOT NULL DEFAULT '{}'::jsonb,
 projects_since_last_dream integer NOT NULL DEFAULT 0 CHECK(projects_since_last_dream >= 0),
 last_dream_at timestamptz,
 last_dream_project_id text,
 revision integer NOT NULL DEFAULT 1,
 actor_id text NOT NULL,
 correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id, team_id),
 FOREIGN KEY(tenant_id, team_id) REFERENCES teams(tenant_id, id)
);

ALTER TABLE member_profiles
 ADD COLUMN roster_tier text NOT NULL DEFAULT 'core'
 CHECK(roster_tier IN ('core', 'ephemeral_fork'));

CREATE INDEX member_profiles_roster_tier ON member_profiles(tenant_id, roster_tier);

-- Classify pre-existing parallel clones (`parent_member_id IS NOT NULL` or `auto-blank-worker:*`) as `ephemeral_fork`.
UPDATE member_profiles mp
SET roster_tier = 'ephemeral_fork'
FROM members m
WHERE m.tenant_id = mp.tenant_id
  AND m.id = mp.member_id
  AND m.role = 'member'
  AND (m.parent_member_id IS NOT NULL OR COALESCE(m.hire_request_id, '') LIKE 'auto-blank-worker:%');

ALTER TABLE member_skill_ledger DROP CONSTRAINT IF EXISTS member_skill_ledger_action_check;
ALTER TABLE member_skill_ledger
 ADD CONSTRAINT member_skill_ledger_action_check
 CHECK(action IN ('create', 'patch', 'rewrite', 'write_file', 'remove_file', 'delete', 'archive', 'restore', 'pin', 'unpin', 'lock', 'unlock', 'fork_inherit', 'dream_harmonize', 'dream_merge'));

CREATE TABLE team_dream_ledger (
 tenant_id text NOT NULL,
 id text NOT NULL,
 team_id text NOT NULL,
 project_id text,
 attempt_id text,
 action text NOT NULL CHECK(action IN ('playbook_update', 'team_asset_write', 'team_asset_remove', 'skill_harmonize', 'fork_merge_retire', 'fork_promote', 'dream_completed')),
 target_member_id text,
 summary text NOT NULL,
 details jsonb NOT NULL DEFAULT '{}'::jsonb,
 actor_id text NOT NULL,
 correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id, id),
 FOREIGN KEY(tenant_id, team_id) REFERENCES teams(tenant_id, id)
);
CREATE INDEX team_dream_ledger_team ON team_dream_ledger(tenant_id, team_id, created_at DESC);
CREATE TRIGGER immutable_team_dream_ledger BEFORE UPDATE OR DELETE ON team_dream_ledger FOR EACH ROW EXECUTE FUNCTION immutable_record();

-- Seed default empty playbooks for existing teams.
INSERT INTO team_playbooks(tenant_id, team_id, actor_id, correlation_id)
SELECT t.tenant_id, t.id, t.actor_id, t.correlation_id
FROM teams t
ON CONFLICT(tenant_id, team_id) DO NOTHING;

INSERT INTO schema_migrations(version) VALUES(12);
