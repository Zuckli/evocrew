DROP TABLE conversation_messages;
DROP TABLE conversation_commands;
DROP TABLE conversations;
DELETE FROM schema_migrations WHERE version=3;