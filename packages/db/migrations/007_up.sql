ALTER TABLE conversation_messages ADD COLUMN status text NOT NULL DEFAULT 'complete' CHECK(status IN ('streaming','complete'));
CREATE TABLE conversation_events (
 tenant_id text NOT NULL, conversation_id text NOT NULL, seq bigint NOT NULL CHECK(seq>0),
 kind text NOT NULL CHECK(kind IN ('message.created','message.delta','message.completed','decision.recorded')),
 data jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,conversation_id,seq),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
);
CREATE INDEX conversation_events_page ON conversation_events(tenant_id,conversation_id,seq);
INSERT INTO schema_migrations(version) VALUES(7);