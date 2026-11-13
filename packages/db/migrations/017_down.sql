-- Reverses 017_up.sql cleanly back to schema version 16.

-- E. Restore `one_member_occupancy` (after dropping evolution-only index)
DROP INDEX IF EXISTS one_member_evolution_occupancy;

CREATE UNIQUE INDEX one_member_occupancy
  ON bindings(tenant_id, member_id)
  WHERE role = 'member' AND state <> 'released';

-- D. Restore `team_dream_ledger.action` check constraint to v16 domain
ALTER TABLE team_dream_ledger DISABLE TRIGGER immutable_team_dream_ledger;
DELETE FROM team_dream_ledger
 WHERE action IN (
   'merge_group_planned',
   'merge_group_completed',
   'merge_group_failed',
   'global_dream_completed'
 );
ALTER TABLE team_dream_ledger ENABLE TRIGGER immutable_team_dream_ledger;

ALTER TABLE team_dream_ledger DROP CONSTRAINT IF EXISTS team_dream_ledger_action_check;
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
    'reserve_replenished'
  ));

-- C. Drop `member_merge_groups`
DROP INDEX IF EXISTS member_merge_groups_team_status;
DROP INDEX IF EXISTS member_merge_groups_project_status;
DROP TABLE IF EXISTS member_merge_groups;

-- B. Drop `last_global_dream_core_baseline`
ALTER TABLE team_playbooks DROP COLUMN IF EXISTS last_global_dream_core_baseline;

-- A. Drop `rank_level`
ALTER TABLE member_profiles DROP COLUMN IF EXISTS rank_level;

DELETE FROM schema_migrations WHERE version = 17;
