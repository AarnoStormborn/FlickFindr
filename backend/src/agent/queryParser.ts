import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { tryConsume } from "../services/llmBudget.js";
import { HybridSearchRequestSchema, type HybridSearchRequest } from "../models.js";
import { AGENT_DIR, getModelRuntime, resolveAgentModel } from "./runtime.js";

// In-memory agent-parse cache: repeat searches / pagination reuse intent.
const PARSE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const parseCache = new Map<string, { value: HybridSearchRequest; ts: number }>();

const PARSE_PROMPT = `You are a movie-catalog search assistant. Rewrite the user's request into the words a
film's plot summary would use, and extract any explicit filters.

Respond with a single JSON object with ONLY these fields (omit any that are unknown):

{
  "query": string,        // the plot described in concrete terms, matched against plot text
  "genre": string | null,      // genre name if clearly stated
  "directors": string | null,  // director name if clearly stated
  "stars": string | null,      // actor name if clearly stated
  "min_rating": number | null, // 0-10, if a rating floor is stated
  "max_rating": number | null,
  "min_runtime": number | null,
  "max_runtime": number | null,
  "language": string | null,   // lowercase 2-letter ISO 639-1 code of the ORIGINAL language ("korean" -> "ko")
  "min_year": number | null,   // earliest release year, e.g. 1980 for "the 1980s" or "after 1979"
  "max_year": number | null,   // latest release year, e.g. 1989 for "the 1980s"
  "sort_by": "rating" | "runtime" | "movie_name" | "metascore" | null,
  "sort_order": "asc" | "desc" | null
}

Rules for "query" — it is embedded and matched against plot summaries, so the
concrete words are the whole point:
- KEEP the specific details: places, objects, jobs, relationships, time periods.
  "a suicidal woman is talked down by a knife thrower on a Paris bridge" is a good
  query; "despair and hope" is a useless one. Never trade detail for a theme.
- Describe the story itself, not its genre, mood or quality.
- Expand shorthand into what it stands for ("HP" -> "Harry Potter"; "the spinning
  top film" -> dreams within dreams). Do not invent details the user did not imply.
- 8-25 words is fine. Length is not a problem; losing a distinctive detail is.
- Do not repeat genre or rating words that are already extracted as filters.

Rules for the other fields:
- Extract genre / director / actor names EXACTLY as the user phrased them (verbatim substrings).
  Do not invent names, do not add or remove spaces or commas, and output null when uncertain.
- Decades and eras become a year range: "the 80s" / "1980s" -> min_year 1980, max_year 1989;
  "90s comedies" -> genre "Comedy", min_year 1990, max_year 1999. A single year sets both bounds.
- A language or nationality of film ("Korean thriller", "French movies") sets "language" to its
  ISO code ("ko", "fr"); keep the genre word as "genre" ("Thriller").
- Extract "directed by X" / "by X" as "directors" and "starring X" as "stars", using the full name
  when the user gave one; the first name alone is fine if that is all they wrote.
- Respond with the JSON object only. No markdown fences, no prose.`;

/** Best-effort extraction of the final assistant text from a session's messages. Exported for tests. */
export function lastAssistantText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg?.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      // Match on the part TYPE, not the presence of a `text` key: reasoning
      // parts also expose .text, and treating a thinking block as the answer
      // can make the JSON extraction below parse the model's own deliberation.
      const text = content
        .filter((p): p is { type: string; text?: string } =>
          typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text",
        )
        .map((p) => p.text ?? "")
        .join("");
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * Pull the JSON object out of a model reply: strips markdown fences and
 * grabs the outermost braces, so a chatty reply still parses.
 * Exported for tests.
 */
