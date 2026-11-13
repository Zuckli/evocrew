-- Reverses 016_up.sql cleanly back to schema version 15.

-- D. Restore `team_dream_ledger.action` domain.
ALTER TABLE team_dream_ledger DISABLE TRIGGER immutable_team_dream_ledger;
DELETE FROM team_dream_ledger
 WHERE action IN (
   'leader_lesson_update',
   'probation_promote',
   'probation_retire',
   'member_merge_retire',
   'member_retire',
   'reserve_replenished'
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
    'dream_completed'
  ));

-- C. Drop Leader management lessons.
DROP INDEX IF EXISTS leader_management_lessons_team_status;
DROP TABLE IF EXISTS leader_management_lessons;

-- B. Drop Worker working notes.
DROP INDEX IF EXISTS member_notes_member_status;
DROP TABLE IF EXISTS member_notes;

-- A. Restore `member_profiles.roster_tier` to ('core', 'ephemeral_fork').
UPDATE member_profiles
SET roster_tier = 'core'
WHERE roster_tier IN ('reserve', 'probationary');

ALTER TABLE member_profiles DROP COLUMN IF EXISTS probation_started_at;
ALTER TABLE member_profiles DROP CONSTRAINT IF EXISTS member_profiles_roster_tier_check;
ALTER TABLE member_profiles
  ADD CONSTRAINT member_profiles_roster_tier_check
  CHECK (roster_tier IN ('core', 'ephemeral_fork'));

DELETE FROM schema_migrations WHERE version = 16;
