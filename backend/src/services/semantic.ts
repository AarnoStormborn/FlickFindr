import { logger } from "../logger.js";
import type { MovieResult, Queryable, SemanticSearchRequest } from "../models.js";
import { toMovieResult } from "./structural.js";

export const SIMILARITY_THRESHOLD = 0.6;

/**
 * How far a film's prominence may lift it above raw plot similarity.
 *
 * Ranking on cosine similarity alone meant a plot that literally restated the
 * query beat the famous film it described: "a young wizard at a magic school"
 * put a 61-vote film and an 861-vote film above Harry Potter (30,141 votes),
 * and "a lonely astronaut stranded in space" did the same to The Martian. The
 * embedding has no idea what a film is; only how its plot reads.
 *
 * The boost is deliberately mild and saturating: it is `weight *` a 0..1 curve,
 * so the most any film can gain is the weight itself, and the difference between
 * 100 votes and 40,000 votes is worth less than a typical similarity gap. That
 * keeps a distinctive low-vote film (Primer, Coherence) findable — the eval set
 * carries four such films specifically to catch an over-eager prior.
 *
 * `SEMANTIC_VOTE_WEIGHT` overrides it, purely so the weight can be swept against
 * `npm run eval:relevance` instead of guessed at. The two weights interact, so they
 * were swept together once the keyword vector existed (43-query set, keyword weight
 * 0.5 unless noted):
 *
 *   vote weight   hits@10        MRR     a 136-vote film's rank for its own query
 *     0.12        25/43 (58.1%)  0.298    7th
 *     0.15        25/43          0.310    8th
 *     0.18        26/43 (60.5%)  0.349    8th   <- chosen
 *     0.20        27/43 (62.8%)  0.364   10th
 *     0.25        27/43          0.382    gone
 *
 * 0.20 and 0.25 score marginally better on the aggregate, but the aggregate is
 * dominated by queries naming well-known films — which is precisely the bias the
 * fixture's long-tail guards exist to expose. 0.18 keeps a real margin on the film
 * that a precise query describes while still taking nearly all of the gain.
 */
export const POPULARITY_WEIGHT = Number(process.env.SEMANTIC_VOTE_WEIGHT ?? "0.18");

/**
 * 0..1 prominence from the vote count, log-scaled because the distribution is
 * heavily skewed (median ~300 votes, max ~41k) and saturating at 50k so the
 * handful of enormous titles cannot keep separating from each other.
 *
 * `votes` is text, hence the cast; a missing count contributes nothing.
 */
const POPULARITY_SQL = `(${POPULARITY_WEIGHT} * LEAST(1.0,
  ln((1 + COALESCE(NULLIF(votes, '')::int, 0))::numeric) / ln(50001::numeric)))`;

/**
 * How much a second, keyword-based vector may contribute alongside the plot one.
 *
 * The plot vector is the film's overview. The keyword vector is
 * `title + genres + keywords`, and it exists because TMDB overviews withhold the
 * premise: Titanic's never says "iceberg" and The Sixth Sense's never says the boy
 * sees dead people, so those queries could not retrieve those films at any weight
 * or with any model. Ranking the whole catalogue by each vector separately showed
 * how complementary they are — the target film's rank for "that film about the
 * ship hitting an iceberg":
 *
 *   plot vector:     370th
 *   keyword vector:   13th
 *
 * They are deliberately *not* merged into one document: that displaced the plot and
 * measured as a wash (22/43 hits, six queries gained and six lost). So the plot
 * term is untouched and the keyword term can only add. Both scores are cosines in
 * the same range, but a short keyword document scores higher across the board,
 * hence a weight well below 1.
 *
 * Swept against the eval set (43 queries, keyword weight -> hits@10 / MRR):
 * 0 -> 22/43 / 0.265,  0.25 -> 24/43 / 0.287,  0.4 -> 24/43 / 0.297,
 * 0.5 -> 25/43 / 0.298,  0.6 -> 26/43 / 0.296,  1.0 -> 24/43 / 0.295.
 * 0.5 sits at the best MRR in the good region, and at that setting three queries
 * are gained (two of them at rank 2) with none lost.
 *
 * `SEMANTIC_KEYWORD_WEIGHT` overrides it so it can be swept against
 * `npm run eval:relevance` rather than guessed at.
 */
export const KEYWORD_WEIGHT = Number(process.env.SEMANTIC_KEYWORD_WEIGHT ?? "0.5");

/**
 * The keyword contribution. A NULL keywords_embedding (a film with no keywords at
 * all) drops out via COALESCE rather than contributing a meaningless similarity.
 */
