CREATE FUNCTION immutable_member_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF ROW(NEW.tenant_id,NEW.id,NEW.team_id,NEW.role,NEW.parent_member_id,NEW.fork_snapshot_id,NEW.fork_request_id)
 IS DISTINCT FROM ROW(OLD.tenant_id,OLD.id,OLD.team_id,OLD.role,OLD.parent_member_id,OLD.fork_snapshot_id,OLD.fork_request_id)
 THEN RAISE EXCEPTION 'member identity and ancestry immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_member_identity BEFORE UPDATE ON members FOR EACH ROW EXECUTE FUNCTION immutable_member_identity();
INSERT INTO schema_migrations(version) VALUES(2);
