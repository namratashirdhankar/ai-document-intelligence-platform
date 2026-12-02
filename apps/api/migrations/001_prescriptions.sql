-- Additive schema; existing invoice processing remains unchanged.
-- owner_id must be derived from verified authentication, never LLM input.
CREATE TABLE IF NOT EXISTS prescriptions (
  id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  prescription_date DATE,
  doctor_name TEXT,
  diagnosis TEXT,
  notes TEXT,
  medicines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(medicines) = 'array'),
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'verified', 'rejected')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, document_id)
);
CREATE INDEX IF NOT EXISTS prescriptions_owner_date_idx
  ON prescriptions (owner_id, prescription_date DESC);
-- Before exposing APIs, add document ownership and enforce matching ownership
-- on every document reference. This migration alone does not provide isolation.
