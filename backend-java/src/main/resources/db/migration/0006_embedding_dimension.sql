-- 0006: the database checks that a stored vector has the dimension its model id names.
-- Never edit this file after it has run anywhere. Add a new numbered file instead.
--
-- ai_chunks.embedding is real[], so a model with another dimension (768 for nomic-embed-text instead of
-- 256 for the fake one) needs no column change: a model change re-indexes every sheet, because the model is
-- part of the fingerprint. What was missing is a guard. unnest() of two arrays of different length pads
-- with NULL, so a vector of the wrong length would be ranked with a wrong score instead of failing.
-- Model ids end with their dimension: 'fake-hash-256', 'ollama:nomic-embed-text:768', 'http:voyage-3.5-lite:1024'.
ALTER TABLE ai_chunks
  ADD CONSTRAINT ai_chunks_embedding_dimension
  CHECK (embedding_model ~ '[:-][0-9]+$' AND cardinality(embedding) = substring(embedding_model from '[0-9]+$')::int);
