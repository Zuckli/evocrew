ALTER TABLE project_projections ADD COLUMN plane_project_id text;
CREATE UNIQUE INDEX project_projections_plane_project ON project_projections(tenant_id,plane_project_id) WHERE plane_project_id IS NOT NULL;
INSERT INTO schema_migrations(version) VALUES(5);