const KEYWORD_SQL = `(${KEYWORD_WEIGHT} * COALESCE(1 - (keywords_embedding <=> CAST($1 AS vector)), 0))`;

const SIMILARITY_SELECT = `${"id, movie_name, release_year, original_language, rating, runtime, genre, metascore, plot, directors, stars, votes, gross, poster_url"},\n  1 - (plot_embedding <=> CAST($1 AS vector)) AS similarity_score`;

function toSemanticResult(row: Record<string, unknown>): MovieResult {
  const movie = toMovieResult(row);
  movie.similarity_score =
    "similarity_score" in row && row.similarity_score !== null
      ? Number(row.similarity_score)
      : null;
  return movie;
}

function categorize(
  movies: MovieResult[],
  hasFilters: boolean,
  kind: "semantic" | "hybrid",
): { exact_matches: boolean; message: string } {
  const exact_matches = movies.some(
    (m) => m.similarity_score !== null && m.similarity_score !== undefined && m.similarity_score >= SIMILARITY_THRESHOLD,
  );
  let message: string;
  if (exact_matches) {
    message = "Movies found matching your query";
  } else if (movies.length > 0) {
    // Hybrid is always a fuzzy/ranked search — never frame it as "no exact
    // match". Semantic keeps the helpful similar-movies caveat.
    message =
      kind === "hybrid"
        ? "Here are some movies we think you'll like"
        : "No exact matches found, but here are some similar movies";
  } else {
    message = hasFilters ? "No movies found matching your criteria" : "No movies found";
  }
  return { exact_matches, message };
}

