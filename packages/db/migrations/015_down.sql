-- Reverses 015_up.sql: removes the handoff plane, conversation attachments and the widened domains.

-- Rows that only exist because of this migration must go before the narrower CHECKs come back.
DELETE FROM decisions WHERE status = 'superseded';
DELETE FROM decisions
 WHERE tenant_id IN (SELECT tenant_id FROM conversation_messages WHERE role = 'leader')
   AND message_id IN (SELECT id FROM conversation_messages WHERE role = 'leader');
DELETE FROM conversation_messages WHERE role = 'leader';
DELETE FROM conversation_events
 WHERE kind IN ('decision.updated', 'handoff.started', 'handoff.updated', 'handoff.ended');

-- E. conversation_events kinds back to the original four.
ALTER TABLE conversation_events DROP CONSTRAINT IF EXISTS conversation_events_kind_check;
ALTER TABLE conversation_events
  ADD CONSTRAINT conversation_events_kind_check
  CHECK (kind IN ('message.created', 'message.delta', 'message.completed', 'decision.recorded'));

-- C. conversation_messages back to user/superagent/system only.
DROP INDEX IF EXISTS conversation_messages_superagent_ctx;
DROP INDEX IF EXISTS conversation_messages_leader_attempt_unique;
ALTER TABLE conversation_messages DROP COLUMN IF EXISTS metadata;
ALTER TABLE conversation_messages DROP COLUMN IF EXISTS source_attempt_id;
ALTER TABLE conversation_messages DROP COLUMN IF EXISTS speaker_member_id;
ALTER TABLE conversation_messages DROP COLUMN IF EXISTS handoff_id;
ALTER TABLE conversation_messages DROP CONSTRAINT IF EXISTS conversation_messages_role_check;
ALTER TABLE conversation_messages
  ADD CONSTRAINT conversation_messages_role_check CHECK (role IN ('user', 'superagent', 'system'));

-- D. decisions back to proposed/accepted/overridden.
DROP INDEX IF EXISTS decisions_pending_conversation;
DROP INDEX IF EXISTS decisions_confirm_key;
ALTER TABLE decisions DROP COLUMN IF EXISTS confirm_key;
ALTER TABLE decisions DROP COLUMN IF EXISTS superseded_by;
ALTER TABLE decisions DROP COLUMN IF EXISTS handoff_summary;
ALTER TABLE decisions DROP COLUMN IF EXISTS project_brief;
ALTER TABLE decisions DROP CONSTRAINT IF EXISTS decisions_status_check;
ALTER TABLE decisions
  ADD CONSTRAINT decisions_status_check CHECK (status IN ('proposed', 'accepted', 'overridden'));

-- B. conversation attachments.
DROP INDEX IF EXISTS conversation_attachments_staged;
DROP INDEX IF EXISTS conversation_attachments_msg;
DROP INDEX IF EXISTS conversation_attachments_conv;
DROP TABLE IF EXISTS conversation_attachments;

-- A. conversation handoffs.
DROP INDEX IF EXISTS conversation_handoffs_conversation_page;
DROP INDEX IF EXISTS conversation_handoffs_idle_due;
DROP INDEX IF EXISTS conversation_handoffs_one_active_project;
DROP INDEX IF EXISTS conversation_handoffs_one_active;
DROP TABLE IF EXISTS conversation_handoffs;

DELETE FROM schema_migrations WHERE version=15;