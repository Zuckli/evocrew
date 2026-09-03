DROP TRIGGER immutable_member_identity ON members;
DROP FUNCTION immutable_member_identity();
DELETE FROM schema_migrations WHERE version=2;
