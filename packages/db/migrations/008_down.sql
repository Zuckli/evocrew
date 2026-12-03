DROP TABLE IF EXISTS public_stream_events;
DROP TABLE IF EXISTS approval_requests;
DROP INDEX IF EXISTS decisions_application_pending;
ALTER TABLE decisions DROP CONSTRAINT IF EXISTS decisions_unknown_state;
ALTER TABLE decisions DROP CONSTRAINT IF EXISTS decisions_application_state;
ALTER TABLE decisions DROP CONSTRAINT IF EXISTS decisions_attempts_range;
ALTER TABLE decisions DROP COLUMN IF EXISTS unknown_state;
ALTER TABLE decisions DROP COLUMN IF EXISTS applied_at;
ALTER TABLE decisions DROP COLUMN IF EXISTS attempts;
-- application_error belongs to 004 and stays: down(008) must reproduce the exact 007 shape.
DELETE FROM schema_migrations WHERE version=8;