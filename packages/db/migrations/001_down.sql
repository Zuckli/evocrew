DROP TABLE IF EXISTS project_events, asset_transfers, job_handles, worker_events, execution_leases, mailbox, timers, outbox, inbox, approvals, barriers, policy_projections, operations, effect_invocations, logical_effects, commands, leader_sessions, attempts, context_manifests, bindings, project_projections, memory_entries, branch_snapshots CASCADE;
ALTER TABLE teams DROP CONSTRAINT IF EXISTS teams_tenant_id_leader_id_fkey;
DROP TABLE members, teams, authority, schema_migrations CASCADE;
DROP FUNCTION IF EXISTS binding_role_valid(), immutable_record(), enforce_team_leader();
