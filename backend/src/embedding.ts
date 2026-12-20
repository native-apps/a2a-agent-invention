/**
 * Embeddings for the Chat DB, with a choice of model.
 *
 * Set EMBEDDING_PROVIDER in wrangler.toml:
 *   "embeddinggemma"  EmbeddingGemma 2 on Cloudflare Workers AI
 *                     ("@cf/google/embeddinggemma-2", 768 dimensions). It uses
 *                     this worker's own AI binding, so no API key is needed.
 *                     Mother Brain uses the same model locally, so vectors made
 *                     here and on the owner's computer share one vector space.
 *   anything else     VoyageAI, as before (needs the VOYAGE_API_KEY secret).
 *
 * The task prefixes are the ones the model expects and the same ones Mother
 * Brain adds locally: "title: ... | text: ..." for a stored message and
 * "task: search result | query: ..." for a search.
 */
import type { Ai } from "./types";



/** How many values a vector has for a provider. */
export function embeddingDimensions(provider: string | undefined): number {
  return provider === "embeddinggemma" ? 768 : 1024;
}

/** True when vectors are stored in the EmbeddingGemma column. */
export function usesEmbeddingGemma(provider: string | undefined): boolean {
  return provider === "embeddinggemma";
}

/** The table column that holds this provider's vectors. */
export function embeddingColumn(provider: string | undefined): "embedding" | "embedding_gemma2" {
  return usesEmbeddingGemma(provider) ? "embedding_gemma2" : "embedding";
}

/** The search function for this provider. Same parameters for both. */
export function matchFunctionName(provider: string | undefined): string {
  return usesEmbeddingGemma(provider) ? "match_visitor_messages_gemma2" : "match_visitor_messages";
}

const GEMMA_MODEL = "@cf/google/embeddinggemma-2";

/** The worker's Workers AI binding, declared in wrangler.toml [ai]. */

/**
 * Vectors for `texts`, in input order. `purpose` is "document" for text that
 * is stored, or "query" for text that is searched with.
 */
export async function embedTexts(
  ai: Ai | undefined,
  provider: string | undefined,
  voyageApiKey: string | undefined,
  embeddingModel: string | undefined,
  texts: string[],
  purpose: "document" | "query",
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const prefix = (text: string) =>
    purpose === "query" ? `task: search result | query: ${text}` : `title: none | text: ${text}`;

  if (usesEmbeddingGemma(provider)) {
    if (!ai) throw new Error("EmbeddingGemma needs the AI binding (wrangler.toml [ai])");
    // The model's context window is 8,192 tokens for everything in one request.
    // Messages are short; a small number per request keeps well inside it.
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 8) {
      const batch = texts.slice(i, i + 8).map(prefix);
      // The embedding overload of run; the chat overload returns unknown.
      const response = (await ai.run(GEMMA_MODEL, { input: batch })) as { data?: Array<{ embedding?: number[] }> };
      const vectors = response.data ?? [];
      if (vectors.length !== batch.length) {
        throw new Error(`EmbeddingGemma returned ${vectors.length} vectors for ${batch.length} texts`);
      }
      for (const item of vectors) {
        const vector = item.embedding;
        if (!Array.isArray(vector) || vector.length !== 768) {
          throw new Error("EmbeddingGemma returned a vector of the wrong size");
        }
        out.push(vector);
      }
    }
    return out;
  }

  // VoyageAI, as before.
  const apiKey = voyageApiKey;
  if (!apiKey) throw new Error("No embedding provider configured: choose EmbeddingGemma or add a VoyageAI key");
  const model = embeddingModel || "voyage-4-large";
  const response = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      // Sent exactly as before this file existed: VoyageAI vectors made by
      // earlier versions of this worker must keep matching new ones.
      input: texts,
      input_type: purpose === "query" ? "query" : "document",
    }),
    // Every caller catches this and carries on without an embedding.
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Voyage API error (${response.status}): ${err}`);
  }
  const data = (await response.json()) as { data: Array<{ embedding: number[] }> };
  return data.data.map((d) => d.embedding);
}

/** One text, one vector. */
export async function embedText(
  ai: Ai | undefined,
  provider: string | undefined,
  voyageApiKey: string | undefined,
  embeddingModel: string | undefined,
  text: string,
  purpose: "document" | "query",
): Promise<number[]> {
  const vectors = await embedTexts(ai, provider, voyageApiKey, embeddingModel, [text], purpose);
  return vectors[0];
}
