-- WBS-9.1: Composite indexes for high-frequency UI projections, workitem boards, deliverables, personas, and multiplexed SSE streams.

CREATE INDEX IF NOT EXISTS bindings_project_workitem_gen
  ON bindings(tenant_id, project_id, workitem_id, generation DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS bindings_member_created
  ON bindings(tenant_id, member_id, created_at DESC);

CREATE INDEX IF NOT EXISTS attempts_binding_gen_created
  ON attempts(tenant_id, binding_id, binding_generation, created_at DESC);

CREATE INDEX IF NOT EXISTS worker_events_attempt_observed
  ON worker_events(tenant_id, attempt_id, observed_at ASC, local_seq ASC)
  WHERE kind <> 'assistant.toolcall_delta';

CREATE INDEX IF NOT EXISTS project_events_project_kind_seq
  ON project_events(tenant_id, project_id, kind, seq ASC);

CREATE INDEX IF NOT EXISTS project_projections_team_observed
  ON project_projections(tenant_id, team_id, observed_at DESC);

CREATE INDEX IF NOT EXISTS asset_intents_project_asset
  ON asset_intents(tenant_id, project_id, COALESCE(asset_id, id));

CREATE INDEX IF NOT EXISTS asset_transfers_intent_state_ver
  ON asset_transfers(tenant_id, intent_id, version DESC)
  WHERE state IN ('verified', 'registration_pending', 'registered');

CREATE INDEX IF NOT EXISTS member_skills_source_project
  ON member_skills(tenant_id, source_project_id, updated_at DESC)
  WHERE status = 'active' AND source_project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS member_skill_ledger_source_project
  ON member_skill_ledger(tenant_id, source_project_id, created_at ASC)
  WHERE source_project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS members_parent_created
  ON members(tenant_id, parent_member_id, created_at ASC)
  WHERE parent_member_id IS NOT NULL;

INSERT INTO schema_migrations(version) VALUES(13);
