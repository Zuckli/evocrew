DROP TABLE conversation_events;
ALTER TABLE conversation_messages DROP COLUMN IF EXISTS status;
DELETE FROM schema_migrations WHERE version=7;