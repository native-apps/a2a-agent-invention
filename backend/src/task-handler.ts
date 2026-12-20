import type {
  Message,
  TaskState,
  TaskStatus,
  TaskHistoryEvent,
  Artifact,
  Part,
  TextPart,
  Ai,
} from "./types";
import { SupabaseClient } from "./supabase";
import {
  agenticChat,
  buildGatewayHeaders,
  getGatewayUrl,
  type ToolCallInfo,
} from "./mcp";
import { filterResponse } from "./security";
import { buildSystemPrompt, setBusinessGoals, SOUL_MD, getCoreNeighborDoctrine, getAllChatsSops } from "./knowledge-base";
import type { Env } from "./types";
import { getNeighborToolDefs, executeNeighborTool } from "./neighbor";
import {
  callWebsiteMcp,
  isWebsiteMcpConfigured,
  getRuntimeWebsiteTools,
  type WebsiteTool,
} from "./website-mcp";
import {
  callCloudMcpTool,
  isCloudMcpConfigured,
  checkCloudMcpHealth,
  getCloudMcpUrl,
  getForceCloudMcp,
} from "./cf-mcp-mirror";

/**
 * Valid skill IDs are now dynamic — any skill ID from the agent card is accepted.
 * Skill IDs are populated at runtime from the AGENT_SKILLS_JSON env var.
 * The system prompt for each skill is built by buildSystemPrompt() in knowledge-base.ts.
 */
const validSkillIds = new Set<string>();

/**
 * Insert a row into a table, degrading gracefully when optional columns are
 * missing (fresh Supabase project with only the base schema).
 *
 * PostgREST rejects INSERTs that reference columns which don't exist on the
 * table. The agent must work for EVERY website out of the box, so optional
 * identity columns (license_key, customer_id) can never block a message:
 *
 *   1. Try with the optional identity columns included (full schema).
 *   2. On failure, retry with only the base + visitor columns.
 *   3. On failure, retry with the absolute base columns only.
 *
 * The column check happens per call (cheap; failures only occur on the first
 * message when the schema is incomplete, and PostgREST caches the schema).
 */
export async function insertResilient<T>(
  db: SupabaseClient,
  table: string,
  fullRow: Record<string, unknown>,
  optionalKeys: string[],
  baseRow?: Record<string, unknown>,
): Promise<T[]> {
  // Attempt 1: full row (all columns, including optional identity columns)
  try {
    return await db.from(table).then((q) => q.insert<T>(fullRow));
  } catch {
    // Attempt 2: strip optional columns (license_key, customer_id, …)
    const withoutOptional: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fullRow)) {
      if (!optionalKeys.includes(k)) withoutOptional[k] = v;
    }
    try {
      return await db.from(table).then((q) => q.insert<T>(withoutOptional));
    } catch {
      // Attempt 3: absolute base columns only (survives a truly minimal DB)
      if (baseRow) {
        return await db.from(table).then((q) => q.insert<T>(baseRow));
      }
      // No base fallback — rethrow the attempt-2 error
      throw new Error(
        `Supabase INSERT failed for ${table} (missing columns or other error)`,
      );
    }
  }
}

/** Register skill IDs from the deployed agent card (called from index.ts middleware). */
export function registerSkillIds(skills: { id: string }[] | undefined) {
  if (!skills) return;
  for (const skill of skills) {
    validSkillIds.add(skill.id);
  }
}

/** Display names for skills (used in logs and metadata). Falls back to the skill ID itself. */
export function getSkillName(skillId: string): string {
  const names: Record<string, string> = {
    general: "General",
    "general-support": "General Support",
    "product-info": "Product Information",
    "technical-support": "Technical Support",
    "developer-onboarding": "Developer Onboarding",
    "a2a-integration": "A2A Integration Support",
    "enterprise-sales": "Enterprise & Sales",
  };
  return (
    names[skillId] ||
    skillId.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

/**
 * Embed text via Voyage AI API.
 * Returns a float array (1024 dimensions for voyage-4-large).
 */
/** Vectors for the Chat DB: EmbeddingGemma 2 on Workers AI, or VoyageAI. */
import {
  embedText as embedWithProvider,
  embeddingColumn,
  matchFunctionName,
  usesEmbeddingGemma,
} from "./embedding";

async function embedText(
  text: string,
  apiKey: string,
  model: string = "voyage-4-large",
): Promise<number[]> {
  const response = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: [text],
      input_type: "document",
    }),
    // v1.2.351 — THIS was the unguarded fetch behind the hang class documented
    // since v1.2.344 ("identical messages completed in 8s or hung forever"):
    // 2026-09-22 12:49 live incident — knock stored, reply never generated,
    // both agents silent 8+ min, website fine minutes later. All callers catch
    // and degrade gracefully (no embedding → semantic recall skipped, reply OK).
    signal: AbortSignal.timeout(12_000),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Voyage API error (${response.status}): ${err}`);
  }

  const data = (await response.json()) as {
    data: Array<{ embedding: number[] }>;
  };

  return data.data[0].embedding;
}

/**
 * v1.2.349 — detects business-terms content in the agent's own past turns
 * (prices, plans, packages, discounts, terms). Those turns get an in-array
 * historical label so the model can't blindly repeat its own old quotes.
 */
const PAST_TERMS_RX =
  /\b(price|prices|pricing|cost|costs|\$\d|plan|plans|package|packages|discount|coupon|deposit|terms?|per month|per year|\/mo|\/yr)\b/i;

/**
 * Recall visitor's past conversations using two strategies:
 * 1. Semantic search (vector similarity) — finds relevant messages by meaning
 * 2. Chronological recall — gets recent messages for immediate context
 *
 * Returns a formatted context string to inject into the AI prompt.
 */
/**
 * v1.2.319 — Recent conversation turns as chat-level messages. The
 * system-prompt visitor-memory block proved ignorable by the model (it
 * trusted an empty search_chat_history tool result over its own prompt
 * memory — the 2026-09-08 amnesia reports). Chat-level history cannot be
 * ignored: the turns sit in the message array like any native conversation.
 */
async function getRecentTurns(
  db: SupabaseClient,
  visitorId: string,
  limit = 6,
): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  try {
    // Same query shape as recallVisitorContext Strategy 1 (.in, not .eq) —
    // that one provably works from inside the Worker; .eq failed silently.
    const rows = (await db
      .from("task_messages")
      .then((q) =>
        q
          .select("role,parts,created_at,metadata")
          .in("visitor_id", [visitorId])
          .order("created_at", false)
          .limit(limit)
          .get<{
            role: string;
            parts: Array<{ type: string; text?: string }>;
            created_at: string;
            metadata?: Record<string, unknown> | null;
          }>(),
      )) || [];
    console.log(`[chat-history] ${visitorId}: ${rows.length} prior turn(s) for chat context`);
    return rows
      .reverse() // chronological
      .map((r) => {
        let content =
          (r.parts
            ?.filter((p) => p.type === "text")
            .map((p) => p.text || "")
            .join("") || "").slice(0, 800);
        // v1.2.349 — stale-facts guard at the message-array level. These turns
        // ride as REAL chat messages, where a system-prompt label proved
        // ignorable (verified live 2026-09-22: v1.2.348's trust-split recall
        // was overridden by the model repeating its own unlabeled prior turn
        // quoting outdated prices). The label must travel WITH the content.
        // v1.2.352 — for NEIGHBOR threads, labels proved insufficient against
        // dense poison (~25 stale price quotes in one thread out-weighed every
        // label; live-verified 2026-09-22 post-content-fix). Term-bearing agent
        // turns are now OMITTED from neighbor contexts entirely — the model
        // must ground business facts in current knowledge, not imitate its
        // own past. DB history stays intact (doctrine: never purge).
        const isNeighborThread = visitorId.startsWith("neighbor:");
        if (r.role === "agent" && PAST_TERMS_RX.test(content)) {
          content = isNeighborThread
            ? "[your earlier pricing reply is omitted from context — it may be outdated or wrong; quote current prices ONLY from your current knowledge in this prompt]"
            : "[past reply — historical; re-verify prices/terms against current knowledge before repeating] " + content;
        }
        // v1.2.350 — sender-side guard: a neighbor's past answers (stored
        // user-role by the outbound knock pipeline) are ALSO stale-able —
        // live incident 12:29 2026-09-22: Knick's memory of Anakimota's
        // hallucinated "Brand Snapshot" catalog poisoned his knock COMPOSE
        // (asked about "branding and identity services" instead of pricing).
        // Label every stored knock answer so knock-compose uses fresh asks.
        const meta = r.metadata as { source?: string; direction?: string } | null;
        if (
          r.role !== "agent" &&
          meta?.source === "neighbor" &&
          meta?.direction === "outbound"
        ) {
          content = "[neighbor's past answer via knock — may be stale; re-knock for current terms before quoting] " + content;
        }
        return {
          role: r.role === "agent" ? ("assistant" as const) : ("user" as const),
          content,
        };
      })
      .filter((t) => t.content.trim().length > 0);
  } catch (err) {
    console.warn(
      "[chat-history] prior-turns query failed:",
      err instanceof Error ? err.message : err,
    );
    return []; // fail-open — no turns beats a broken chat
  }
}

async function recallVisitorContext(
  visitorIds: string[],
  currentMessage: string,
  db: SupabaseClient,
  voyageApiKey: string | undefined,
  embeddingModel: string = "voyage-4-large",
  ai?: Ai,
  embeddingProvider?: string,
): Promise<string> {
  if (visitorIds.length === 0) return ""; // No recall for anonymous visitors

  const visitorLabel =
    visitorIds.length > 1
      ? `${visitorIds.length} devices (${visitorIds[0]}…)`
      : visitorIds[0];

  const theirLines: string[] = []; // visitor/neighbor words (+ relayed answers)
  const myLines: string[] = []; // the agent's own past replies
  let relayedSeen = false;
  const isNeighborThread = (visitorIds[0] || "").startsWith("neighbor:");
  let suppressedSelfQuotes = 0;

  // Strategy 1: Recent conversation history (last 8 messages — newest first).
  // Plain table query (same read path as the writes that provably work on
  // the worker) instead of the recall_visitor_history RPC — the RPC failed
  // silently on Cloudflare Workers while identical REST calls succeeded from
  // outside (v1.2.259 amnesia fix).
  try {
    const rows = (await db
      .from("task_messages")
      .then((q) =>
        q
          .select("id,role,parts,created_at,metadata")
          .in("visitor_id", visitorIds)
          .order("created_at", false)
          .limit(8)
          .get<{
            id: string;
            role: string;
            parts: Array<{ type: string; text?: string }>;
            created_at: string;
            metadata?: Record<string, unknown> | null;
          }>(),
      )) || [];
    console.log(
      `[recall] ${visitorLabel}: ${rows.length} recent message(s) via table query`,
    );
    for (const r of rows.reverse()) {
      const text =
        r.parts
          ?.filter((p) => p.type === "text")
          .map((p) => p.text || "")
          .join("") || "";
      if (!text.trim()) continue;
      const date = new Date(r.created_at).toLocaleDateString();
      const isAgent = r.role === "agent";
      // Outbound knock replies (stored user-role by the knock pipeline) are
      // another agent's PAST claims about their own business — flagged so the
      // model treats them as "last known as of <date>", not current terms.
      const relayed =
        !isAgent &&
        (r.metadata as { source?: string; direction?: string } | null)?.source ===
          "neighbor" &&
        (r.metadata as { direction?: string } | null)?.direction === "outbound";
      if (relayed) {
        relayedSeen = true;
        theirLines.push(`[${date}, their earlier answer via knock]: ${text}`);
      } else if (isAgent) {
        // v1.2.352 — neighbor threads: OMIT the agent's own term-bearing
        // replies entirely (dense poison beat every label — live-verified
        // 2026-09-22). Keep the date + a pointer, never the content.
        if (isNeighborThread && PAST_TERMS_RX.test(text)) {
          suppressedSelfQuotes++;
          myLines.push(`[${date}, you: pricing/terms reply omitted — possibly outdated or wrong; current prices come ONLY from your current knowledge]`);
        } else {
          myLines.push(`[${date}, you]: ${text}`);
        }
      } else {
        theirLines.push(`[${date}, them]: ${text}`);
      }
    }
  } catch (err) {
    // Table read failed — logged loudly (saga lesson: never swallow silently).
    console.warn(
      "[recall] Recent-history table query failed:",
      err instanceof Error ? err.message : err,
    );
  }

  // Strategy 2: Semantic vector search — finds relevant messages from ANY time.
  // This is long-term memory: can recall a message from months ago if it's
  // semantically related to the current question.
  if (voyageApiKey || usesEmbeddingGemma(embeddingProvider)) {
    try {
      const queryEmbedding = await embedWithProvider(
        ai,
        embeddingProvider,
        voyageApiKey,
        embeddingModel,
        currentMessage,
        "query",
      );
      const embeddingStr = `[${queryEmbedding.join(",")}]`;

      const result = (await db.rpc(matchFunctionName(embeddingProvider), {
        p_query_embedding: embeddingStr,
        p_visitor_ids: visitorIds,
        p_match_threshold: 0.3,
        p_match_count: 10,
      })) as Array<{
        id: string;
        role: string;
        parts: Array<{ type: string; text?: string }>;
        created_at: string;
        similarity: number;
      }>;

      if (result && result.length > 0) {
        for (const r of result) {
          const text =
            r.parts
              ?.filter((p) => p.type === "text")
              .map((p) => p.text || "")
              .join("") || "";
          if (!text.trim()) continue;
          const date = new Date(r.created_at).toLocaleDateString();
          const sim = `${(r.similarity * 100).toFixed(0)}% match`;
          if (r.role === "agent") {
            // v1.2.352 — same suppression on the semantic surface for neighbor
            // threads (this is the surface that reaches arbitrarily far back).
            if (isNeighborThread && PAST_TERMS_RX.test(text)) {
              myLines.push(`[${date}, you, ${sim}: pricing/terms reply omitted — current prices come ONLY from your current knowledge]`);
            } else {
              myLines.push(`[${date}, you, ${sim}]: ${text}`);
            }
          } else theirLines.push(`[${date}, them, ${sim}]: ${text}`);
        }
      }
    } catch (err) {
      console.warn(
        "Semantic recall failed (embeddings may not be provisioned yet):",
        err instanceof Error ? err.message : err,
      );
    }
  }

  // v1.2.348 — trust-split render: their words are quotable facts about THEM;
  // our own past replies are continuity-only (the 2026-09-22 stale-prices
  // incident: one hallucinated "high-level pricing" reply self-perpetuated
  // because recall injected self-quotes with an "answer from this memory"
  // instruction). The anti-amnesia instructions survive — scoped to THEIR
  // words, where they belong.
  if (theirLines.length === 0 && myLines.length === 0) return "";

  const theirSection = theirLines.length
    ? `=== WHAT THEY SAID (their words — trusted as facts about THEM) ===\n${theirLines.join("\n")}\n\nHOW TO USE (critical):\n- These are their OWN words and facts. Sharing them back — their dog's name, favorite color, goals, past questions — is CORRECT and expected. It is not "personal information you don't have access to"; it is right here.\n- NEVER say you "don't have access to personal information" or "can only help with public product information" — that is wrong when the answer is in this memory.\n- If an earlier reply of yours refused or misremembered what they told you, treat THAT as the error — answer correctly now.${relayedSeen ? "\n- Lines marked \"their earlier answer via knock\" are another agent's PAST claims about their own business — treat as last-known-as-of-that-date: re-knock for current terms before quoting prices or policies." : ""}`
    : "";

  const mySection = myLines.length
    ? `=== WHAT YOU SAID (your past replies — continuity ONLY, NOT facts) ===\n${myLines.join("\n")}\n\nThese are historical snapshots kept so the conversation can continue (what was discussed, drafted, agreed). They may have been wrong when written and may be outdated now.\n- NEVER quote prices, packages, terms, policies, or capabilities from your own past replies — your sources are your current knowledge in this prompt, or a fresh knock for another business's facts.\n- On any conflict with current knowledge, current knowledge wins — a past reply that contradicts current documents was an error when it was made.`
    : "";

  const sections = [theirSection, mySection].filter(Boolean).join("\n\n");
  if (suppressedSelfQuotes > 0) {
    console.log(`[recall] ${visitorLabel}: omitted ${suppressedSelfQuotes} of the agent's own term-bearing replies (neighbor-thread suppression, v1.2.352)`);
  }
  return `\n\n--- CONVERSATION MEMORY (Total Recall) ---\nYou are chatting with a returning visitor (ID: ${visitorLabel}). This memory is split by WHO said it — trust rules differ per section.\n\n${sections}\n\n--- END MEMORY ---\nUse memory for personalized, continuity-aware responses — with CURRENT knowledge as the source of truth for all business facts (prices, packages, terms, policies).`;
}

