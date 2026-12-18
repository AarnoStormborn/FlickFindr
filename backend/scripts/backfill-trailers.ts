/**
 * Backfill `movies.trailer_key` for films TMDB has not been asked about yet.
 *
 * This replaces the Pi's trailer job for new films. The API already fetches a
 * trailer on demand the first time a detail page opens; doing it ahead of time
 * for the week's new films means that first visitor does not wait on TMDB, and
 * `trailer_checked` coverage stays where `npm run check` expects it.
 *
 * Same contract as the API route: only a response from TMDB is recorded. A
 * network failure leaves `trailer_checked = false` so the film is retried next
 * run, never stored as "this film has no trailer".
 *
 * Usage:
 *   npm run backfill:trailers                 # every unchecked film
 *   npm run backfill:trailers -- --limit 500
 *   DATABASE_URL=<supabase> npm run backfill:trailers
 */

import "dotenv/config";
import { getPool, closePool } from "../src/db/pool.js";
import { logger } from "../src/logger.js";
import { getMovieVideos } from "../src/tmdb.js";

const CONSECUTIVE_FAILURE_LIMIT = 25;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const limit = Number(arg("limit") ?? 0);
  const concurrency = Number(arg("concurrency") ?? 6);
  const pool = getPool();

  // Most-voted first, so an interrupted run has covered the films people open.
  const { rows } = await pool.query(
    `SELECT id, tmdb_id FROM movies
      WHERE tmdb_id IS NOT NULL AND trailer_checked = false
      ORDER BY NULLIF(votes, '')::int DESC NULLS LAST, id ASC
      ${limit > 0 ? `LIMIT ${Math.floor(limit)}` : ""}`,
  );
  if (rows.length === 0) {
    logger.info("Nothing to do: every film has been checked for a trailer.");
    await closePool();
    return;
  }
  logger.info({ films: rows.length, concurrency }, "Checking films for trailers");

  const queue = rows.map((r) => ({ id: Number(r.id), tmdbId: Number(r.tmdb_id) }));
  let withTrailer = 0;
  let without = 0;
  let failed = 0;
  let consecutiveFailures = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const film = queue.shift();
      if (!film || consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT) return;
      const { ok, videos } = await getMovieVideos(film.tmdbId);
      if (!ok) {
        failed += 1;
        consecutiveFailures += 1;
        continue;
      }
      consecutiveFailures = 0;
      const first = videos[0];
      await pool.query(
        "UPDATE movies SET trailer_key = $1, trailer_source = $2, trailer_checked = true WHERE id = $3",
        [first?.key ?? null, first ? "tmdb" : null, film.id],
      );
      if (first) withTrailer += 1;
      else without += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));

  logger.info({ withTrailer, without, failed, remaining: queue.length }, "Trailer backfill finished");
  if (consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT) {
    logger.error("Too many consecutive TMDB failures; stopping (re-run to continue).");
    process.exitCode = 1;
  }
  await closePool();
}

await main();