export const semanticService = {
  /**
   * Semantic search: embed the query, then rank rows by cosine similarity
   * to the query embedding using the pgvector `<=>` operator.
   */
  async semanticSearch(db: Queryable, req: { query: string; limit: number; skip?: number }, getEmbedding: (text: string) => Promise<number[]>): Promise<{ movies: MovieResult[]; total: number; exact_matches: boolean; message: string }> {
    try {
      const embedding = await getEmbedding(req.query);
      const vec = `[${embedding.join(",")}]`;
      const skip = req.skip ?? 0;

      const { rows } = await db.query(
        `SELECT ${SIMILARITY_SELECT}
         FROM movies
         WHERE plot_embedding IS NOT NULL
         ORDER BY (1 - (plot_embedding <=> CAST($1 AS vector)) + ${KEYWORD_SQL} + ${POPULARITY_SQL}) DESC, id ASC
         LIMIT $2 OFFSET $3`,
        [vec, req.limit, skip],
      );
      const { rows: countRows } = await db.query(
        "SELECT count(*)::int AS total FROM movies WHERE plot_embedding IS NOT NULL",
      );

      const movies = rows.map(toSemanticResult);
      const total = Number(countRows[0]?.total ?? movies.length);
      const { exact_matches, message } = categorize(movies, false, "semantic");
      logger.info({ len: movies.length, total, exact_matches, query: req.query.slice(0, 50) }, "Semantic search executed");
      return { movies, total, exact_matches, message };
    } catch (err) {
      logger.error({ err }, "Semantic search failed");
      throw err;
    }
  },

  /**
   * Hybrid search: structural filters ANDed into the pgvector query,
   * results ranked by semantic similarity. Falls back to relaxing
   * categorical filters (genre/directors/stars) when the strict
   * conjunction returns no rows.
   */
  async hybridSearch(
    db: Queryable,
    req: { query: string; limit: number; skip?: number; genre?: string; directors?: string; stars?: string; language?: string; min_rating?: number; max_rating?: number; min_runtime?: number; max_runtime?: number; min_year?: number; max_year?: number },
    getEmbedding: (text: string) => Promise<number[]>,
  ): Promise<{ movies: MovieResult[]; total: number; exact_matches: boolean; message: string }> {
    try {
      const embedding = await getEmbedding(req.query);
      const vec = `[${embedding.join(",")}]`;
      const skip = req.skip ?? 0;

      const run = async (useCategorical: boolean): Promise<{ movies: MovieResult[]; total: number; usedFilters: boolean }> => {
        // conditions are built for the DATA query where $1 = the vector;
        // base starts at 1. The COUNT query re-binds the same filter values
        // starting at $1 (no vector) via bindFilterSql().
        const vec = `[${embedding.join(",")}]`;
        const condsData: string[] = []; // numbered from $2 (data query, $1 = vec)
        const condsCount: string[] = []; // numbered from $1 (count query)
        const filterValues: unknown[] = [];
        const addCond = (column: string, value: unknown, op = "ILIKE", pattern = false) => {
          if (value === undefined || value === null) return;
          filterValues.push(pattern ? `%${value}%` : value);
          condsData.push(`${column} ${op} $${filterValues.length + 1}`);
          condsCount.push(`${column} ${op} $${filterValues.length}`);
        };
        if (useCategorical) {
          addCond("genre", req.genre, "ILIKE", true);
          addCond("directors", req.directors, "ILIKE", true);
          addCond("stars", req.stars, "ILIKE", true);
        }
        // Language is deliberately outside `useCategorical`: relaxing it would
        // put back exactly the films a viewer excluded by asking for one
        // language, so a no-match answer is better than a wrong one.
        addCond("lower(original_language)", req.language?.toLowerCase() ?? undefined, "=");
        addCond("rating", req.min_rating, ">=");
        addCond("rating", req.max_rating, "<=");
        addCond("runtime", req.min_runtime, ">=");
        addCond("runtime", req.max_runtime, "<=");
        addCond("release_year", req.min_year, ">=");
        addCond("release_year", req.max_year, "<=");

        const whereSql = `plot_embedding IS NOT NULL${condsData.length ? ` AND ${condsData.join(" AND ")}` : ""}`;
        // COUNT query: same filters numbered from $1 (no vector involved).
        const countSql = condsCount.length
          ? `SELECT count(*)::int AS total FROM movies WHERE ${condsCount.join(" AND ")}`
          : "SELECT count(*)::int AS total FROM movies WHERE plot_embedding IS NOT NULL";
        const { rows: countRows } = await db.query(countSql, filterValues);
        const total = Number(countRows[0]?.total ?? 0);

        const sql = `SELECT ${SIMILARITY_SELECT}
          FROM movies
          WHERE ${whereSql}
          ORDER BY (1 - (plot_embedding <=> CAST($1 AS vector)) + ${KEYWORD_SQL} + ${POPULARITY_SQL}) DESC, id ASC
          LIMIT $${filterValues.length + 2} OFFSET $${filterValues.length + 3}`;
        const dataParams = [vec, ...filterValues, req.limit, skip];

        const { rows } = await db.query(sql, dataParams);
        return { movies: rows.map(toSemanticResult), total, usedFilters: condsData.length > 0 };
      };

      const strict = await run(true);
      const anyCategorical = Boolean(req.genre || req.directors || req.stars);
      const relaxed =
        anyCategorical && strict.movies.length === 0 ? await run(false) : undefined;
      const movies = relaxed ? relaxed.movies : strict.movies;
      const total = relaxed ? relaxed.total : strict.total;
      const usedFilters = relaxed ? relaxed.usedFilters : strict.usedFilters;

      const { exact_matches, message } = categorize(movies, usedFilters, "hybrid");
      logger.info(
        { len: movies.length, total, exact_matches, relaxed: Boolean(req.genre || req.directors || req.stars) && strict.movies.length === 0 && movies.length > 0, query: req.query.slice(0, 50) },
        "Hybrid search executed",
      );
      return { movies, total, exact_matches, message };
    } catch (err) {
      logger.error({ err }, "Hybrid search failed");
      throw err;
    }
  },

  /**
   * "More like this": nearest neighbours by plot-embedding similarity to a
   * given movie id. Excludes the movie itself; skips movies without a vector.
   */
  async similarMovies(db: Queryable, movieId: number, limit = 12): Promise<MovieResult[]> {
    // Plot-embedding similarity alone is noisy (e.g. Inception → random
    // dramas). Require sharing at least one genre token with the source
    // movie, then rank by embedding similarity — keeps results topical.
    const cols =
      "id, movie_name, release_year, original_language, rating, runtime, genre, metascore, plot, directors, stars, votes, gross, poster_url";
    const sql = `WITH src AS (SELECT id, genre, plot_embedding FROM movies WHERE id = $1)
      SELECT m.${cols.replaceAll(", ", ", m.")},
        1 - (m.plot_embedding <=> src.plot_embedding) AS similarity_score
      FROM movies m, src
      WHERE m.id <> src.id
        AND m.plot_embedding IS NOT NULL
        AND src.genre IS NOT NULL
        -- share at least one comma-separated genre token
        AND EXISTS (
          SELECT 1 FROM unnest(string_to_array(src.genre, ',')) g(genre)
          WHERE m.genre ILIKE '%' || trim(g.genre) || '%'
        )
      ORDER BY similarity_score DESC
      LIMIT $2`;
    const { rows } = await db.query(sql, [movieId, limit]);
    return rows.map(toSemanticResult);
  },
};