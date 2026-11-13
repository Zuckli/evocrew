-- Org Self-Evolution v2.5:
--   1. Specialist clean-project tier milestone tracking (`member_profiles.clean_project_tiers_awarded`)
--      Every K=3 distinct projects cleanly passed awards +1 full tier (`rank_level += 3`).
--   2. Two-Layer Global Org Dream cooldown tracking (`team_playbooks.projects_since_last_global_dream`)
--   3. Widen `team_dream_ledger.action` to include `member_moved_to_reserve` and `member_promoted_to_core`

-- A. Track awarded full-tier milestones per member (idempotent delta promotion)
ALTER TABLE member_profiles
  ADD COLUMN IF NOT EXISTS clean_project_tiers_awarded integer NOT NULL DEFAULT 0 CHECK (clean_project_tiers_awarded >= 0);

-- B. Cooldown counter between Global Org Dream runs
ALTER TABLE team_playbooks
  ADD COLUMN IF NOT EXISTS projects_since_last_global_dream integer NOT NULL DEFAULT 0 CHECK (projects_since_last_global_dream >= 0);

-- C. Widen `team_dream_ledger.action`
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
    'global_dream_completed',
    'member_moved_to_reserve',
    'member_promoted_to_core'
  ));

INSERT INTO schema_migrations(version) VALUES(18);
