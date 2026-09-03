-- Automatically initializes the isolated integration test database alongside `harness_dev`.
-- Integration tests enforce a `/harness_test` database name guard and isolate each suite
-- in an ephemeral `test_<uuid>` schema that is dropped on teardown.
CREATE DATABASE harness_test;
