-- Allow chunks indexed without an embedding provider (keyword search only).
-- Such rows use embedding_model 'keyword-only' and a NULL vector. Repeatable.
ALTER TABLE document_chunks ALTER COLUMN embedding DROP NOT NULL;
