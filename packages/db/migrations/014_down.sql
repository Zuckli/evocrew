DROP INDEX IF EXISTS attempt_steers_pending_idx;
DROP TABLE IF EXISTS attempt_steers;
DELETE FROM schema_migrations WHERE version=14;
