DROP TRIGGER IF EXISTS immutable_member_skill_ledger ON member_skill_ledger;
DROP INDEX IF EXISTS member_skill_ledger_member;
DROP TABLE IF EXISTS member_skill_ledger;
DROP INDEX IF EXISTS member_skills_member_status;
DROP TABLE IF EXISTS member_skills;
DROP INDEX IF EXISTS member_profiles_blank_slate;
DROP TABLE IF EXISTS member_profiles;
DELETE FROM schema_migrations WHERE version=11;
