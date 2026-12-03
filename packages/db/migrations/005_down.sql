DROP INDEX IF EXISTS project_projections_plane_project;
ALTER TABLE project_projections DROP COLUMN IF EXISTS plane_project_id;
DELETE FROM schema_migrations WHERE version=5;