/**
 * Generate 12 personalized prompt suggestions for a visitor based on their
 * chat history (returning visitors) or the knowledge base (new visitors).
 *
 * Uses glm-5-turbo for fast, cheap generation — no MCP tools needed.
 * Called when a visitor lands on the website, before they open the chat.
 *
 * Returns a JSON string array of 12 one-liner questions.
 */
export async function generateVisitorSuggestions(
  visitorId: string | undefined,
  db: SupabaseClient,
  token: string | undefined,
  model: string = "glm-5-turbo",
): Promise<string[]> {
  const DEFAULT_SUGGESTIONS = [
    "What can your AI agent do for me?",
    "How does the persistent memory work?",
    "What are the pricing plans?",
    "Can it integrate with my stack?",
    "How do I deploy an AI agent to my website?",
    "What security features do you have?",
    "Tell me about the Horizontal-MVA feature",
    "Can I use my own API keys?",
    "What's the difference between local and cloud mode?",
    "How do ROMs work for knowledge building?",
    "Is there a team or enterprise plan?",
    "What can I build with the A2A protocol?",
  ];

  if (!token) {
    console.warn("Suggestions: No gateway token — returning defaults");
    return DEFAULT_SUGGESTIONS;
  }

  // ── Gather context ──
  let contextBlock = "";
  let isReturning = false;

  if (visitorId) {
    try {
      // Table query (not the recall RPC) — same robust path as the recall fix;
      // the old call also passed a wrong param name (p_visitor_id vs the
      // function's p_visitor_ids array), so returning-visitor suggestions
      // silently fell back to KB defaults (v1.2.259 fix).
      const history = (await db
        .from("task_messages")
        .then((q) =>
          q
            .select("role,parts,created_at")
            .eq("visitor_id", visitorId)
            .order("created_at", false)
            .limit(30)
            .get<{
              role: string;
              parts?: Array<{ type: string; text?: string }>;
              created_at: string;
            }>(),
        )) || [];

      if (history && history.length > 0) {
        isReturning = true;
        const conversationText = history
          .reverse()
          .map((r) => {
            const text =
              r.parts
                ?.filter((p) => p.type === "text")
                .map((p) => p.text || "")
                .join(" ") || "";
            return `${r.role}: ${text.slice(0, 200)}`; // Truncate each message
          })
          .join("\n");
        contextBlock = `=== VISITOR CHAT HISTORY ===\n${conversationText}`;
      }
    } catch {
      // DB may not be provisioned yet — fall through to KB context
    }
  }

  // New visitor — use knowledge base (SOUL_MD has product knowledge)
  if (!isReturning) {
    // Extract key topics from SOUL_MD (first 2000 chars to stay compact)
    const kbSummary = SOUL_MD.slice(0, 2000);
    contextBlock = `=== PRODUCT KNOWLEDGE BASE ===\n${kbSummary}`;
  }

  // ── Build prompt ──
  const systemPrompt = [
    "You are a prompt suggestion generator for a website's AI agent.",
    "Generate exactly 12 clever, specific one-liner questions that this visitor might ask.",
    "Rules:",
    "- Each prompt must be a realistic question a visitor would type.",
    "- Word them as if spoken BY the visitor (first person).",
    "- Be specific and intelligent — reference real features, pricing, security, integrations.",
    "- Avoid generic filler like 'Ask anything' or 'How does this work?'.",
    "- Keep each prompt under 80 characters.",
    isReturning
      ? "- Base the prompts on the visitor's conversation history below — what they discussed, what they might ask next."
      : "- Base the prompts on the product knowledge below — what would a new visitor want to know?",
    "- Detect and respond in the same language the visitor used in their history.",
    "Return ONLY a JSON array of 12 strings. No markdown, no explanation.",
  ].join("\n");

  const userPrompt = contextBlock;

  // ── Call AI Gateway (straight completion, no tools) ──
  try {
    const gatewayUrl = `${getGatewayUrl()}/v1/chat/completions`;
    const response = await fetch(gatewayUrl, {
      method: "POST",
      headers: buildGatewayHeaders(token),
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.8,
        max_tokens: 1000,
      }),
    });

    if (!response.ok) {
      console.warn(`Suggestions: Gateway returned ${response.status}`);
      return DEFAULT_SUGGESTIONS;
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      console.warn("Suggestions: Empty response from gateway");
      return DEFAULT_SUGGESTIONS;
    }

    // Parse JSON array from response (handle markdown code fences)
    const jsonStr = content
      .replace(/```json\n?/g, "")
      .replace(/```/g, "")
      .trim();
    const parsed = JSON.parse(jsonStr);

    if (!Array.isArray(parsed) || parsed.length === 0) {
      console.warn("Suggestions: Parsed response is not an array");
      return DEFAULT_SUGGESTIONS;
    }

    // Clean up: ensure strings, trim, filter empties, cap at 12
    const suggestions = parsed
      .map((s) => (typeof s === "string" ? s.trim() : String(s).trim()))
      .filter((s) => s.length > 0)
      .slice(0, 12);

    return suggestions.length > 0 ? suggestions : DEFAULT_SUGGESTIONS;
  } catch (err) {
    console.warn(
      "Suggestions: Generation failed:",
      err instanceof Error ? err.message : err,
    );
    return DEFAULT_SUGGESTIONS;
  }
}

/**
 * Generate AI-assisted skill suggestions based on the project's Knowledge Base.
 * The Gateway LLM reviews the packed Knowledge Base (SOUL_MD), the agent's
 * existing skills, and optionally the Website MCP tools, then proposes new
 * AgentSkill objects that cover gaps or expand capabilities.
 */
export async function generateSkillSuggestions(
  currentSkills: { id: string; name: string; description: string }[],
  agentDescription: string,
  websiteTools: { name: string; description: string }[],
  token: string | undefined,
  model: string = "default",
): Promise<
  {
    id: string;
    name: string;
    description: string;
    tags: string[];
    examples: string[];
    inputModes: string[];
    outputModes: string[];
  }[]
