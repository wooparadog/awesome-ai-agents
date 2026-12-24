-- The name a user gave the session. Reported with presence, never inferred.
ALTER TABLE session_runs ADD COLUMN name TEXT;
