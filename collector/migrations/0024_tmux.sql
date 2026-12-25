-- Where the session runs in tmux on its own machine. Reported with presence.
ALTER TABLE session_runs ADD COLUMN tmux_session TEXT;
ALTER TABLE session_runs ADD COLUMN tmux_window INTEGER;
