-- Org Self-Evolution v2.4:
--   1. Specialist Tier-Sublevel (`member_profiles.rank_level`, 3 sublevels per tier: 1-1..1-3, 2-1..2-3, ...)
--   2. Two-Layer Dream global baseline (`team_playbooks.last_global_dream_core_baseline`)
--   3. Worker Autonomous Merge Handover groups (`member_merge_groups`)
--   4. Widen `team_dream_ledger.action` for merge handover + global org dream events
--   5. Replace `one_member_occupancy` (single business task per member) with `one_member_evolution_occupancy`
--      so specialists can execute multiple business workitems concurrently while personal evolution tasks
--      (`__reflect__:*`, `__fail_reflect__:*`, `__merge__:*`) serialize cleanly per member.

-- A. Specialist rank_level (1 -> 1-1, 2 -> 1-2, 3 -> 1-3, 4 -> 2-1, ...)
ALTER TABLE member_profiles
  ADD COLUMN IF NOT EXISTS rank_level integer NOT NULL DEFAULT 1 CHECK (rank_level >= 1);

-- B. Two-layer Team Dream core specialist baseline
ALTER TABLE team_playbooks
  ADD COLUMN IF NOT EXISTS last_global_dream_core_baseline integer NOT NULL DEFAULT 0 CHECK (last_global_dream_core_baseline >= 0);

-- C. Worker autonomous merge handover groups (`__merge__:<group_id>`)
CREATE TABLE member_merge_groups (
  tenant_id text NOT NULL,
  id text NOT NULL,
  team_id text NOT NULL,
  project_id text NOT NULL,
  dream_attempt_id text NOT NULL,
  target_member_id text NOT NULL,
  source_member_ids text[] NOT NULL CHECK (cardinality(source_member_ids) >= 1),
  role_expectation text NOT NULL CHECK (length(btrim(role_expectation)) > 0 AND octet_length(role_expectation) <= 4000),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0 AND octet_length(reason) <= 4000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  merge_workitem_id text,
  merge_attempt_id text,
  target_rank_before integer,
  target_rank_after integer,
  error_message text,
  actor_id text NOT NULL,
  correlation_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams(tenant_id, id),
  FOREIGN KEY (tenant_id, target_member_id) REFERENCES members(tenant_id, id)
);

CREATE INDEX member_merge_groups_project_status
  ON member_merge_groups(tenant_id, project_id, status, created_at ASC);

CREATE INDEX member_merge_groups_team_status
  ON member_merge_groups(tenant_id, team_id, status, created_at ASC);

-- D. Widen `team_dream_ledger.action`
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'team_dream_ledger'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])action([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE team_dream_ledger DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE team_dream_ledger
  ADD CONSTRAINT team_dream_ledger_action_check
  CHECK (action IN (
    'playbook_update',
    'team_asset_write',
    'team_asset_remove',
    'skill_harmonize',
    'fork_merge_retire',
    'fork_promote',
    'dream_completed',
    'leader_lesson_update',
    'probation_promote',
    'probation_retire',
    'member_merge_retire',
    'member_retire',
    'reserve_replenished',
    'merge_group_planned',
    'merge_group_completed',
    'merge_group_failed',
    'global_dream_completed'
  ));

-- E. Allow concurrent business bindings per specialist; serialize personal evolution workitems per member.
DROP INDEX IF EXISTS one_member_occupancy;

CREATE UNIQUE INDEX one_member_evolution_occupancy
  ON bindings(tenant_id, member_id)
  WHERE role = 'member'
    AND state <> 'released'
    AND (
      workitem_id LIKE '__reflect__:%'
      OR workitem_id LIKE '__fail_reflect__:%'
      OR workitem_id LIKE '__merge__:%'
    );

INSERT INTO schema_migrations(version) VALUES(17);
