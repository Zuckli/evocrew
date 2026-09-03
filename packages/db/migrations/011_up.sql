-- WBS-7.1: Member persona library, Hermes-compatible SKILL.md store, and immutable skill evolution ledger.

CREATE TABLE member_profiles (
 tenant_id text NOT NULL,
 member_id text NOT NULL,
 display_name text NOT NULL CHECK(length(btrim(display_name)) > 0),
 bio text NOT NULL DEFAULT '',
 specialty_tags text[] NOT NULL DEFAULT '{}'::text[],
 bounded_memory text NOT NULL DEFAULT '' CHECK(char_length(bounded_memory) <= 2200),
 runner_config jsonb NOT NULL DEFAULT '{}'::jsonb,
 is_blank_slate boolean NOT NULL DEFAULT true,
 revision integer NOT NULL DEFAULT 1,
 actor_id text NOT NULL,
 correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id, member_id),
 FOREIGN KEY(tenant_id, member_id) REFERENCES members(tenant_id, id)
);
CREATE INDEX member_profiles_blank_slate ON member_profiles(tenant_id, is_blank_slate);

CREATE TABLE member_skills (
 tenant_id text NOT NULL,
 id text NOT NULL,
 member_id text NOT NULL,
 slug text NOT NULL CHECK(slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
 name text NOT NULL CHECK(length(btrim(name)) > 0),
 -- The 80-character contract for skill descriptions is enforced in the application (`SKILL_DESCRIPTION_MAX_CHARS` in
 -- packages/db/src/persona.ts). The database only enforces the equivalent worst-case UTF-8 byte ceiling (80 x 4 = 320),
 -- because `char_length()` is encoding dependent: on a C-locale cluster (`server_encoding = SQL_ASCII`, used by the
 -- local test/dev Postgres) it counts bytes, so a legitimate CJK description would be rejected there but accepted on a
 -- UTF-8 cluster, and the resulting check violation makes Postgres build a truncated failing-row DETAIL that raises
 -- 22021 `invalid byte sequence for encoding "UTF8"` when the row contains multibyte text.
 description text NOT NULL CHECK(length(btrim(description)) > 0 AND octet_length(description) <= 320),
 category text NOT NULL DEFAULT 'general' CHECK(length(btrim(category)) > 0),
 tags text[] NOT NULL DEFAULT '{}'::text[],
 skill_md text NOT NULL CHECK(length(btrim(skill_md)) > 0),
 supporting_files jsonb NOT NULL DEFAULT '{}'::jsonb,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'stale', 'archived')),
 pinned boolean NOT NULL DEFAULT false,
 locked boolean NOT NULL DEFAULT false,
 use_count integer NOT NULL DEFAULT 0 CHECK(use_count >= 0),
 last_used_at timestamptz,
 source_project_id text,
 source_workitem_id text,
 source_attempt_id text,
 content_sha256 text NOT NULL,
 revision integer NOT NULL DEFAULT 1,
 actor_id text NOT NULL,
 correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id, id),
 UNIQUE(tenant_id, member_id, slug),
 FOREIGN KEY(tenant_id, member_id) REFERENCES members(tenant_id, id)
);
CREATE INDEX member_skills_member_status ON member_skills(tenant_id, member_id, status);

CREATE TABLE member_skill_ledger (
 tenant_id text NOT NULL,
 id text NOT NULL,
 member_id text NOT NULL,
 skill_id text NOT NULL,
 slug text NOT NULL,
 action text NOT NULL CHECK(action IN ('create', 'patch', 'rewrite', 'write_file', 'remove_file', 'delete', 'archive', 'restore', 'pin', 'unpin', 'lock', 'unlock', 'fork_inherit')),
 before_sha256 text,
 after_sha256 text,
 diff_summary text,
 source_project_id text,
 source_workitem_id text,
 source_attempt_id text,
 actor_id text NOT NULL,
 correlation_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id, id),
 FOREIGN KEY(tenant_id, member_id) REFERENCES members(tenant_id, id)
);
CREATE INDEX member_skill_ledger_member ON member_skill_ledger(tenant_id, member_id, created_at DESC);
CREATE TRIGGER immutable_member_skill_ledger BEFORE UPDATE OR DELETE ON member_skill_ledger FOR EACH ROW EXECUTE FUNCTION immutable_record();

-- Seed default persona rows for any pre-existing members so runtime reads never see uninitialized members.
INSERT INTO member_profiles(tenant_id, member_id, display_name, bio, is_blank_slate, actor_id, correlation_id)
SELECT m.tenant_id, m.id,
 CASE WHEN m.role = 'leader' THEN 'Leader · ' || substring(m.id from 1 for 8)
      ELSE 'Worker · ' || substring(m.id from 1 for 8) END,
 CASE WHEN m.role = 'leader' THEN '团队负责人：负责项目纵览、任务拆解、依赖规划、成果验收与最终交付汇总。'
      ELSE '' END,
 CASE WHEN m.role = 'leader' THEN false ELSE m.memory_head IS NULL END,
 m.actor_id, m.correlation_id
FROM members m
ON CONFLICT(tenant_id, member_id) DO NOTHING;

INSERT INTO schema_migrations(version) VALUES(11);
