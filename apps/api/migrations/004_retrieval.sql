CREATE TABLE IF NOT EXISTS document_chunks (
  document_id UUID NOT NULL,
  owner_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding DOUBLE PRECISION[] NOT NULL,
  embedding_model TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(document_id,chunk_index),
  FOREIGN KEY(document_id,owner_id) REFERENCES documents(id,owner_id),
  CHECK(cardinality(embedding) BETWEEN 2 AND 3072)
);
CREATE INDEX IF NOT EXISTS document_chunks_owner_idx ON document_chunks(owner_id);
CREATE INDEX IF NOT EXISTS document_chunks_text_idx ON document_chunks USING GIN(to_tsvector('simple',content));
