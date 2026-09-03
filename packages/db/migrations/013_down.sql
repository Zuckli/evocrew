DROP INDEX IF EXISTS members_parent_created;
DROP INDEX IF EXISTS member_skill_ledger_source_project;
DROP INDEX IF EXISTS member_skills_source_project;
DROP INDEX IF EXISTS asset_transfers_intent_state_ver;
DROP INDEX IF EXISTS asset_intents_project_asset;
DROP INDEX IF EXISTS project_projections_team_observed;
DROP INDEX IF EXISTS project_events_project_kind_seq;
DROP INDEX IF EXISTS worker_events_attempt_observed;
DROP INDEX IF EXISTS attempts_binding_gen_created;
DROP INDEX IF EXISTS bindings_member_created;
DROP INDEX IF EXISTS bindings_project_workitem_gen;

DELETE FROM schema_migrations WHERE version=13;
