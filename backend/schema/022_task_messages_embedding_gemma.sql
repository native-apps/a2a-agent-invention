-- 022_task_messages_embedding_gemma.sql
-- EmbeddingGemma 2 vectors for the A2A Agent's chat table.
--
-- Mother Brain's Project Settings can select EmbeddingGemma 2 as a project's
-- embedding model. When they do, the same model is used in both places:
--   - Mother Brain's Vec-Worker embeds this table's messages locally;
--   - the A2A Agent's own worker embeds each new message and each search query
--     with "@cf/google/embeddinggemma-2" on Cloudflare Workers AI.
-- Both make 768-value vectors in the same vector space, so a query made in the
-- cloud finds messages that were embedded on the Mac, and the other way round.
--
-- The VoyageAI vectors in `embedding` are left untouched. Everything here
-- only adds and is safe to run again (IF NOT EXISTS / CREATE OR REPLACE).

ALTER TABLE task_messages ADD COLUMN IF NOT EXISTS embedding_gemma2 VECTOR(768);

CREATE INDEX IF NOT EXISTS idx_task_messages_embedding_gemma2
  ON task_messages USING hnsw (embedding_gemma2 vector_cosine_ops);

-- The EmbeddingGemma version of match_visitor_messages (007_cross_device_recall):
-- the same parameters and the same returned columns, so the worker can call
-- one or the other with the same arguments. Only the vector column differs.
CREATE OR REPLACE FUNCTION match_visitor_messages_gemma2(
  p_query_embedding VECTOR(768),
  p_visitor_ids TEXT[],
  p_match_threshold FLOAT DEFAULT 0.3,
  p_match_count INT DEFAULT 10
)
RETURNS TABLE (
  id UUID,
  task_id UUID,
  role TEXT,
  parts JSONB,
  visitor_id TEXT,
  created_at TIMESTAMPTZ,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    tm.id,
    tm.task_id,
    tm.role,
    tm.parts,
    tm.visitor_id,
    tm.created_at,
    1 - (tm.embedding_gemma2 <=> p_query_embedding) AS similarity
  FROM task_messages tm
  WHERE tm.visitor_id = ANY(p_visitor_ids)
    AND tm.embedding_gemma2 IS NOT NULL
    AND 1 - (tm.embedding_gemma2 <=> p_query_embedding) > p_match_threshold
  ORDER BY tm.embedding_gemma2 <=> p_query_embedding
  LIMIT p_match_count;
END;
$$;
