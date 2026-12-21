-- Add multi-agent support to sessions (defaults existing rows to 'pi').
ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'pi';
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent);
