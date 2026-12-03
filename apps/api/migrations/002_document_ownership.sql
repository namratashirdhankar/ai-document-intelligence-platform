-- Existing anonymous invoice documents remain anonymous; never assign them to a new user.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS owner_id TEXT;
CREATE INDEX IF NOT EXISTS documents_owner_created_idx ON documents(owner_id, created_at DESC);
-- A composite FK prevents cross-owner prescription/document references even outside the API.
CREATE UNIQUE INDEX IF NOT EXISTS documents_id_owner_idx ON documents(id, owner_id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'prescriptions_document_owner_fk' AND conrelid = 'prescriptions'::regclass) THEN
    ALTER TABLE prescriptions ADD CONSTRAINT prescriptions_document_owner_fk
      FOREIGN KEY (document_id, owner_id) REFERENCES documents(id, owner_id);
  END IF;
END $$;
