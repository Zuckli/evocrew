CREATE TABLE decisions (
 tenant_id text NOT NULL, id text NOT NULL, conversation_id text NOT NULL, message_id text NOT NULL,
 actor text NOT NULL, intent text NOT NULL,
 decision text NOT NULL CHECK(decision IN ('new_project','attach_to_existing','ask_user')),
 project_id text, team_choice text CHECK(team_choice IN ('reuse','create','fork_member')), team_id text,
 proposed_project_name text, rationale text NOT NULL, confidence double precision NOT NULL CHECK(confidence>=0 AND confidence<=1),
 requires_user_confirm boolean NOT NULL, alternatives jsonb NOT NULL DEFAULT '[]'::jsonb,
 status text NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','accepted','overridden')),
 override_reason text, override_key text, override_digest text, command_id text, application_error text,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,message_id),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id),
 FOREIGN KEY(tenant_id,message_id) REFERENCES conversation_messages(tenant_id,id)
);
CREATE INDEX decisions_conversation_page ON decisions(tenant_id,conversation_id,created_at,id);
INSERT INTO schema_migrations(version) VALUES(4);
