ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS medical_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  record_id UUID NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','update','delete')),
  version INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS medical_audit_owner_idx ON medical_audit_logs(owner_id, created_at DESC);