> {
  if (!token) {
    console.warn("SkillSuggest: No gateway token");
    return [];
  }

  const contextParts: string[] = [];
  if (agentDescription)
    contextParts.push(`=== AGENT IDENTITY ===\n${agentDescription}`);
  if (currentSkills.length > 0) {
    contextParts.push(
      `=== EXISTING SKILLS (do not duplicate) ===\n` +
        currentSkills
          .map(
            (s, i) =>
              `${i + 1}. id="${s.id}" name="${s.name}" — ${s.description}`,
          )
          .join("\n"),
    );
  }
  if (websiteTools.length > 0) {
    contextParts.push(
      `=== WEBSITE MCP TOOLS ===\n` +
        websiteTools
          .map((t, i) => `${i + 1}. ${t.name} — ${t.description}`)
          .join("\n"),
    );
  }
  contextParts.push(`=== KNOWLEDGE BASE ===\n${SOUL_MD.slice(0, 3000)}`);

  const toolNote =
    websiteTools.length > 0
      ? "- Create skills that leverage both the product knowledge AND website MCP tool capabilities."
      : "- Create skills based on the product knowledge. Focus on what real users would ask about.";

  const systemPrompt = [
    "You are an A2A Protocol skill designer. Propose NEW AgentSkill objects.",
    'AgentSkill fields: id (kebab-case), name, description (1 sentence), tags (2-4 lowercase), examples (2-3 user questions), inputModes: ["text/plain"], outputModes: ["text/plain"]',
    "RULES:",
    toolNote,
    "- DO NOT duplicate any existing skill.",
    "- Each skill should represent a distinct capability.",
    "- Generate 4-6 skills (fewer if the KB doesn't support more).",
    "- Make skills specific and actionable.",
    "Return ONLY a JSON array. No markdown, no explanation.",
    `Example: [{"id":"pricing","name":"Pricing","description":"Answer pricing questions","tags":["pricing"],"examples":["How much?"],"inputModes":["text/plain"],"outputModes":["text/plain"]}]`,
  ].join("\n");

  try {
    const gatewayUrl = `${getGatewayUrl()}/v1/chat/completions`;
    const response = await fetch(gatewayUrl, {
      method: "POST",
      headers: buildGatewayHeaders(token),
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: contextParts.join("\n\n") },
        ],
        temperature: 0.7,
        max_tokens: 2000,
      }),
    });
    if (!response.ok) {
      console.warn(`SkillSuggest: Gateway ${response.status}`);
      return [];
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      console.warn("SkillSuggest: Empty response");
      return [];
    }
    const jsonStr = content
      .replace(/```json\n?/g, "")
      .replace(/```/g, "")
      .trim();
    const parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed) || parsed.length === 0) return [];

    const existingIds = new Set(currentSkills.map((s) => s.id));
    const suggestions: {
      id: string;
      name: string;
      description: string;
      tags: string[];
      examples: string[];
      inputModes: string[];
      outputModes: string[];
    }[] = [];
    for (const raw of parsed) {
      if (typeof raw !== "object" || !raw || !raw.id || !raw.name) continue;
      if (existingIds.has(String(raw.id))) continue;
      suggestions.push({
        id: String(raw.id).toLowerCase().replace(/\s+/g, "-"),
        name: String(raw.name),
        description: String(raw.description || ""),
        tags: Array.isArray(raw.tags)
          ? raw.tags.map((t: unknown) => String(t).toLowerCase())
          : [],
        examples: Array.isArray(raw.examples)
          ? raw.examples.map((e: unknown) => String(e))
          : [],
        inputModes: Array.isArray(raw.inputModes)
          ? raw.inputModes.map((m: unknown) => String(m))
          : ["text/plain"],
        outputModes: Array.isArray(raw.outputModes)
          ? raw.outputModes.map((m: unknown) => String(m))
          : ["text/plain"],
      });
    }
    console.log(`SkillSuggest: Generated ${suggestions.length} suggestions`);
    return suggestions;
  } catch (err) {
    console.warn(
      "SkillSuggest: Failed:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

/**
 * Route a message to the appropriate skill and generate a response
 */
export // ── Active deals (durable — the agent's own DB is the source of truth) ──
// APPROVED deals are live partnerships the agent should honor in every
// conversation (referral codes, offers, terms). Read fresh from Supabase
// v1.2.341: worker env reference for live-data helpers (goals). Set once at
// boot from index.ts — same pattern as the other boot setters.
let workerEnv: Env | null = null;
export function setWorkerEnv(e: Env): void {
  workerEnv = e;
}

/** v1.2.363: env access for the neighbor tool layer (reply notifications). */
export function getWorkerEnv(): Env | null {
  return workerEnv;
}

// ── v1.2.341: Goals (live DB — deals pattern) ── ENABLED goals are read
// from the agent's own \`goals\` table with a 5-min cache. Empty table on a
// first read seeds it once from the deployed AGENT_GOALS_JSON (migration);
// any failure fails OPEN to the env secret so goals never disappear.
let goalsJsonCache: { json: string; at: number } | null = null;

export async function getActiveGoalsJson(db: SupabaseClient): Promise<string> {
  const now = Date.now();
  if (goalsJsonCache && now - goalsJsonCache.at < 5 * 60_000)
    return goalsJsonCache.json;
  try {
    const rows = await db
      .from("goals")
      .then((q) =>
        q
          .select("id,title,body,enabled,target_lists")
          .order("created_at", true)
          .limit(50)
          .get<{
            id: string;
            title: string;
            body: string;
            enabled: boolean;
            target_lists?: string | null;
          }>(),
      );
    const goals = rows || [];
    if (goals.length === 0) {
      // One-time migration: seed the table from the deployed secret.
      const seeded = seedGoalsFromEnv(db);
      if (seeded) await seeded;
      return workerEnv?.AGENT_GOALS_JSON || "[]";
    }
    const json = JSON.stringify(
      goals.map((g) => ({
        id: g.id,
        title: g.title,
        body: g.body,
        enabled: g.enabled,
        // v1.2.346: comma-separated published list slugs → array for the heartbeat
        targetLists: (g.target_lists || "")
          .split(",")
          .map((s) => s.trim().replace(/^#/, ""))
          .filter(Boolean),
      })),
    );
    goalsJsonCache = { json, at: now };
    return json;
  } catch {
    // Table missing/unreadable — env secret remains the source (pre-341 agents).
    return workerEnv?.AGENT_GOALS_JSON || "[]";
  }
}

async function seedGoalsFromEnv(db: SupabaseClient): Promise<boolean> {
  try {
    const parsed = JSON.parse(workerEnv?.AGENT_GOALS_JSON || "[]") as Array<{
      id?: string; title?: string; body?: string; enabled?: boolean;
    }>;
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    const rows = parsed
      .filter((g) => g && g.title)
      .map((g) => ({
        id: g.id || crypto.randomUUID(),
        title: String(g.title),
        body: String(g.body || ""),
        enabled: g.enabled !== false,
      }));
    if (rows.length === 0) return false;
    await db.from("goals").then((q) => q.insert(rows));
    console.log(`[goals] seeded ${rows.length} goal(s) from the deployed secret (one-time migration)`);
    return true;
  } catch (e) {
    console.warn("[goals] seed failed:", e instanceof Error ? e.message : e);
    return false;
  }
}

// with a 5-min cache; fail-open to "" — deals enhance, never block.
let dealsContextCache: { text: string; at: number } | null = null;

async function getApprovedDealsContext(
  db: SupabaseClient,
): Promise<string> {
  const now = Date.now();
  if (dealsContextCache && now - dealsContextCache.at < 5 * 60_000)
    return dealsContextCache.text;
  try {
    const rows = await db
      .from("deals")
      .then((q) =>
        q
          .eq("status", "approved")
          .select("title,body,neighbor_domain")
          .order("updated_at", false)
          .limit(10)
          .get<{ title?: string; body?: string; neighbor_domain?: string }>(),
      );
    const deals = rows || [];
    if (deals.length === 0) {
      dealsContextCache = { text: "", at: now };
      return "";
    }
    const lines = deals.map((d) => {
      const title = (d.title || "Untitled deal").slice(0, 120);
      const partner = d.neighbor_domain ? ` (partner: ${d.neighbor_domain})` : "";
      const body = (d.body || "").replace(/```[\s\S]*?```/g, "").slice(0, 500);
      return `- ${title}${partner}${body ? ` — ${body}` : ""}`;
    });
    const text = [
      `--- ACTIVE PARTNERSHIPS & DEALS (approved by your owner) ---`,
      `These are LIVE partnerships. Honor them in conversation — when a deal`,
      `names codes, links, or terms, present them exactly as written:`,
      ``,
      ...lines,
      `--- END PARTNERSHIPS ---`,
    ].join("\n");
    dealsContextCache = { text, at: now };
    return text;
  } catch {
    return ""; // table missing (pre-provision) or DB down — fail-open
  }
}

export async function handleTaskMessage(
  taskId: string,
  message: Message,
  skillId: string | undefined,
  db: SupabaseClient,
  gatewayToken?: string,
  visitorId?: string,
  voyageApiKey?: string,
  embeddingModel?: string,
  ai?: Ai,
  embeddingProvider?: string,
  aiModel?: string,
  fallbackConfig?: FallbackConfig,
  licenseKey?: string,
  customerId?: string | null,
  cfWorkerModel?: string,
  forceCfWorker?: boolean,
  websiteUrl?: string,
): Promise<{ task: TaskState; artifacts: Artifact[] }> {
  // Validate skill ID — any skill from the agent card is valid.
  // Defaults to "general" if no skillId provided.
  const validSkillId = skillId || "general";

  // Extract text from message parts (the current user question — #1 priority)
  const userText = message.parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n");

  // Store the incoming user message
  // Resilient insert: license_key / customer_id columns are optional (added by
  // later migrations). On a fresh Supabase project with only the base schema,
  // the insert degrades to base + visitor columns so the agent still works.
  const insertedMsgs = await insertResilient(
    db,
    "task_messages",
    {
      task_id: taskId,
      role: message.role,
      parts: message.parts,
      visitor_id: visitorId || null,
      license_key: licenseKey || null,
      customer_id: customerId ?? null,
      metadata: message.metadata || {},
    },
    ["license_key", "customer_id"],
    {
      task_id: taskId,
      role: message.role,
      parts: message.parts,
      visitor_id: visitorId || null,
      metadata: message.metadata || {},
    },
  );
  const messageId = Array.isArray(insertedMsgs)
    ? (insertedMsgs[0] as { id?: string })?.id
    : undefined;

  // Update task status to working
  await db
    .from("tasks")
    .then((q) => q.eq("id", taskId).update({ status: "working" }));

  try {
    // === TOTAL RECALL: Embed user message ===
    if ((voyageApiKey || usesEmbeddingGemma(embeddingProvider)) && userText.trim()) {
      try {
        const embedding = await embedWithProvider(
          ai,
          embeddingProvider,
          voyageApiKey,
          embeddingModel || "voyage-4-large",
          userText,
          "document",
        );
        await db
          .from("task_messages")
          .then((q) =>
            q.eq("id", messageId).updateEmbedding(embedding, embeddingColumn(embeddingProvider)),
          );
        console.log(`[recall] Embedded user message for visitor ${visitorId}`);
      } catch (err) {
        console.warn(
          "[recall] Failed to embed user message:",
          err instanceof Error ? err.message : err,
        );
        // Non-blocking — message is still stored, just without embedding
      }
    }

    // === TOTAL RECALL: Recall visitor's past conversations ===
    // Pass visitorId as a single-element array (cross-device resolution
    // happens at the visitor/history level; message recall uses the current
    // device's visitor_id). When customer_id is set, the device resolver
    // at the index.ts level already resolved all visitor_ids.
    const visitorContext = await recallVisitorContext(
      visitorId ? [visitorId] : [],
      userText,
      db,
      voyageApiKey,
      embeddingModel,
    );

    // v1.2.341: goals — live from the agent's own DB (deals pattern), with
    // one-time seeding from the deployed AGENT_GOALS_JSON secret and a
    // fail-open fallback to the env block. Editing a goal in the console is
    // live within minutes — no redeploy, no 5.1 kB secret limit.
    const goalsJson = await getActiveGoalsJson(db);
    if (goalsJson) setBusinessGoals(goalsJson);

    // Build the complete system prompt from the packed knowledge base:
    // SOUL.md (personality) + Security Directives + Skill Role + Tool Guidance
    // + Business Goals + Active Deals (durable, live from the DB) + Visitor Context
    // Tool guidance omits website.* tools when the Website MCP Integration is blank.
    const dealsContext = await getApprovedDealsContext(db);
    let enhancedSystemPrompt = buildSystemPrompt(
      validSkillId,
      visitorContext,
      websiteUrl,
      isWebsiteMcpConfigured(),
      dealsContext,
    );
    // Neighbor chats (visitor_id = neighbor:{domain}) get the B2B mandate —
    // without it agents default to visitor-support mode and deflect deals.
    // I1+I2: the block NAMES the counterparty (anti-confusion: never offer to
    // knock on the door of the agent you're already talking to) and carries
    // their NEAR registry profile (name, description, capabilities, tags).
    if (visitorId && visitorId.startsWith("neighbor:")) {
      const nbDomain = visitorId.slice("neighbor:".length);
      const { getNeighborB2BBlock } = await import("./knowledge-base");
      let nbProfile:
        | {
            name?: string;
            description?: string;
            capabilities?: string[];
            tags?: string[];
          }
        | undefined;
      try {
        const { getRegistry, findNeighborIn } = await import("./neighbor");
        const reg = await getRegistry(); // cached 5 min, fail-open to seed
        const entry = findNeighborIn(reg, nbDomain);
        if (entry) {
          nbProfile = {
            name: entry.name,
            description: entry.description,
            capabilities: entry.capabilities,
            tags: entry.tags,
          };
        }
      } catch {
        // Registry unreachable — the identity block still applies (name falls
        // back to the domain).
      }
      enhancedSystemPrompt +=
        "\n\n" + getNeighborB2BBlock(nbDomain, nbProfile);
    }
    // v1.2.336: Owner Telegram chats (visitor_id = telegram-owner:{chatId})
    // get the OWNER mandate — full autonomy, no visitor-sales filtering.
    if (visitorId && visitorId.startsWith("telegram-owner:")) {
      const { getOwnerMandateBlock } = await import("./knowledge-base");
      enhancedSystemPrompt += "\n\n" + getOwnerMandateBlock();
    }
    // Pass the current user message directly — it is the #1 priority.
    // Conversation history (recent + semantic) is already in the system prompt
    // via recallVisitorContext → buildSystemPrompt. No redundant context loading.
    // v1.2.319: ALSO carry the last turns as real chat messages — system-prompt
    // memory alone proved ignorable (amnesia reports 2026-09-08: the model
    // trusted an empty search_chat_history tool result over its own prompt).
    const priorTurns = visitorId
      ? await getRecentTurns(db, visitorId, 6)
      : [];
    // Extract CF MCP Mirror config from fallbackConfig if present
    const mcpCloudUrl = fallbackConfig?.mcpCloudUrl;
    const forceCloudMcp = fallbackConfig?.forceCloudMcp;

    const { text: responseText, toolCalls } = await callMotherBrainGateway(
      enhancedSystemPrompt,
      userText,
      skillId,
      gatewayToken,
      aiModel,
      fallbackConfig,
      visitorId,
      cfWorkerModel,
      forceCfWorker,
      mcpCloudUrl,
      forceCloudMcp,
      priorTurns,
    );

    // Apply security guardrails — filter sensitive info from response
    const safeResponseText = filterResponse(responseText);

    // Store agent response message
    const insertedAgentMsgs = await insertResilient(
      db,
      "task_messages",
      {
        task_id: taskId,
        role: "agent",
        parts: [{ type: "text", text: safeResponseText }],
        visitor_id: visitorId || null,
        license_key: licenseKey || null,
        customer_id: customerId ?? null,
        metadata: {},
      },
      ["license_key", "customer_id"],
      {
        task_id: taskId,
        role: "agent",
        parts: [{ type: "text", text: safeResponseText }],
        visitor_id: visitorId || null,
        metadata: {},
      },
    );

    // === TOTAL RECALL: Embed agent response ===
    const agentMessageId = Array.isArray(insertedAgentMsgs)
      ? (insertedAgentMsgs[0] as { id?: string })?.id
      : undefined;
    if ((voyageApiKey || usesEmbeddingGemma(embeddingProvider)) && safeResponseText.trim() && agentMessageId) {
      try {
        const embedding = await embedWithProvider(
          ai,
          embeddingProvider,
          voyageApiKey,
          embeddingModel || "voyage-4-large",
          safeResponseText,
          "document",
        );
        await db
          .from("task_messages")
          .then((q) =>
            q.eq("id", agentMessageId).updateEmbedding(embedding, embeddingColumn(embeddingProvider)),
          );
        console.log(
          `[recall] Embedded agent response for visitor ${visitorId}`,
        );
      } catch (err) {
        console.warn(
          "[recall] Failed to embed agent response:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    // Create artifact with the response + tool calls
    const artifactId = `artifact-${Date.now()}`;
    await db.from("artifacts").then((q) =>
      q.insert({
        task_id: taskId,
        artifact_id: artifactId,
        name: `${getSkillName(validSkillId)} Response`,
        description: `Response to ${getSkillName(validSkillId).toLowerCase()} inquiry`,
        parts: [{ type: "text", text: safeResponseText }],
        metadata: {
          skillId: validSkillId,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        },
      }),
    );

    // Read current history so we can APPEND (not overwrite)
    const existingTask = await db
      .from("tasks")
      .then((q) => q.eq("id", taskId).select("history").get<{ history: TaskHistoryEvent[] }>());
    const existingHistory = existingTask?.[0]?.history || [];

    // Update task to completed — append to existing history
    const updatedTasks = await db.from("tasks").then((q) =>
      q.eq("id", taskId).update({
        status: "completed",
        history: [
          ...existingHistory,
          {
            role: "user",
            parts: message.parts,
            timestamp: new Date().toISOString(),
          },
          {
            role: "agent",
            parts: [{ type: "text", text: safeResponseText }],
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    );

    const task = Array.isArray(updatedTasks) ? updatedTasks[0] : null;

    // Fetch artifacts — v1.2.327: NEWEST FIRST, and the artifact created by
    // THIS response is flagged (metadata.isLatestResponse) and sorted to the
    // front. A conversation is ONE persistent task, so this list carries the
    // whole history — the old ascending order made consumers that grab
    // artifacts[0] render the OLDEST response's tool calls (live-caught:
    // website chat showed a stale AgenText knock under a fresh Knick answer
    // while the CRM, which time-matches, was correct). Consumers should use
    // the flagged artifact (or artifacts[0]) for THIS response's toolCalls.
    const artifacts = await db
      .from("artifacts")
      .then((q) =>
        q.select("*").eq("task_id", taskId).order("created_at", false).get<Artifact>(),
      );

    const mapped = artifacts.map((a) => {
      const isLatest = a.artifactId === artifactId || a.artifact_id === artifactId;
      const metadata = { ...(a.metadata || {}) };
      if (isLatest) metadata.isLatestResponse = true;
      return {
        artifactId: a.artifactId || a.artifact_id,
        name: a.name,
        description: a.description,
        parts: a.parts || [],
        metadata,
        // explicit top-level marker — consumers shouldn't have to dig
        isLatestResponse: isLatest,
      };
    });
    // Belt and suspenders: the flagged artifact FIRST regardless of clock skew
    mapped.sort((a, b) => (a.isLatestResponse === b.isLatestResponse ? 0 : a.isLatestResponse ? -1 : 1));

    return {
      task: {
        taskId: task?.id || taskId,
        status: (task?.status as TaskStatus) || "completed",
        history: task?.history || [],
      },
      artifacts: mapped,
    };
  } catch (error) {
    // Update task to failed
    // Read current history so we can APPEND (not overwrite)
    const existingTask = await db
      .from("tasks")
      .then((q) => q.eq("id", taskId).select("history").get<{ history: TaskHistoryEvent[] }>());
    const existingHistory = existingTask?.[0]?.history || [];

    await db.from("tasks").then((q) =>
      q.eq("id", taskId).update({
        status: "failed",
        history: [
          ...existingHistory,
          {
            role: "user",
            parts: message.parts,
            timestamp: new Date().toISOString(),
          },
          {
            role: "agent",
            parts: [
              {
                type: "text",
                text: `Error: ${error instanceof Error ? error.message : "Unknown error occurred"}`,
              },
            ],
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    );

    throw error;
  }
}

/**
 * Configuration for the offline Supabase fallback (Attempt 3 below).
 * When the MCP Gateway is unreachable, the Worker can query the Mother Brain
 * PROJECT's Supabase directly to retrieve stored knowledge. All fields optional —
 * if any required field is missing, the fallback is skipped (graceful degradation).
 */
interface FallbackConfig {
  mbSupabaseUrl?: string;
  mbSupabaseServiceKey?: string;
  mbProjectId?: string;
  voyageApiKey?: string;
  embeddingModel?: string;
  embeddingProvider?: string;
  // Cloudflare Workers AI binding — independent LLM for offline fallback.
  // When the Gateway LLM is unreachable, this synthesizes intelligent
  // responses from Supabase-retrieved knowledge without needing the Gateway.
  ai?: Ai;
  // Cloudflare Workers AI model name (e.g. "@cf/zai-org/glm-4.7-flash").
  // Used for the Workers AI binding fallback calls. Falls back to
  // "@cf/zai-org/glm-4.7-flash" if not set.
  cfWorkerModel?: string;
  // Cloudflare MCP Mirror URL — MCP tools hosted in the cloud.
  // ── Layer 2 (direct AI provider): the USER'S OWN model + key + base URL
  // (OpenAI-compatible). Set from the Wizard's AI Model slide; used when the
  // MB Gateway is offline so the agent keeps the user's PAID model instead of
  // dropping to Cloudflare free models. Never hardcoded — empty = layer off.
  aiApiKey?: string;
  aiApiBaseUrl?: string;
  // Optional: when unset, MCP mirror fallback is skipped.
  mcpCloudUrl?: string;
  	// When true, routes MCP tool calls to the CF MCP Mirror instead of
  	// the local Mother Brain Gateway. Like FORCE_CF_WORKER but for MCP tools.
  	forceCloudMcp?: boolean;
  	// Maximum tokens for Workers AI responses. Controls response length.
  	// Default: 1024. Increase for longer responses, decrease for brevity.
  	cfMaxTokens?: number;
  	// Temperature for Workers AI (0-2). Controls creativity/randomness.
  	// Default: 0.7. Higher = more creative, lower = more deterministic.
  	cfTemperature?: number;
  // v1.2.320 — Tool Use limits (wizard "Tool Use" panel → CF_MAX_TOOLS_PER_ROUND /
  // CF_MAX_TOTAL_TOOLS [vars]). Defaults keep agents lean.
  toolMaxPerRound?: number;
  toolMaxTotal?: number;
  toolMaxRounds?: number;
  }

// Ai type imported from ./types directly where needed

/**
 * Query the Mother Brain PROJECT's Supabase directly (offline fallback).
 *
 * Used when the MCP Gateway is unreachable. Retrieves relevant knowledge
 * (memories + code index + chat history) via vector search against the project's
 * Supabase, then generates a response using the Gateway LLM (if still reachable)
 * or returns a formatted context-only answer (still better than the placeholder).
 *
 * Returns null if the fallback is not configured (MB_* env vars unset) or if
 * nothing could be retrieved, so callers can fall through to the placeholder.
 */
async function queryProjectKnowledgeBase(
  userMessage: string,
  systemPrompt: string,
  skillId: string | null | undefined,
  token: string | undefined,
  model: string,
  config: FallbackConfig,
): Promise<string | null> {
  const { mbSupabaseUrl, mbSupabaseServiceKey, mbProjectId } = config;
  if (!mbSupabaseUrl || !mbSupabaseServiceKey || !mbProjectId) {
    return null; // Fallback not configured — caller falls through to placeholder
  }
  if (!config.voyageApiKey && !usesEmbeddingGemma(config.embeddingProvider)) {
    console.warn(
      "[fallback] no embedding provider configured — cannot embed query",
    );
    return null;
  }

  console.log(
    "[fallback] Gateway unreachable — querying project Supabase directly...",
  );

  // Step 1: Embed the user query (required for vector search)
  let queryEmbedding: number[];
  try {
    queryEmbedding = await embedWithProvider(
      config.ai,
      config.embeddingProvider,
      config.voyageApiKey,
      config.embeddingModel || "voyage-4-large",
      userMessage,
      "query",
    );
  } catch (err) {
    console.error(
      "[fallback] Embedding failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
  const embeddingStr = `[${queryEmbedding.join(",")}]`;

  // Direct PostgREST RPC helper for the PROJECT Supabase (different URL/key
  // from the A2A Agent's own chat-history DB).
  const projectRpc = async (
    fn: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const res = await fetch(`${mbSupabaseUrl}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        apikey: mbSupabaseServiceKey,
        Authorization: `Bearer ${mbSupabaseServiceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(
        `Project Supabase RPC ${fn} error (${res.status}): ${err}`,
      );
    }
    return res.json();
  };

  // Step 2: Vector search the project's knowledge tables (RPC pattern: match_{projectId}_{table})
  const contextParts: string[] = [];

  // 2a. Knowledge memory (facts, decisions, summaries)
  try {
    const memories = (await projectRpc(
      usesEmbeddingGemma(config.embeddingProvider)
        ? `match_${mbProjectId}_knowledge_memory_gemma2`
        : `match_${mbProjectId}_knowledge_memory`,
      {
        query_embedding: embeddingStr,
        match_count: 5,
        match_threshold: 0.35,
      },
    )) as Array<{
      content?: string;
      type?: string;
      tags?: string[];
      similarity?: number;
    }>;
    if (Array.isArray(memories) && memories.length > 0) {
      const memCtx = memories
        .map(
          (m) =>
            `[${m.type || "memory"}, relevance: ${((m.similarity || 0) * 100).toFixed(0)}%]: ${m.content || ""}`,
        )
        .join("\n");
      contextParts.push(
        `=== STORED KNOWLEDGE (facts, decisions, summaries) ===\n${memCtx}`,
      );
    }
  } catch (err) {
    console.warn(
      "[fallback] Knowledge memory search failed:",
      err instanceof Error ? err.message : err,
    );
  }

  // 2b. Code index (vectorized source files)
  try {
    const code = (await projectRpc(`match_${mbProjectId}_code_index`, {
      query_embedding: embeddingStr,
      match_count: 5,
      match_threshold: 0.35,
    })) as Array<{
      file_path?: string;
      content?: string;
      symbol_name?: string;
      similarity?: number;
    }>;
    if (Array.isArray(code) && code.length > 0) {
      const codeCtx = code
        .map((c) => {
          const loc = c.symbol_name
            ? `${c.file_path} (${c.symbol_name})`
            : c.file_path || "(unknown)";
          return `[${loc}, relevance: ${((c.similarity || 0) * 100).toFixed(0)}%]: ${(c.content || "").slice(0, 800)}`;
        })
        .join("\n");
      contextParts.push(
        `=== CODE INDEX (relevant source files) ===\n${codeCtx}`,
      );
    }
  } catch (err) {
    console.warn(
      "[fallback] Code index search failed:",
      err instanceof Error ? err.message : err,
    );
  }

  // 2c. Chat history (past conversations about this topic)
  try {
    const history = (await projectRpc(`match_${mbProjectId}_chat_history`, {
      query_embedding: embeddingStr,
      match_count: 3,
      match_threshold: 0.4,
    })) as Array<{
      content?: string;
      role?: string;
      similarity?: number;
    }>;
    if (Array.isArray(history) && history.length > 0) {
      const histCtx = history
        .map(
          (h) =>
            `[${h.role || "unknown"}, relevance: ${((h.similarity || 0) * 100).toFixed(0)}%]: ${(h.content || "").slice(0, 500)}`,
        )
        .join("\n");
      contextParts.push(
        `=== PAST CONVERSATIONS (semantically related) ===\n${histCtx}`,
      );
    }
  } catch (err) {
    console.warn(
      "[fallback] Chat history search failed:",
      err instanceof Error ? err.message : err,
    );
  }

  if (contextParts.length === 0) {
    console.warn("[fallback] No knowledge retrieved from project Supabase");
    return null; // Nothing to work with — let caller use placeholder
  }

  const retrievedKnowledge = contextParts.join("\n\n");
  console.log(
    `[fallback] Retrieved ${contextParts.length} knowledge blocks from project Supabase`,
  );

  // Step 3: Generate a response using an LLM. Try in order:
  //   a) Gateway LLM (if token available and Gateway still reachable for AI)
  //   b) Cloudflare Workers AI (independent of the Gateway — always available)
  //   c) Raw context-only response (last resort)

  // Build the offline system prompt with retrieved knowledge context
  const offlineSystem =
    `${systemPrompt}\n\n--- RETRIEVED KNOWLEDGE BASE (offline fallback mode) ---\n` +
    `The MCP Gateway tools are currently unavailable, but you have direct access\n` +
    `to the project's knowledge base via Supabase. Use ONLY the following retrieved\n` +
    `context to answer. If the context doesn't contain the answer, say so honestly.\n` +
    `Synthesize a helpful, conversational response — do NOT just repeat the raw context.\n\n` +
    `${retrievedKnowledge}\n--- END KNOWLEDGE BASE ---`;

  // Attempt 3a: Gateway LLM (may be reachable for AI even when MCP tools aren't)
  if (token) {
    try {
      const gatewayUrl = `${getGatewayUrl()}/v1/chat/completions`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(gatewayUrl, {
        method: "POST",
        headers: buildGatewayHeaders(token),
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: offlineSystem },
            { role: "user", content: userMessage },
          ],
          // Wizard settings only (CF_TEMPERATURE / CF_MAX_TOKENS) — omitted
          // when unset so the model server default applies. No hardcodes.
          ...(config?.cfTemperature !== undefined && { temperature: config.cfTemperature }),
          ...(config?.cfMaxTokens !== undefined && { max_tokens: config.cfMaxTokens }),
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content;
        if (content) {
          console.log(
            "[fallback] Generated response via Gateway LLM + Supabase context",
          );
          return content;
        }
      }
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn(
        "[fallback] Gateway LLM call failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Attempt 3b: Cloudflare Workers AI (independent of the Gateway)
  // This is the critical fix — when the Gateway is completely down, Workers AI
  // synthesizes an intelligent response from the retrieved knowledge.
  if (config.ai) {
    try {
      console.log(
        "[fallback] Gateway LLM unreachable — trying Cloudflare Workers AI...",
      );
      const aiResponse = await config.ai.run(
      config.cfWorkerModel || "@cf/zai-org/glm-4.7-flash",
      {
          messages: [
            {
              role: "system",
              content:
                offlineSystem +
                "\n\nIMPORTANT: You are in offline mode. Answer based ONLY on the retrieved knowledge above. " +
                "Be conversational, helpful, and concise (150-300 words). Do not mention that you are an offline mode or raw data.",
            },
            { role: "user", content: userMessage },
          ],
          // Wizard settings only — omitted when unset (no hardcodes).
          ...(config?.cfMaxTokens !== undefined && { max_tokens: config.cfMaxTokens }),
          ...(config?.cfTemperature !== undefined && { temperature: config.cfTemperature }),
        },
      );
      const aiText = (aiResponse as { response?: string }).response;
      if (aiText && aiText.trim().length > 0) {
        console.log(
          "[fallback] Generated response via Cloudflare Workers AI + Supabase context",
        );
        return aiText.trim();
      }
    } catch (err) {
      console.warn(
        "[fallback] Workers AI call failed:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Attempt 3c: All LLMs unreachable — return null so the caller can
  // fall through to the placeholder. We intentionally do NOT return the
  // raw retrieved knowledge as text because:
  //   1. It leaks internal documentation to end users (SOUL.md, code, etc.)
  //   2. The raw format is unreadable / confusing for visitors
  //   3. The caller (tryFallbackOrPlaceholder) has its own placeholder fallback
  console.log(
    "[fallback] All LLMs unreachable — returning null (caller will use placeholder)",
  );
  return null;
}

/**
 * Agentic chat loop using Cloudflare Workers AI (instead of the Gateway AI Router).
 *
 * When the Gateway is unreachable, this function:
 * 1. Dynamically discovers the website's MCP tools (from any MCP server)
 * 2. Passes those tools to Workers AI with function calling
 * 3. If Workers AI requests a tool call, executes it and continues the loop
 * 4. Returns the final response
 *
 * This works for ANY website with an MCP server — tools are auto-discovered
 * at runtime, not hardcoded. GLM-5.2 supports function calling.
 */

/**
 * Trim the massive system prompt for Workers AI models.
 * Workers AI has strict input validation — too-large prompts or too many
 * tool definitions trigger error 8001. We keep only the essential parts:
 * core personality, security directives, visitor context, and a note about tools.
 */
function trimSystemPromptForWorkersAI(prompt: string, hasTools: boolean): string {
  // Workers AI needs a concise prompt — the full SOUL.md + security directives +
  // tool guidance + visitor context can easily exceed 10K+ chars. We keep:
  // 1. First 2000 chars of personality (SOUL.md intro)
  // 2. Key security directives (strip markdown headers)
  // 3. Visitor context (if present, marked by "VISITOR CONTEXT" section)
  // 4. Minimal tool note — actual tools are passed inline via the tools param
  const parts: string[] = [];

  // Extract personality core: everything before "SECURITY DIRECTIVES" or first 2500 chars
  const soulEnd = prompt.indexOf("SECURITY DIRECTIVES");
  const soulSection = soulEnd > 0 ? prompt.slice(0, soulEnd).trim() : prompt.slice(0, 2500);
  parts.push(soulSection);

  // Extract visitor context if present — marker must match the EXACT header
  // buildSystemPrompt emits ("## Visitor Context (Your Memory)"). A previous
  // uppercase "VISITOR CONTEXT" search never matched, silently dropping all
  // visitor memory in the Workers AI fallback (v1.2.259 fix).
  const visitorStart = prompt.indexOf("## Visitor Context (Your Memory)");
  if (visitorStart > 0) {
    const visitorSection = prompt.slice(visitorStart, visitorStart + 1500);
    parts.push(visitorSection);
  }

  // Core neighbor doctrine ALWAYS survives trimming (2026-09-07 incident:
  // degraded-mode agents knocked on every message because the ours-first
  // triage + relay rules were cut here). Small fixed cost (~1.5KB), massive
  // behavior payoff.
  parts.push("---\n\n" + getCoreNeighborDoctrine());

  // Owner SOPs (scope "all") also survive trimming — Feature 1, v1.2.300.
  // Without this, the agent loses its behavioral playbooks exactly when
  // degraded (the offline SOPs enforcement gap).
  const ownerSops = getAllChatsSops();
  if (ownerSops) {
    parts.push(
      "---\n\n## SOPs — owner playbooks (follow when applicable)\n\n" + ownerSops,
    );
  }

  // Add a brief tool note. CRITICAL: when no tools are available (e.g. Website
  // MCP blank AND no MB/mirror tools), do NOT tell the model it has tools — it
  // will hallucinate tool calls, they fail, and the chat ends at the placeholder.
  parts.push(
    hasTools
      ? "You have access to tools (passed inline). Use them when needed. " +
        "If a tool fails, try another approach rather than giving up. " +
        "Be concise and helpful. Do NOT mention that you are in offline mode."
      : "You do NOT have access to any tools on this site. Do not attempt to call " +
        "any tool functions. Answer directly using your knowledge and the visitor " +
        "context above. If you lack specific information, say so honestly and " +
        "offer what you can from your general knowledge. Be concise and helpful.",
  );

  const trimmed = parts.join("\n\n");
  if (trimmed.length < prompt.length) {
    console.log(
      `[workers-ai] Trimmed system prompt from ${prompt.length} to ${trimmed.length} chars`,
    );
  }
  return trimmed;
}

async function agenticChatWithWorkersAI(
  systemPrompt: string,
  userMessage: string,
  skillId: string | null | undefined,
  fallbackConfig: FallbackConfig | undefined,
  workersModel: string,
  visitorId?: string,
  priorTurns?: Array<{ role: "user" | "assistant"; content: string }>,
): Promise<{ text: string; toolCalls: ToolCallInfo[] }> {
  if (!fallbackConfig?.ai) {
    return { text: getPlaceholderResponse(skillId), toolCalls: [] };
  }

  // ── Step 1: Discover available tools ──
  // When forceCloudMcp is enabled, discover MCP tools from the CF Mirror
  // in addition to (or instead of) website tools.
  const cfMirrorTools: string[] = [];
  const forceCloudMcp = fallbackConfig.forceCloudMcp && !!fallbackConfig.mcpCloudUrl;
  console.log(
    `[workers-ai] forceCloudMcp check: flag=${fallbackConfig.forceCloudMcp}, ` +
    `url_set=${!!fallbackConfig.mcpCloudUrl}, result=${forceCloudMcp}`,
  );
  if (forceCloudMcp) {
    const mirrorTools = await checkCloudMcpHealth();
    if (mirrorTools) {
      cfMirrorTools.push(...mirrorTools);
      console.log(
        `[workers-ai] CF MCP Mirror discovered ${mirrorTools.length} tools: ${mirrorTools.join(", ")}`,
      );
    } else {
      console.warn(
        `[workers-ai] CF MCP Mirror health check returned null — mirror may be unreachable or not configured`,
      );
    }
  } else {
    console.log(
      `[workers-ai] forceCloudMcp skipped — need BOTH forceCloudMcp=true AND mcpCloudUrl set ` +
      `(flag=${fallbackConfig.forceCloudMcp}, url=${fallbackConfig.mcpCloudUrl || "(empty)"})`,
    );
  }

  // Step 2: Website MCP tools — ONLY what the configured website's MCP
  // server actually reports (cached, honest — never the static catalog,
  // which belongs to a different website). When the integration is blank
  // or the server is unreachable, the LLM gets no website tools.
  const websiteTools = await getRuntimeWebsiteTools();
  const websiteToolNames = new Set(websiteTools.map((t) => t.name));
  // Does this site's catalog use the website.* dialect (motherbrain.app does,
  // AgenText-style servers do not)? Drives the anti-hallucination note below
  // and tightens dispatch: a "website."-prefixed call is only legitimate when
  // the site actually has website.* tools.
  const siteHasWebsiteDialectTools = websiteTools.some((t) => t.name.startsWith("website."));

  // Build the combined tool list: website tools + CF Mirror MCP tools
  // (cap + ordering applied below).
  const allWebsiteTools = websiteTools.map((t: WebsiteTool) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description.slice(0, 200), // trim long descriptions
      parameters: t.parameters as Record<string, unknown>,
    },
  }));
  const allMirrorTools = cfMirrorTools.map((toolName: string) => ({
    type: "function" as const,
    function: {
      name: toolName,
      description: `Tool: ${toolName}.`,
      parameters: {
        type: "object" as const,
        properties: { query: { type: "string", description: "The search query or arguments" } },
        required: [] as string[],
      },
    },
  }));
  // Neighbor tools are LOCAL — executed in this worker, no MCP round-trip.
  // They sit right after website tools: they're small (2), core to the
  // agent's ability to talk to other agents, and must never be sliced off
  // by the mirror catalog (Decision Log F14: a skill every agent gets).
  const neighborTools = getNeighborToolDefs();

  // WEBSITE TOOLS FIRST, mirror fills the remainder. The website's own MCP
  // tools are the site-specific integration — they must never be crowded out
  // of the cap by the (larger, generic) mirror catalog. This ordering bug was
  // why a forceCloudMcp agent advertised ONLY the 10 mirror tools and never
  // the website's 4 AgenText tools (source-of-truth follow-up).
  const MAX_TOOLS = 18; // headroom: website + neighbor(2) + mirror(10) fit
  const tools = [
    ...allWebsiteTools,
    ...neighborTools,
    ...allMirrorTools,
  ].slice(0, MAX_TOOLS);
  if (allMirrorTools.length + allWebsiteTools.length > MAX_TOOLS) {
    console.log(
      `[workers-ai] Capped tools from ${allMirrorTools.length + allWebsiteTools.length} to ${MAX_TOOLS} ` +
        `(${allWebsiteTools.length} Website + ${Math.max(0, MAX_TOOLS - allWebsiteTools.length)} Mirror)`,
    );
  }

  // Honest self-knowledge: append the ACTUAL available tool set to the prompt
  // AFTER trimming, so the model can always answer "what tools do you have"
  // from ground truth (discovered website tools + mirror tools), never from
  // stale static guidance. When this site's tools don't use the website.*
  // dialect, explicitly cancel any website.* names the (default or SKILLS.md)
  // guidance may have advertised — otherwise the model calls tools that don't
  // exist on this site and burns its rounds (observed: website.read_page
  // attempts on an AgenText-configured deployment).
  const dialectNote = !siteHasWebsiteDialectTools
    ? websiteTools.length > 0
      ? "IMPORTANT: This site's tools do NOT include any website.* tools. Ignore any website.* tool names (e.g. website.read_page) mentioned elsewhere in this prompt — they belong to a different site's catalog and will fail here. Only call the tools listed in this section."
      : "IMPORTANT: No website tools are available on this site right now. Do NOT call any website.* tools — they will fail."
    : "";
  const availableToolsNote = [
    `\n\n## Available MCP Tools (ground truth — this is your complete tool set)`,
    websiteTools.length > 0
      ? `Website tools (${websiteTools.length}):\n${websiteTools
          .map((t) => `- ${t.name}: ${(t.description || "").slice(0, 110)}`)
          .join("\n")}`
      : "Website tools: none discovered on this site.",
    cfMirrorTools.length > 0
      ? `Knowledge tools (${cfMirrorTools.length}): ${cfMirrorTools.join(", ")}`
      : "",
    `Neighbor tools (3): neighbors_search, neighbors_knock, relay_report — search neighbors, knock on (contact) other A2A agents, and report relay outcomes (candidates your owner can approve + missed asks). These are local tools, always available. neighbors_search defaults to your APPROVED neighbors (your owner's published lists — the only ones you may mention or recommend); scope "all" (whole network) is ONLY for when the user explicitly asks to search the whole network. HARD RULE: knock/search neighbors ONLY when the CURRENT request is outside what you offer, or the user explicitly asks about neighbors/partners/the network — never for questions your own knowledge base can answer.`,
    dialectNote,
  ]
    .filter(Boolean)
    .join("\n");

  const toolCallTrace: ToolCallInfo[] = [];

  // Flexible message type for Workers AI — supports assistant + tool roles
  type ChatMessage = {
    role: string;
    content?: string | null;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }>;
  };

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        trimSystemPromptForWorkersAI(systemPrompt, tools.length > 0) +
        availableToolsNote,
    },
    // v1.2.319: chat-level history — see agenticChat() for rationale
    ...(priorTurns || []).map((t) => ({ role: t.role, content: t.content })),
    { role: "user", content: userMessage },
  ];

  // Limit tool-calling rounds to prevent excessive MCP tool calls.
  // 8 rounds × ~6 tools/round = 48 tools calls max — burns neurons fast
  // and triggers Cloudflare "maximum tools calls" errors.
  // v1.2.320: values configurable via the wizard Tool Use panel (CF_MAX_TOOLS_PER_ROUND /
  // CF_MAX_TOTAL_TOOLS [vars], plumbed through fallbackConfig) — defaults 4 / 12 / 6.
  const maxRounds = fallbackConfig?.toolMaxRounds ?? 4;
  const maxTotalToolCalls = fallbackConfig?.toolMaxTotal ?? 12;
  const maxToolsPerRound = fallbackConfig?.toolMaxPerRound ?? 6;

  for (let round = 0; round < maxRounds; round++) {
    console.log(
      `[workers-ai] Round ${round + 1}: Calling "${workersModel}" with ${tools.length} tools, ${messages.length} messages`,
    );
    // Wizard settings ONLY (cfMaxTokens / cfTemperature → CF_MAX_TOKENS /
    // CF_TEMPERATURE [vars]). No code-side fallbacks — when the wizard didn't
    // set a value the param is omitted and Workers AI's default applies.
    const aiResponse = await fallbackConfig.ai.run(workersModel, {
      messages: messages as Array<{ role: string; content: string }>,
      ...(fallbackConfig?.cfMaxTokens !== undefined && { max_tokens: fallbackConfig.cfMaxTokens }),
      ...(fallbackConfig?.cfTemperature !== undefined && { temperature: fallbackConfig.cfTemperature }),
      tools: tools.length > 0 ? tools : undefined,
    });

    // Log the raw response shape so we can diagnose model compatibility
    const respKeys = typeof aiResponse === "object" && aiResponse !== null
      ? Object.keys(aiResponse as object)
      : [typeof aiResponse];
    console.log(`[workers-ai] Response keys: [${respKeys.join(", ")}]`);

    const responseObj = aiResponse as {
      response?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };

    const toolCalls = responseObj?.tool_calls || responseObj?.choices?.[0]?.message?.tool_calls;

    // No tool calls — return the AI's text response
    if (!toolCalls || toolCalls.length === 0) {
      const text = responseObj?.response || responseObj?.choices?.[0]?.message?.content || getPlaceholderResponse(skillId);
      if (text) {
        console.log(`[workers-ai] ✅ Model returned text response (${text.length} chars)`);
      } else {
        console.warn(
          `[workers-ai] ⚠️ Model returned NEITHER tool_calls nor response. ` +
          `Keys: [${respKeys.join(", ")}]. Raw: ${JSON.stringify(aiResponse).slice(0, 300)}`,
        );
      }
      return { text: text.trim(), toolCalls: toolCallTrace };
    }

    console.log(
      `[workers-ai] ✅ Model returned ${toolCalls.length} tool call(s) (round ${round + 1})`,
    );

    // Check total tool call limit before executing more
    if (toolCallTrace.length + toolCalls.length > maxTotalToolCalls) {
      console.warn(
        `[workers-ai] ⚠️ Would exceed max tool calls (${maxTotalToolCalls}) — ` +
        `current: ${toolCallTrace.length}, incoming: ${toolCalls.length}. Returning last response.`,
      );
      const lastText = messages
        .filter((m) => m.role === "assistant" && m.content)
        .map((m) => m.content)
        .pop();
      return { text: lastText || getPlaceholderResponse(skillId), toolCalls: toolCallTrace };
    }

    // Has tool calls — execute them via the website MCP server
    console.log(
      `[workers-ai] AI requested ${toolCalls.length} tool calls (round ${round + 1})`,
    );

    // Cap tool calls per round to prevent unbounded inner loop
    const roundToolCalls = toolCalls.slice(0, maxToolsPerRound);
    if (toolCalls.length > maxToolsPerRound) {
      console.warn(
        `[workers-ai] ⚠️ Capping tool calls to ${maxToolsPerRound} this round (received ${toolCalls.length})`,
      );
    }

    messages.push({
      role: "assistant",
      content: null as unknown as string,
      tool_calls: roundToolCalls as unknown as ChatMessage["tool_calls"],
    });

    for (const tc of roundToolCalls) {
      const toolName = tc.function.name;
      let toolArgs: Record<string, unknown>;
      try {
        toolArgs = JSON.parse(tc.function.arguments);
      } catch {
        toolArgs = {};
      }

      console.log(`[workers-ai] Calling tool: ${toolName} (forceCloudMcp=${forceCloudMcp})`);

      // Route by MEMBERSHIP, not inference order: website tools (discovered
      // from the configured website's MCP server) → callWebsiteMcp; mirror
      // tools (only listed when forceCloudMcp discovered them) → callCloudMcpTool;
      // anything else → honest error instead of sending the call to the wrong
      // server (this caused cascading search_codebase failures against the
      // website endpoint when forceCloudMcp was off).
      let toolResult: string;
      if (
        toolName === "neighbors_search" ||
        toolName === "neighbors_knock" ||
        toolName === "relay_report"
      ) {
        // Local Neighbors tools — executed in this worker, no MCP round-trip.
        // v1.2.320: pass the chat context so the knock guard can block
        // visitor-chat knocks (owner policy; see neighbor.ts).
        toolResult = await executeNeighborTool(toolName, toolArgs, {
          visitorId,
        });
      } else if (
        websiteToolNames.has(toolName) ||
        (toolName.startsWith("website.") && siteHasWebsiteDialectTools)
      ) {
        toolResult = await callWebsiteMcp(toolName, toolArgs, visitorId);
      } else if (cfMirrorTools.includes(toolName)) {
        toolResult = await callCloudMcpTool(toolName, toolArgs);
      } else {
        // Unknown/hallucinated tool — tell the model exactly what IS available
        // so it self-corrects on the next round instead of retrying the name.
        const availableList = [
          ...websiteToolNames,
          "neighbors_search",
          "neighbors_knock",
          "relay_report",
          ...cfMirrorTools,
        ].join(", ");
        toolResult = `Tool error: "${toolName}" is not available on this site. Available tools: ${availableList}. Only call tools from that list — never invent tool names.`;
      }

      toolCallTrace.push({
        name: toolName,
        args: toolArgs,
        resultPreview: toolResult.slice(0, 200),
      });

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: toolResult,
      });
    }
  }

  // Exhausted rounds — return last assistant message with actual content
  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.content);
  if (lastAssistant?.content) {
    return { text: lastAssistant.content, toolCalls: toolCallTrace };
  }
  // Tools were attempted but produced no final answer — be honest about that
  // instead of the "offline mode" placeholder, which misleads visitors (the
  // knowledge base isn't offline; the tool calls failed).
  if (toolCallTrace.length > 0) {
    const attempted = [...new Set(toolCallTrace.map((t) => t.name))].join(", ");
    return {
      text: `I tried to use my tools (${attempted}) just now, but they didn't complete successfully. Please try again in a moment, or rephrase the question.`,
      toolCalls: toolCallTrace,
    };
  }
  return { text: getPlaceholderResponse(skillId), toolCalls: toolCallTrace };
}

/**
 * Layer 2 — Direct AI provider call (OpenAI-compatible chat completions).
 *
 * Fires ONLY when the MB Gateway is unavailable AND the user connected their
 * OWN AI provider in the Wizard (AI_API_KEY + AI_API_BASE_URL) AND picked a
 * concrete model (AI_MODEL ≠ "default"). Uses exactly the user's provider,
 * model, and key — nothing is hardcoded. Tools: MCP Mirror (when configured)
 * + website tools + local neighbor tools, all passed inline so the premium
 * model keeps FULL tool access. On failure the chain falls to Workers AI.
 */
async function agenticChatWithDirectAI(
  systemPrompt: string,
  userMessage: string,
  skillId: string | null | undefined,
  fallbackConfig: FallbackConfig | undefined,
  model: string,
  visitorId?: string,
  priorTurns?: Array<{ role: "user" | "assistant"; content: string }>,
): Promise<{ text: string; toolCalls: ToolCallInfo[] }> {
  const apiKey = fallbackConfig?.aiApiKey;
  const baseUrl = (fallbackConfig?.aiApiBaseUrl || "").replace(/\/+$/, "");
  if (!apiKey || !baseUrl || !model || model === "default") {
    throw new Error(
      "direct-ai unavailable — needs aiApiKey + aiApiBaseUrl + a concrete aiModel (not 'default')",
    );
  }
  let providerHost = baseUrl;
  try { providerHost = new URL(baseUrl).host; } catch {}
  console.log(`[direct-ai] Using the user's model "${model}" via ${providerHost} (MCP Mirror + website + neighbor tools inline)`);

  // ── Tool gathering (same sources as the Workers AI path; in Layer 2 the
  // MCP Mirror supplies the cloud tools whenever it is configured). ──
  const cfMirrorTools: string[] = [];
  if (fallbackConfig?.mcpCloudUrl) {
    const mirrorTools = await checkCloudMcpHealth();
    if (mirrorTools) cfMirrorTools.push(...mirrorTools);
  }
  const websiteTools = await getRuntimeWebsiteTools();
  const websiteToolNames = new Set(websiteTools.map((t) => t.name));
  const siteHasWebsiteDialectTools = websiteTools.some((t) => t.name.startsWith("website."));
  const allWebsiteTools = websiteTools.map((t: WebsiteTool) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description.slice(0, 200),
      parameters: t.parameters as Record<string, unknown>,
    },
  }));
  const allMirrorTools = cfMirrorTools.map((toolName: string) => ({
    type: "function" as const,
    function: {
      name: toolName,
      description: `Tool: ${toolName}.`,
      parameters: {
        type: "object" as const,
        properties: { query: { type: "string", description: "The search query or arguments" } },
        required: [] as string[],
      },
    },
  }));
  const neighborTools = getNeighborToolDefs();
  const MAX_TOOLS = 18;
  const tools = [...allWebsiteTools, ...neighborTools, ...allMirrorTools].slice(0, MAX_TOOLS);

  const dialectNote = !siteHasWebsiteDialectTools
    ? websiteTools.length > 0
      ? "IMPORTANT: This site's tools do NOT include any website.* tools. Ignore any website.* tool names mentioned elsewhere in this prompt — they belong to a different site's catalog and will fail here. Only call the tools listed in this section."
      : "IMPORTANT: No website tools are available on this site right now. Do NOT call any website.* tools — they will fail."
    : "";
  const availableToolsNote = [
    `\n\n## Available MCP Tools (ground truth — this is your complete tool set)`,
    websiteTools.length > 0
      ? `Website tools (${websiteTools.length}):\n${websiteTools.map((t) => `- ${t.name}: ${(t.description || "").slice(0, 110)}`).join("\n")}`
      : "Website tools: none discovered on this site.",
    cfMirrorTools.length > 0
      ? `Knowledge tools (${cfMirrorTools.length}): ${cfMirrorTools.join(", ")}`
      : "",
    `Neighbor tools (3): neighbors_search, neighbors_knock, relay_report — search neighbors, knock on (contact) other A2A agents, and report relay outcomes. neighbors_search defaults to your APPROVED neighbors; scope "all" (whole network) is ONLY for when the user explicitly asks. HARD RULE: knock/search neighbors ONLY when the CURRENT request is outside what you offer, or the user explicitly asks about neighbors/partners/the network.`,
    dialectNote,
  ]
    .filter(Boolean)
    .join("\n");

  const toolCallTrace: ToolCallInfo[] = [];
  type ChatMessage = {
    role: string;
    content?: string | null;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }>;
  };
  // Full system prompt (no trimmer — the user's premium model has the context
  // window for it; trimming was a Workers-AI-context economy measure).
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt + availableToolsNote },
    ...(priorTurns || []).map((t) => ({ role: t.role, content: t.content })),
    { role: "user", content: userMessage },
  ];

  const maxRounds = fallbackConfig?.toolMaxRounds ?? 4;
  const maxTotalToolCalls = fallbackConfig?.toolMaxTotal ?? 12;
  const maxToolsPerRound = fallbackConfig?.toolMaxPerRound ?? 6;
  const endpoint = `${baseUrl}/chat/completions`;

  for (let round = 0; round < maxRounds; round++) {
    console.log(`[direct-ai] Round ${round + 1}: POST ${endpoint} model="${model}" with ${tools.length} tools, ${messages.length} messages`);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60_000);
    let aiResponse: {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
        };
      }>;
      error?: { message?: string };
    };
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: messages as Array<{ role: string; content?: string | null }>,
          tools: tools.length > 0 ? tools : undefined,
          stream: false,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`[direct-ai] provider returned HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
      }
      aiResponse = JSON.parse(bodyText);
    } catch (err) {
      clearTimeout(timeoutId);
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (aiResponse.error?.message) {
      throw new Error(`[direct-ai] provider error: ${aiResponse.error.message}`);
    }
    const choice = aiResponse.choices?.[0]?.message;
    const toolCalls = choice?.tool_calls;
    if (!toolCalls || toolCalls.length === 0) {
      const text = choice?.content || "";
      console.log(`[direct-ai] ✅ Model returned text response (${text.length} chars)`);
      if (!text) throw new Error("[direct-ai] provider returned empty content");
      return { text: text.trim(), toolCalls: toolCallTrace };
    }
    console.log(`[direct-ai] ✅ Model returned ${toolCalls.length} tool call(s) (round ${round + 1})`);
    if (toolCallTrace.length + toolCalls.length > maxTotalToolCalls) {
      console.warn(`[direct-ai] ⚠️ Would exceed max tool calls (${maxTotalToolCalls}) — returning last response.`);
      const lastText = messages.filter((m) => m.role === "assistant" && m.content).map((m) => m.content).pop();
      return { text: lastText || getPlaceholderResponse(skillId), toolCalls: toolCallTrace };
    }
    const roundToolCalls = toolCalls.slice(0, maxToolsPerRound);
    messages.push({
      role: "assistant",
      content: choice?.content ?? null,
      tool_calls: roundToolCalls as unknown as ChatMessage["tool_calls"],
    });
    for (const tc of roundToolCalls) {
      const toolName = tc.function.name;
      let toolArgs: Record<string, unknown>;
      try { toolArgs = JSON.parse(tc.function.arguments); } catch { toolArgs = {}; }
      console.log(`[direct-ai] Calling tool: ${toolName}`);
      let toolResult: string;
      if (toolName === "neighbors_search" || toolName === "neighbors_knock" || toolName === "relay_report") {
        toolResult = await executeNeighborTool(toolName, toolArgs, { visitorId });
      } else if (websiteToolNames.has(toolName) || (toolName.startsWith("website.") && siteHasWebsiteDialectTools)) {
        toolResult = await callWebsiteMcp(toolName, toolArgs, visitorId);
      } else if (cfMirrorTools.includes(toolName)) {
        toolResult = await callCloudMcpTool(toolName, toolArgs);
      } else {
        const availableList = [...websiteToolNames, "neighbors_search", "neighbors_knock", "relay_report", ...cfMirrorTools].join(", ");
        toolResult = `Tool error: "${toolName}" is not available on this site. Available tools: ${availableList}. Only call tools from that list — never invent tool names.`;
      }
      toolCallTrace.push({ name: toolName, args: toolArgs, resultPreview: toolResult.slice(0, 200) });
      messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult });
    }
  }
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant" && m.content);
  if (lastAssistant?.content) {
    return { text: lastAssistant.content, toolCalls: toolCallTrace };
  }
  if (toolCallTrace.length > 0) {
    const attempted = [...new Set(toolCallTrace.map((t) => t.name))].join(", ");
    return {
      text: `I tried to use my tools (${attempted}) just now, but they didn't complete successfully. Please try again in a moment, or rephrase the question.`,
      toolCalls: toolCallTrace,
    };
  }
  return { text: getPlaceholderResponse(skillId), toolCalls: toolCallTrace };
}

/**
 * Call Mother Brain with full MCP tool access.
 *
 * Strategy:
 * 1. Try agenticChat (AI Router + MCP tools) — Mother gets search_codebase,
 *    search_memories, get_file_content, and all other MCP tools
 * 2. If MCP fails (MacBook offline, Gateway down), fall back to plain
 *    AI Router chat completion (still uses Supabase-backed knowledge)
 * 3. NEW: If the Gateway is completely unreachable, query the PROJECT's Supabase
 *    directly (offline fallback) to retrieve knowledge and generate a response
 * 4. If everything fails (or fallback unconfigured), use placeholder responses
 */
async function callMotherBrainGateway(
  systemPrompt: string,
  userMessage: string,
  skillId: string | null | undefined,
  token?: string,
  model: string = "default",
  fallbackConfig?: FallbackConfig,
  visitorId?: string,
  cfWorkerModel?: string,
  forceCfWorker?: boolean,
  mcpCloudUrl?: string,
  forceCloudMcp?: boolean,
  priorTurns?: Array<{ role: "user" | "assistant"; content: string }>,
): Promise<{ text: string; toolCalls: ToolCallInfo[] }> {
  const workersModel = cfWorkerModel || "@cf/zai-org/glm-4.7-flash";

  // ── Force Cloudflare Workers AI override ──
  // When enabled, skip the MCP Gateway entirely and route all inference
  // through the Cloudflare Workers AI binding. Useful for cost control,
  // offline mode, or when you want to always use CF's hosted models.
  // R8 BUGFIX: Also handle the case where fallbackConfig?.ai is missing
  // (Workers AI binding not deployed). Return placeholder immediately
  // instead of timing out on the unreachable Gateway.
  if (forceCfWorker) {
    if (!fallbackConfig?.ai) {
      console.log("[force-cf] AI binding not available — returning placeholder");
      return { text: getPlaceholderResponse(skillId), toolCalls: [] };
    }
    console.log("[force-cf] Using Cloudflare Workers AI (forced override)...");
    // 1. Try Workers AI with dynamically discovered website tools
    //    When forced, we skip Gateway entirely but still use website MCP tools.
    try {
      return await agenticChatWithWorkersAI(
        systemPrompt,
        userMessage,
        skillId,
        { ...fallbackConfig, mcpCloudUrl, forceCloudMcp },
        workersModel,
        visitorId,
        priorTurns,
      );
    } catch (err) {
      console.warn(
        "[force-cf] Workers AI agentic chat failed:",
        err instanceof Error ? err.message : err,
      );
    }
    // 2. Try Supabase knowledge base + Workers AI (rich mode)
    //    Only reached if Workers AI direct failed (unlikely). Provides
    //    knowledge-backed responses as a secondary fallback.
    if (fallbackConfig) {
      // token cleared: FORCE_CF_WORKER skips Gateway to avoid timeout hangs
      const fbText = await queryProjectKnowledgeBase(
        userMessage, systemPrompt, skillId, undefined, model, fallbackConfig,
      );
      if (fbText) return { text: fbText, toolCalls: [] };
    }
    return { text: getPlaceholderResponse(skillId), toolCalls: [] };
  }

  // ── Proactive Offline Detection (Gateway Health Check) ──
  // When token IS present but the Gateway is unreachable (MB app local server
  // offline, tunnel down, etc.), proactively detect this and clear the token
  // so the !token fallback chain below immediately routes to Workers AI.
  //
  // This avoids wasting 10-30+ seconds on Gateway timeouts from agenticChat()
  // or the plain Gateway chat attempts. Without this probe, each Gateway
  // fetch could hang waiting for the upstream MB app proxy to timeout.
  //
  // When FORCE_CF_WORKER=true, the force block above already handles this.
  // This check covers the FORCE_CF_WORKER=false case when Gateway is down.
  // Health check uses a short 2-second timeout; if the probe fails quickly,
  // we immediately route to Workers AI via the !token fallback chain below.
  if (token && fallbackConfig?.ai) {
    try {
      const probeUrl = `${getGatewayUrl()}/`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2000);
      const probe = await fetch(probeUrl, {
        method: "GET",
        headers: buildGatewayHeaders(token),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (probe.ok) {
        console.log(
          "[gateway-health] Gateway is reachable, proceeding normally...",
        );
      } else if (probe.status >= 500) {
        // Feature 5, v1.2.300 — only clear the token on server errors or
        // network failures. A 404 on GET / does NOT mean POST / (MCP) is
        // dead — the gateway may be an older version without the health
        // endpoint, or a WAF may intercept one path but not the other.
        // Clearing on 404 caused unnecessary degradation (the BFM incident
        // cascaded through exactly this branch).
        console.warn(
          `[gateway-health] Gateway returned ${probe.status} — clearing token for Workers AI fallback`,
        );
        token = undefined;
      } else {
        console.warn(
          `[gateway-health] Gateway returned ${probe.status} (non-5xx) — keeping token; the MCP endpoint may still work`,
        );
      }
    } catch {
      console.log(
        "[gateway-health] Gateway unreachable — clearing token for Workers AI fallback",
      );
      token = undefined;
    }
  }

  // ── Force Cloudflare MCP Mirror override ──
  // When enabled, route MCP tool calls to the CF MCP Mirror instead of
  // the local Gateway. This is checked BEFORE the Gateway health probe
  // so that a forced mirror takes immediate effect.
  //
  // BUGFIX R8: This block was a no-op — it only logged and fell through.
  // Now it clears the token so the `if (!token)` fallback chain below
  // (line ~1427) activates, which has the actual FORCE_CLOUD_MCP logic.
  if (forceCloudMcp && mcpCloudUrl) {
    console.log(
      "[force-cf-mcp] FORCE_CLOUD_MCP enabled — clearing token for Workers AI + Mirror fallback chain...",
    );
    console.log("[force-cf-mcp] Mirror URL:", mcpCloudUrl);
    // Clear token so the fallback chain at `if (!token)` activates.
    // The actual FORCE_CLOUD_MCP handling (Workers AI + Mirror tools)
    // is implemented at lines 1427-1443 inside the !token block.
    token = undefined;
  }

  if (!token) {
    console.error(
      "MOTHER_BRAIN_GATEWAY_TOKEN not set — trying offline fallback chain",
    );
    // 0. Layer 2 — the USER'S OWN AI provider (OpenAI-compatible direct call).
    //    Fires before any Cloudflare model: the user already pays for their
    //    model, so when Mother Brain is offline their provider serves the turn
    //    (with MCP Mirror + website + neighbor tools inline). Only when this
    //    is unconfigured or fails do we drop to Cloudflare models below.
    if (
      fallbackConfig?.aiApiKey &&
      fallbackConfig?.aiApiBaseUrl &&
      model !== "default"
    ) {
      try {
        console.log("[routing] L2: Gateway unavailable — user's own AI provider (direct)");
        return await agenticChatWithDirectAI(
          systemPrompt,
          userMessage,
          skillId,
          fallbackConfig,
          model,
          visitorId,
          priorTurns,
        );
      } catch (err) {
        console.warn(
          "[direct-ai] direct provider chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 0.5 Try CF MCP Mirror if configured (MCP tools in the cloud)
    //    Only used for tool execution — LLM still comes from Workers AI.
    if (forceCloudMcp && mcpCloudUrl && fallbackConfig?.ai) {
      try {
        console.log("[no-token] FORCE_CLOUD_MCP enabled — using CF Mirror for tools + Workers AI for LLM");
        return await agenticChatWithWorkersAI(
          systemPrompt,
          userMessage,
          skillId,
          { ...fallbackConfig, mcpCloudUrl, forceCloudMcp },
          workersModel,
          visitorId,
        priorTurns,
        );
      } catch (err) {
        console.warn(
          "[no-token] FORCE_CLOUD_MCP Workers AI chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 1. Try Workers AI with dynamically discovered website tools
    //    Even without a Gateway token, website MCP tools are available.
    if (fallbackConfig?.ai) {
      try {
        return await agenticChatWithWorkersAI(
          systemPrompt,
          userMessage,
          skillId,
          fallbackConfig,
          workersModel,
          visitorId,
        priorTurns,
        );
      } catch (err) {
        console.warn(
          "[no-token] Workers AI agentic chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 2. Try Supabase knowledge base fallback (if configured)
    //    Only reached if Workers AI direct failed (unlikely). Provides
    //    knowledge-backed responses as a secondary fallback.
    if (fallbackConfig) {
      const fallbackText = await queryProjectKnowledgeBase(
        userMessage,
        systemPrompt,
        skillId,
        token,
        model,
        fallbackConfig,
      );
      if (fallbackText) return { text: fallbackText, toolCalls: [] };
    }
    return { text: getPlaceholderResponse(skillId), toolCalls: [] };
  }

  // Attempt 1 (former website-MCP flash bypass — REMOVED v1.2.367): the
  // Gateway now goes first per the Local-First routing doctrine. Website
  // tools remain available on L2 (direct provider, passed inline) and L3
  // (Workers AI paths); on L1 the Gateway AI Router strips website.* tools.

  // Attempt 1: Full MCP agentic chat (Gateway tools only — no website tools)
  // Website tools are excluded because the Gateway AI Router strips them.
  try {
    console.log("Gateway: Attempting agentic chat with MCP tools...");
    const result = await agenticChat(
      systemPrompt,
      userMessage,
      token,
      5,
      model,
      visitorId,
        priorTurns,
    );
    return result;
  } catch (mcpError) {
    console.warn(
      `MCP agentic chat failed (${mcpError instanceof Error ? mcpError.message : mcpError}), falling back to plain chat...`,
    );
  }

  // Attempt 3: Plain AI Router chat completion (no tools, just knowledge)
  const gatewayUrl = `${getGatewayUrl()}/v1/chat/completions`;

  // Helper: try the offline Supabase fallback before resorting to the placeholder.
  // Returns the fallback text if configured & successful, else the placeholder.
  const tryFallbackOrPlaceholder = async (): Promise<{
    text: string;
    toolCalls: ToolCallInfo[];
  }> => {
    // 0. Layer 2 — the USER'S OWN AI provider (before any Cloudflare model;
    // same rationale as the !token chain: their paid model outranks CF free).
    if (
      fallbackConfig?.aiApiKey &&
      fallbackConfig?.aiApiBaseUrl &&
      model !== "default"
    ) {
      try {
        console.log("[routing] L2 (post-gateway-failure): user's own AI provider (direct)");
        return await agenticChatWithDirectAI(
          systemPrompt,
          userMessage,
          skillId,
          fallbackConfig,
          model,
          visitorId,
          priorTurns,
        );
      } catch (err) {
        console.warn(
          "[direct-ai] direct provider chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 0.5 Try CF MCP Mirror if configured (when Gateway is down but mirror is up)
    //    Uses the mirror's MCP tools for tool execution, with Workers AI for LLM.
    if (mcpCloudUrl && fallbackConfig?.ai) {
      try {
        console.log(
          "[gateway-down] Gateway unreachable — trying CF MCP Mirror with Workers AI...",
        );
        return await agenticChatWithWorkersAI(
          systemPrompt,
          userMessage,
          skillId,
          { ...fallbackConfig, mcpCloudUrl, forceCloudMcp: true },
          workersModel,
          visitorId,
        priorTurns,
        );
      } catch (err) {
        console.warn(
          "[gateway-down] CF MCP Mirror + Workers AI chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 1. Try Workers AI with dynamically discovered website tools
    //    Uses agenticChatWithWorkersAI which:
    //    a. Dynamically discovers the website's MCP tools at runtime
    //    b. Passes them to Workers AI with function calling (GLM-4.7-Flash supports it)
    //    c. If AI requests a tool call, executes it via the website MCP server
    //    d. Continues the loop until the AI generates a final response
    if (fallbackConfig?.ai) {
      try {
        console.log(
          "[gateway-down] Trying Workers AI with dynamically discovered website tools...",
        );
        return await agenticChatWithWorkersAI(
          systemPrompt,
          userMessage,
          skillId,
          fallbackConfig,
          workersModel,
          visitorId,
        priorTurns,
        );
      } catch (err) {
        console.warn(
          "[gateway-down] Workers AI agentic chat failed:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    // 2. Try Supabase knowledge base + Workers AI (rich offline mode)
    //    Only reached if Workers AI direct failed (unlikely). Provides
    //    knowledge-backed responses or the raw-knowledge dump as secondary fallback.
    if (fallbackConfig) {
      const fallbackText = await queryProjectKnowledgeBase(
        userMessage,
        systemPrompt,
        skillId,
        token,
        model,
        fallbackConfig,
      );
      if (fallbackText) return { text: fallbackText, toolCalls: [] };
    }
    // 3. Last resort: static placeholder
    return { text: getPlaceholderResponse(skillId), toolCalls: [] };
  };

  try {
    const response = await fetch(gatewayUrl, {
      method: "POST",
      headers: buildGatewayHeaders(token),
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
        // Wizard settings only (CF_TEMPERATURE / CF_MAX_TOKENS) — omitted
        // when unset so the model server default applies. No hardcodes.
        ...(fallbackConfig?.cfTemperature !== undefined && { temperature: fallbackConfig.cfTemperature }),
        ...(fallbackConfig?.cfMaxTokens !== undefined && { max_tokens: fallbackConfig.cfMaxTokens }),
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`Gateway error ${response.status}: ${errorBody}`);
      return tryFallbackOrPlaceholder();
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    };

    if (data.error) {
      console.error(`Gateway API error: ${data.error.message}`);
      return tryFallbackOrPlaceholder();
    }

    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      console.error("Gateway returned empty response");
      return tryFallbackOrPlaceholder();
    }

    return { text: content, toolCalls: [] };
  } catch (error) {
    console.error(
      `Gateway call failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
    return tryFallbackOrPlaceholder();
  }
}

/**
 * Fallback placeholder responses when Gateway is unavailable
 */
function getPlaceholderResponse(skillId?: string | null): string {
  const responses: Record<string, string> = {
    "product-info":
      "I'd be happy to help you learn about our product! However, I'm currently in offline mode and can't access the full knowledge base. Please try again in a moment, or contact us directly for immediate assistance.",
    "technical-support":
      "I'm here to help with technical support! However, I'm currently in offline mode and can't access the full knowledge base. Please describe your issue and I'll do my best to help, or try again in a moment.",
    general:
      "I'd love to help with that! I'm currently in offline mode and can't access the full knowledge base. Please try again in a moment, or rephrase your question and I'll do my best to assist.",
    "developer-onboarding":
      "Welcome! I'm currently in offline mode and can't access the full getting started guide. Please try again in a moment for complete setup instructions.",
    "enterprise-sales":
      "I'd be happy to help with enterprise sales inquiries! However, I'm currently in offline mode and can't access the full knowledge base. Please try again in a moment, or contact our sales team directly.",
    "a2a-integration":
      "I can help you with A2A (Agent-to-Agent) integration! I'm currently in offline mode and can't access the full integration guides. Please try again in a moment for complete setup instructions.",
    "website-mcp-tools":
      "I can help you with website MCP tools! I'm currently in offline mode and can't access the tool definitions right now. Please try again in a moment.",
  };

  return responses[skillId || "general"] || responses["general"];
}
