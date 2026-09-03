ALTER TABLE decisions DROP COLUMN IF EXISTS reply_text;
ALTER TABLE decisions DROP COLUMN IF EXISTS fallback_reason;
ALTER TABLE decisions DROP COLUMN IF EXISTS engine;
DELETE FROM schema_migrations WHERE version=6;