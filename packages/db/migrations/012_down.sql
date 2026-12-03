DROP TRIGGER IF EXISTS immutable_team_dream_ledger ON team_dream_ledger;
DROP INDEX IF EXISTS team_dream_ledger_team;
DROP TABLE IF EXISTS team_dream_ledger;

ALTER TABLE member_skill_ledger DISABLE TRIGGER immutable_member_skill_ledger;
DELETE FROM member_skill_ledger WHERE action IN ('dream_harmonize', 'dream_merge');
ALTER TABLE member_skill_ledger ENABLE TRIGGER immutable_member_skill_ledger;

ALTER TABLE member_skill_ledger DROP CONSTRAINT IF EXISTS member_skill_ledger_action_check;
ALTER TABLE member_skill_ledger
 ADD CONSTRAINT member_skill_ledger_action_check
 CHECK(action IN ('create', 'patch', 'rewrite', 'write_file', 'remove_file', 'delete', 'archive', 'restore', 'pin', 'unpin', 'lock', 'unlock', 'fork_inherit'));

DROP INDEX IF EXISTS member_profiles_roster_tier;
ALTER TABLE member_profiles DROP COLUMN IF EXISTS roster_tier;

DROP TABLE IF EXISTS team_playbooks;

DELETE FROM schema_migrations WHERE version=12;
