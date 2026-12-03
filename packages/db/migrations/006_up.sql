ALTER TABLE decisions ADD COLUMN engine text NOT NULL DEFAULT 'rules' CHECK(engine IN ('rules','pi'));
ALTER TABLE decisions ADD COLUMN fallback_reason text;
ALTER TABLE decisions ADD COLUMN reply_text text;
INSERT INTO schema_migrations(version) VALUES(6);