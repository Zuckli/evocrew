-- Reverses 018_up.sql cleanly back to schema version 17.

-- C. Restore `team_dream_ledger.action` check constraint to v17 domain
ALTER TABLE team_dream_ledger DISABLE TRIGGER immutable_team_dream_ledger;
DELETE FROM team_dream_ledger
 WHERE action IN (
   'member_moved_to_reserve',
   'member_promoted_to_core'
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
    'reserve_replenished',
    'merge_group_planned',
    'merge_group_completed',
    'merge_group_failed',
    'global_dream_completed'
  ));

-- B. Drop `projects_since_last_global_dream`
ALTER TABLE team_playbooks DROP COLUMN IF EXISTS projects_since_last_global_dream;

-- A. Drop `clean_project_tiers_awarded`
ALTER TABLE member_profiles DROP COLUMN IF EXISTS clean_project_tiers_awarded;

DELETE FROM schema_migrations WHERE version = 18;
