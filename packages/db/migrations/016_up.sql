-- Org Self-Evolution v2:
--   1. Natural 4-tier roster (`reserve` / `probationary` / `core` / `ephemeral_fork`) + `probation_started_at`
--   2. Worker dual-track personal knowledge (`member_notes` vs `member_skills`)
--   3. Leader independent management lessons (`leader_management_lessons`)
--   4. Widened `team_dream_ledger.action` for dual-loop Leader reflection & roster metabolism

-- A. Widen `member_profiles.roster_tier` and track probation start time.
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'member_profiles'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])roster_tier([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE member_profiles DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE member_profiles
  ADD CONSTRAINT member_profiles_roster_tier_check
  CHECK (roster_tier IN ('reserve', 'probationary', 'core', 'ephemeral_fork'));

ALTER TABLE member_profiles
  ADD COLUMN IF NOT EXISTS probation_started_at timestamptz;

-- Reclassify existing blank-slate non-fork workers into the `reserve` pool.
UPDATE member_profiles mp
SET roster_tier = 'reserve'
FROM members m
WHERE m.tenant_id = mp.tenant_id
  AND m.id = mp.member_id
  AND m.role = 'member'
  AND mp.is_blank_slate = true
  AND mp.roster_tier = 'core';

-- B. Worker working notes (`member_notes`): tactical tips, pitfalls & domain nuances distinct from SKILL.md.
CREATE TABLE member_notes (
  tenant_id text NOT NULL,
  id text NOT NULL,
  member_id text NOT NULL,
  topic text NOT NULL CHECK (length(btrim(topic)) > 0 AND octet_length(topic) <= 640),
  content text NOT NULL CHECK (length(btrim(content)) > 0 AND octet_length(content) <= 32000),
  tags text[] NOT NULL DEFAULT '{}'::text[],
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'promoted', 'archived')),
  promoted_skill_slug text,
  hit_count integer NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  verified_project_ids text[] NOT NULL DEFAULT '{}'::text[],
  source_project_id text,
  source_workitem_id text,
  source_attempt_id text,
  last_hit_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  actor_id text NOT NULL,
  correlation_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)
);

CREATE INDEX member_notes_member_status
  ON member_notes(tenant_id, member_id, status, updated_at DESC);

-- C. Leader independent management lessons (loaded on planning, updated during Post-Mortem self-reflection).
CREATE TABLE leader_management_lessons (
  tenant_id text NOT NULL,
  id text NOT NULL,
  team_id text NOT NULL,
  category text NOT NULL DEFAULT 'general'
    CHECK (category IN ('decomposition', 'staffing', 'expectation', 'review', 'efficiency', 'general')),
  lesson text NOT NULL CHECK (length(btrim(lesson)) > 0 AND octet_length(lesson) <= 2400),
  source_project_id text,
  source_attempt_id text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  actor_id text NOT NULL,
  correlation_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams(tenant_id, id)
);

CREATE INDEX leader_management_lessons_team_status
  ON leader_management_lessons(tenant_id, team_id, status, updated_at DESC);

-- D. Widen `team_dream_ledger.action` for Leader self-reflection and roster lifecycle governance.
DO $$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relname = 'team_dream_ledger'
      AND ns.nspname = current_schema()
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~ '(^|[^a-z_])action([^a-z_]|$)'
  LOOP
    EXECUTE format('ALTER TABLE team_dream_ledger DROP CONSTRAINT %I', target.conname);
  END LOOP;
END $$;

ALTER TABLE team_dream_ledger
  ADD CONSTRAINT team_dream_ledger_action_check
  CHECK (action IN (
    'playbook_update',
    'team_asset_write',
    'team_asset_remove',
    'skill_harmonize',
    'fork_merge_retire',
    'fork_promote',
    'dream_completed',
    'leader_lesson_update',
    'probation_promote',
    'probation_retire',
    'member_merge_retire',
    'member_retire',
    'reserve_replenished'
  ));

INSERT INTO schema_migrations(version) VALUES(16);
