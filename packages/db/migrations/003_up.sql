CREATE TABLE conversations (
 tenant_id text NOT NULL, id text NOT NULL, title text NOT NULL, created_by text NOT NULL,
 client_conversation_id text NOT NULL, idempotency_key text NOT NULL, create_digest text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,created_by,client_conversation_id), UNIQUE(tenant_id,created_by,idempotency_key)
);
CREATE INDEX conversations_owner_page ON conversations(tenant_id,created_by,created_at DESC,id DESC);
CREATE TABLE conversation_commands (
 tenant_id text NOT NULL, id text NOT NULL, conversation_id text NOT NULL, actor_id text NOT NULL,
 idempotency_key text NOT NULL, payload_digest text NOT NULL,
 status text NOT NULL CHECK(status IN ('accepted','confirmed','rejected')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,conversation_id,actor_id,idempotency_key),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
);
CREATE TABLE conversation_messages (
 tenant_id text NOT NULL, id text NOT NULL, conversation_id text NOT NULL, seq bigint NOT NULL CHECK(seq>0),
 role text NOT NULL CHECK(role IN ('user','superagent','system')), content text NOT NULL,
 client_message_id text NOT NULL, decision_id text, project_ref text, command_id text NOT NULL,
 idempotency_key text NOT NULL, payload_digest text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(conversation_id,client_message_id),
 UNIQUE(tenant_id,conversation_id,seq), UNIQUE(tenant_id,conversation_id,idempotency_key),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id),
 FOREIGN KEY(tenant_id,command_id) REFERENCES conversation_commands(tenant_id,id)
);
CREATE INDEX conversation_messages_page ON conversation_messages(tenant_id,conversation_id,seq DESC);
INSERT INTO schema_migrations(version) VALUES(3);