export function parseJsonObject(raw: string): HybridSearchRequest | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/^```\s*$/, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[0]);
    const validated = HybridSearchRequestSchema.safeParse({
      query: String(parsed.query ?? ""),
      limit: parsed.limit ?? 10,
      genre: parsed.genre ?? undefined,
      directors: parsed.directors ?? undefined,
      stars: parsed.stars ?? undefined,
      min_rating: parsed.min_rating ?? undefined,
      max_rating: parsed.max_rating ?? undefined,
      min_runtime: parsed.min_runtime ?? undefined,
      max_runtime: parsed.max_runtime ?? undefined,
      language: typeof parsed.language === "string" ? parsed.language.trim().toLowerCase() || undefined : undefined,
      // A year the model got wrong ("1980s", 19) would fail the whole schema and discard a
      // good plot query with it, so only whole-number years are passed through.
      min_year: Number.isInteger(parsed.min_year) ? parsed.min_year : undefined,
      max_year: Number.isInteger(parsed.max_year) ? parsed.max_year : undefined,
    });
    return validated.success ? validated.data : undefined;
  } catch {
    return undefined;
  }
}

/** Preserve model filters even when its plot query is identical to the input. */
export function resolveAgentReply(
  rawQuery: string,
  reply: string,
): { request: HybridSearchRequest; parsed: boolean } {
  const parsed = parseJsonObject(reply);
  if (parsed?.query.trim()) return { request: parsed, parsed: true };
  return { request: { query: rawQuery, skip: 0, limit: 10 }, parsed: false };
}

/**
 * Merge the agent's interpretation with the caller's explicit request.
 *
 * The agent's output is model-generated, so it is re-validated here rather than
 * trusted: `HybridSearchRequestSchema` bounds every filter (ratings 0-10, non-negative
 * runtimes), and until now those fields went straight into the query builder, where a
 * hallucinated `min_rating: 99` would silently return nothing. Explicit request fields
 * always win; the agent only fills gaps.
 *
 * On rejection the caller's own request is used unchanged, so a bad interpretation
 * degrades to an unfiltered search rather than an empty one. Exported because the rule
 * is worth testing without a model.
 */
export function mergeAgentParse(
  base: HybridSearchRequest,
  /** Whatever the model returned — partial, and only `query` is checked by the parser. */
  enriched: Partial<HybridSearchRequest>,
): { request: HybridSearchRequest; invalid?: string } {
  const merged: HybridSearchRequest = {
    query: enriched.query?.trim() ? enriched.query : base.query,
    limit: base.limit,
    skip: base.skip,
    genre: enriched.genre ?? base.genre,
    directors: enriched.directors ?? base.directors,
    stars: enriched.stars ?? base.stars,
    min_rating: enriched.min_rating ?? base.min_rating,
    max_rating: enriched.max_rating ?? base.max_rating,
    min_runtime: enriched.min_runtime ?? base.min_runtime,
    max_runtime: enriched.max_runtime ?? base.max_runtime,
    language: enriched.language ?? base.language,
    min_year: enriched.min_year ?? base.min_year,
    max_year: enriched.max_year ?? base.max_year,
  };
  const valid = HybridSearchRequestSchema.safeParse(merged);
  if (!valid.success) {
    return { request: { ...base }, invalid: valid.error.issues[0]?.message ?? "invalid agent filters" };
  }
  return { request: valid.data };
}

/** Build a minimal resource loader (no extensions/skills/prompts from disk). */
async function minimalLoader(): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: AGENT_DIR,
    extensionFactories: [],
    skillsOverride: (current) => ({ skills: [], diagnostics: current.diagnostics }),
    promptsOverride: (current) => ({ prompts: [], diagnostics: current.diagnostics }),
    systemPromptOverride: () => "You are a movie search query parser. Be precise and terse.",
  });
  await loader.reload();
  return loader;
}

/**
 * Run a Pi agent to parse a natural-language query into a structured
 * HybridSearchRequest. Falls back to { query } on agent failure.
 * Results are cached per query (in-memory, short TTL) so repeat searches
 * and pagination don't re-invoke the model for identical intent.
 */
export async function parseSearchQuery(rawQuery: string): Promise<HybridSearchRequest> {
  const key = rawQuery.trim().toLowerCase();
  const hit = parseCache.get(key);
  if (hit && Date.now() - hit.ts < PARSE_CACHE_TTL_MS) {
    return hit.value;
  }
  // Only a real model call costs anything, so the budget is taken here: after the
  // cache (a cache hit is free) and before the request. When the day's budget is
  // spent, search degrades to the query the user typed rather than failing — the
  // eval set measures that as equal or slightly better on well-formed queries.
  if (!tryConsume()) {
    return { query: rawQuery, skip: 0, limit: 10 };
  }
  const { request, parsed } = await parseSearchQueryImpl(rawQuery);
  // Cache whenever the model actually answered — including when it kept the user's
  // wording. The old condition also required the text to have changed, which was
  // fine while the prompt rewrote everything, but the prompt now *asks* it to
  // preserve concrete detail (30 of 38 eval rewrites come back identical), so those
  // searches were re-calling the model on every repeat, spending budget and latency
  // for an answer already known. A failed or unusable parse is still not cached.
  if (parsed) {
    parseCache.set(key, { value: request, ts: Date.now() });
    if (parseCache.size > 200) {
      const oldest = parseCache.keys().next().value;
      if (oldest !== undefined) parseCache.delete(oldest);
    }
  }
  return request;
}

async function parseSearchQueryImpl(
  rawQuery: string,
): Promise<{ request: HybridSearchRequest; parsed: boolean }> {
  const fallback: HybridSearchRequest = { query: rawQuery, skip: 0, limit: 10 };
  const unusable = { request: fallback, parsed: false };
  if (!config.agent.enabled || !rawQuery.trim()) return unusable;

  let session: Awaited<ReturnType<typeof createAgentSession>> | undefined;
  const timer = setTimeout(() => {
    logger.warn("Query parser timed out; aborting agent");
    void session?.session.abort();
  }, config.agent.queryTimeoutMs);

  try {
    const modelRuntime = await getModelRuntime();
    const model = await resolveAgentModel();
    const resourceLoader = await minimalLoader();
    const result = await createAgentSession({
      modelRuntime,
      // Explicit model: omitting it falls back to "first available".
      ...(model ? { model } : {}),
      resourceLoader,
      sessionManager: SessionManager.inMemory(),
      thinkingLevel: "off",
      tools: [],
    });
    session = result;

    await session.session.prompt(`${PARSE_PROMPT}\n\nUser query: "${rawQuery}"`);
    const text = lastAssistantText(session.session.messages);
    const resolved = resolveAgentReply(rawQuery, text ?? "");

    if (resolved.parsed) {
      logger.info({ parsed: resolved.request }, "Agent parsed query");
      return resolved;
    }
    logger.warn({ text }, "Agent parse unusable; falling back to raw query");
    return resolved;
  } catch (err) {
    logger.error({ err }, "Agent query parsing failed; falling back to raw query");
    return unusable;
  } finally {
    clearTimeout(timer);
    session?.session.dispose();
  }
}
