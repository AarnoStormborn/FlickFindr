/**
 * Record one catalogue sync in `catalog_sync` and print a short Markdown summary.
 *
 * The `movies` table carries no ingest timestamp, so "when was the catalogue last
 * updated?" had no answer in the data. Each weekly run writes a row here, and
 * `movies.added_at` (set by default for every new film) says which films a given
 * run added.
 *
 * Usage (from the weekly workflow):
 *   npm run sync:record -- --started 2026-12-21T04:17:00Z --trigger schedule
 *
 * Prints to stdout; the workflow appends it to the job summary.
 */

import "dotenv/config";
import { getPool, closePool } from "../src/db/pool.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const startedRaw = arg("started");
  const started = startedRaw ? new Date(startedRaw) : new Date();
  if (Number.isNaN(started.getTime())) throw new Error(`invalid --started: ${startedRaw}`);
  const trigger = arg("trigger") ?? "manual";
  const years = arg("years") ?? "";

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE added_at >= $1)::int AS added,
            count(*) FILTER (WHERE plot_embedding IS NULL)::int AS missing_embeddings,
            max(release_year)::int AS newest_year
       FROM movies`,
    [started.toISOString()],
  );
  const r = rows[0] as { total: number; added: number; missing_embeddings: number; newest_year: number | null };
  await pool.query(
    `INSERT INTO catalog_sync (started_at, trigger, years, films_total, films_added, missing_embeddings, newest_release_year)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [started.toISOString(), trigger, years, r.total, r.added, r.missing_embeddings, r.newest_year],
  );

  const last = await pool.query("SELECT max(ran_at) AS last FROM catalog_sync");
  console.log(
    [
      "### Catalogue sync",
      "",
      `| | |`,
      `|---|---|`,
      `| Trigger | ${trigger} |`,
      `| Years re-fetched | ${years || "n/a"} |`,
      `| Films in catalogue | ${r.total.toLocaleString("en-US")} |`,
      `| New films this run | ${r.added} |`,
      `| Missing embeddings | ${r.missing_embeddings} |`,
      `| Newest release year | ${r.newest_year ?? "n/a"} |`,
      `| Recorded at | ${new Date(last.rows[0].last).toISOString()} |`,
    ].join("\n"),
  );
  await closePool();
}

await main();
