# Runbook

Rebuilding or repairing a FlickFindr database, and verifying it afterwards.

The production database (Supabase) was assembled by hand, in stages: the
catalogue first, then trailers, then embeddings, then the language column and its
backfill. Each step landed after features already shipped, and nothing told you
when a database was only half-built — a missing column or a 0.4% coverage figure
surfaced as a feature quietly not working. This runbook and `npm run check` are
the fix for that.

Applies to the local Docker database and to production. Every command is
idempotent, and every step can be re-run.

## 0. Point at the database you mean

```bash
# Local (docker compose up -d postgres)
cd backend && npm run check

# Production (Supabase) — the connection string lives in the repo-root .env
cd backend && DATABASE_URL="$(grep -E '^DATABASE_URL=' ../.env | cut -d= -f2-)" npm run check
```

**Always confirm the target before writing.** `npm run check` prints the host it
reached; a backfill pointed at the wrong database writes tens of thousands of
rows into it.

## Keeping it fresh: the weekly refresh

New releases arrive without anyone running anything. `.github/workflows/weekly-catalog-refresh.yml`
runs every Monday at 04:17 UTC (and on demand from the Actions tab) and does, in order:

1. `init:db` (idempotent schema), then `fetch:movies` for the current year (the previous
   year too in January). Re-fetching a whole year is deliberate: films cross the 50-vote
   threshold days or weeks after release, and ratings and votes move.
2. `backfill:keywords`, `embeddings:remote`, `backfill:trailers` and `backfill:providers`
   for films not yet processed. A film whose plot, title or genre changed has its vectors
   cleared by the fetch and is re-embedded here.
3. `check --strict`: the run fails, and GitHub emails you, if embeddings or languages have gaps.
4. `sync:record`: one row in `catalog_sync` per run, so "when was the catalogue last updated?"
   is `SELECT max(ran_at) FROM catalog_sync`. `movies.added_at` records when each new film
   arrived (NULL for films that predate the column).

A normal run takes about 3-8 minutes. Needs the `SUPABASE_DATABASE_URL` and `TMDB_API_KEY`
repository secrets. To catch up after an outage, run it by hand with `start_year` set back
(e.g. `2026`); every step resumes from the rows themselves, so a failed run is simply re-run.

The monthly `refresh-providers.yml` still refreshes provider data for the whole catalogue.

## 1. Verify (do this first, and again at the end)

```bash
npm run check -- --strict     # exit 0 only if nothing is missing
```

`npm run check` reports reachability, catalogue size, per-area coverage and the
resolved agent model; `--strict` turns any warning into a non-zero exit, which is
what makes it usable as a gate. It is a pure function (`src/services/health.ts`)
with its own tests, so the rules are not folklore.

The current production shape, as a sanity reference:

| Area | Expected |
|---|---|
| Catalogue | ~30,749 films |
| Embeddings | **100%** — a film without one cannot be found by plot search |
| Language | **100%** — a film without one is hidden by every language filter |
| Trailer *checked* | **100%** — TMDB was asked |
| Trailer *present* | **~81%** — the rest genuinely have no trailer; not a defect |

That last distinction matters: `trailer_checked` is the completeness signal.
`withTrailer` is expected to sit below it, and the checker never complains about
it.

## 2. Schema

```bash
DATABASE_URL=... npm run init:db
```

Idempotent: creates the extension, the table, and every column and index via
`ADD COLUMN IF NOT EXISTS`. This is also the migration path for an older
database — `check` names any column it finds missing and points here.

## 3. Catalogue

Either load the archived parquet (the normal route):

```bash
python tools/load-backend/load.py          # reads DATABASE_URL
```

or fetch from TMDB directly (`npm run fetch:movies`, resumable per year; it now writes
`release_year` and `original_language` itself), or load a CSV (`npm run ingest -- <file.csv>`).

## 4. Embeddings

```bash
npm run embeddings           # local transformers.js (all-MiniLM-L6-v2, 384-dim)
npm run embeddings:remote    # or via the hosted endpoint
```

Batch job over rows with a NULL `plot_embedding`. Required for all catalogue
rows.

## 5. Language

```bash
npm run backfill:languages              # sweep
npm run backfill:languages -- --fill    # then the per-film remainder
```

- Pages TMDB `/discover` by release year. Each request returns 20 films and each
  already carries `original_language`, so the catalogue costs **~3.3k requests
  rather than ~31k** per-film lookups.
- **Resumable per year**, and the checkpoint file is namespaced by database host.
  Without that, a second target reads the first one's "all years complete" file,
  writes nothing, and reports success.
- `--fill` handles films the sweep cannot reach (TMDB no longer returns them
  under those filters) one request each. Expect a few thousand.

## 6. Trailers

New films are covered by the weekly refresh (`npm run backfill:trailers`). The historical
archive was produced by `pi-ingest` (TMDB `/videos`, scored so sign-language
versions, Shorts and promo spots never win) and loaded with:

```bash
python tools/load-backend/load.py --trailers
```

The API also fetches a trailer **on demand** the first time a film's detail page
is opened, and caches it. A TMDB failure returns 503 and leaves
`trailer_checked=false` so it retries later — an outage must never be recorded as
a permanent "no trailer".

The Pi's monthly trailer timer is retired (the Pi is no longer available);
`pi-ingest/` is kept only as the record of how the archive was built.

## 7. Where to watch (providers)

```bash
npm run backfill:providers                  # 1000 films (the default sample)
npm run backfill:providers -- --limit 5000
npm run backfill:providers -- --all         # whole catalogue
```

- **Per-film work**: one request each (`/movie/{id}/watch/providers`). Unlike
  language, there is no bulk route and `/discover` carries no provider data.
- That single request returns **all 112 regions**, so serving India and the US
  costs no more than serving one. `WATCH_REGIONS` (default `IN,US`) decides which
  are stored.
- Roughly **1.8s per film** from this network, so 1,000 takes ~30 minutes and the
  full catalogue is **~15 hours** single-threaded. Raise `--limit` when you want
  more, and consider adding concurrency before attempting `--all`.
- **No checkpoint file**: `providers_checked` on the row is the checkpoint, so it
  is resumable and safe to interrupt. Failed lookups stay unchecked and are
  retried on the next run; the job stops after 10 consecutive failures rather
  than grinding against an outage.
- The API also fetches on demand the first time a film's detail page is opened,
  so anything the backfill has not reached still works.

## 7. Deploy

- **Render** (API) and **Vercel** (frontend) — branch pins and the reason for
  them are in [`workflow.md`](workflow.md); a `dev` push must never reach
  production.
- Secrets live in the provider's env, never in the repo: `DATABASE_URL`,
  `CORS_ORIGINS`, and a model key (`DEEPSEEK_API_KEY`, `GROQ_API_KEY`,
  `COMMAND_CODE_API_KEY`, …).

## Catalogue data quality: what is normal

A sweep of the whole catalogue (counts, nulls, ranges, duplicates, derived columns)
now passes clean on the structural things: no missing `tmdb_id`, no duplicate `tmdb_id`,
no ratings outside 0-10, no uncastable vote counts, no impossible years, no missing
embeddings or keyword vectors, no `providers_checked` row without a payload, and no
trailer marked checked without having been asked. Four things look anomalous and are
**not** bugs, recorded so nobody re-investigates them:

- **362 films run 1-10 minutes.** They are shorts, and real ones: Pixar's "Piper" (6),
  "Bao" (8), "For the Birds" (4), each with over a thousand votes. This is why
  "Short & Sweet" carries `minRuntime: 60` — 27 of them otherwise satisfy its filters.
- **52 name+year collisions** (three "Escape"s, two "Aladdin"s) are *different* films
  with different `tmdb_id`s and different ratings, not duplicate rows.
- **11 films have no genre, 22 have a one-line "plot"** ("not there yet", "A comedy
  show."), **47 have no runtime, 8 have no poster.** Checked against TMDB directly:
  the data is absent upstream, not dropped by the ingest. One exception was found and
  left alone as a one-row fix ("Hail, Sarajevo" is a Documentary on TMDB).
- **`xx` is a real language code** — TMDB's marker for films without dialogue — and is
  labelled "No dialogue" rather than being treated as unknown.

Re-run the sweep by querying for nulls and out-of-range values per column
(`information_schema` gives the columns; `assessCatalog` covers the coverage figures).

## Known sharp edges

- **TMDB caps `/discover` at 500 pages** (10k results) per query, which is why
  every sweep segments by year rather than paging the whole catalogue.
- **There is no bulk-by-id endpoint.** `/movie/summaries` 404s on a v3 key, so
  per-film work (trailers, `--fill`) really is one request per film.
- **Search pagination bounds a page's *size*, not its depth.** `MAX_PAGE_SIZE`
  (100) is the security-relevant limit — without it `limit=100000` returned the whole
  table in one response. Depth is deliberately uncapped: paging deep into a genre is
  legitimate, and because the ranked sort is computed per query anyway, a deep page
  costs about what the first one does (~40-100ms of sorting either way, measured at
  `skip` 0, 100, 5000, 20000 and 30700). `MAX_SKIP` (1,000,000) exists only so absurd
  offsets are a 400 instead of a huge `OFFSET`.
- **Language labels come from Intl, but TMDB is the authority — and Intl is wrong for
  a few codes.** `frontend/src/lib/languages.js` resolves names via
  `Intl.DisplayNames` and then *overrides* the codes where Intl disagrees with the data
  source. Auditing all 88 codes in the catalogue against TMDB's own
  `/configuration/languages` found ten differences, three of them user-visible: `xx`
  (TMDB's code for films with no dialogue) rendered as "XX", `sh` (Serbo-Croatian)
  rendered as "Serbian (Latin)", and `tl` (Tagalog) as "Filipino". To re-audit after a
  catalogue change, compare that endpoint against `SELECT DISTINCT original_language`
  — the other differences (Bangla/Bengali, Māori/Maori, Ossetic/Ossetian) are the same
  language under two names and need no fix.
- **Third-party ratings need `OMDB_API_KEY`.** The detail page's IMDb / Rotten
  Tomatoes / Metacritic scores come from OMDb (free tier: 1,000 requests/day,
  non-commercial, https://www.omdbapi.com/apikey.aspx). Without the key the endpoint
  answers `503 Third-party ratings are not configured on this server` and the UI stays
  invisible — deliberately distinct from "this film has no ratings", which is a 200
  with a null payload. Lookups are by `imdb_id` from TMDB's `/external_ids` (titles are
  ambiguous), and the 401 path is treated as transient: the row stays unchecked so it
  retries once the key or quota is sorted.
- **Box office (`gross`) is absent for most obscure films, and that is the data,
  not a bug.** Coverage is 43.7% overall, but **89.9%** of films with 1,000+ votes
  and **99.5%** of those with 10,000+. TMDB has no revenue for the long tail, so
  the detail page simply omits the row rather than showing "$0". Stored as exact
  dollars in a text column; the UI shortens it (`$40.1M`, `$2.9B`) via
  `frontend/src/lib/format.js`.
- **Runtime is now covered, and the gap is worth remembering.** Production had
  **0 of 30,749** runtimes: "Sort by Runtime" was sorting an empty column, card
  runtime badges never appeared, and an "under N minutes" filter matched nothing —
  with no warning anywhere, because cards simply omit a missing length. Now 30,700
  have a runtime and 30,748 are checked (TMDB has none for the last 47; they keep
  NULL and are marked checked, never 0, which would match an `under N minutes`
  filter). `npm run check --strict` reports no warnings against production.
  The 510 / 1.7% confusion earlier was the *dev* database: the tool read DB_* from
  `backend/.env`, found none, and defaulted to localhost. It now prefers
  `DATABASE_URL` — always pass it explicitly for production. Metascore is **not**
  recoverable (TMDB has no Metacritic data), so its badge and sort control were
  removed rather than left looking broken.
- **Re-running the runtime backfill** (new films, or a partial run):
  `cd tools/load-backend && DATABASE_URL=... .venv/bin/python backfill.py
  --concurrency 8`. It is resumable via `runtime_checked`, prints its target host,
  and aborts after 25 consecutive failures rather than grinding. Keep-alive
  session reuse is what makes it fast (13 films/s vs 1.1); a fresh handshake per
  request is what makes a lossy path look like a rate limit. If it ever reports
  nothing but failures, the signature is a *successful TLS handshake* followed by
  `Connection reset by peer` (`curl` code 000) with a 1472-byte ping dropped and
  1400 passing — an MTU black hole behind a tunnel, not a bad key. Run it from the
  Pi instead.
- **Mood rows are filters, not vibes.** Semantic mood queries do not work yet:
  the embedding model has no popularity prior, so plot-similar but obscure films
  outrank well-known ones ("a young wizard at a magic school" put two films with
  61 and 861 votes above Harry Potter). Define moods in `frontend/src/data/moods.js`
  with filters until Search relevance lands.
- **The agent's filters are re-validated before use.** `/search/hybrid` merges the
  model's interpretation into the caller's request, and those fields go to the query
  builder directly, so `mergeAgentParse` runs the merge back through
  `HybridSearchRequestSchema`: a hallucinated `min_rating: 99` would otherwise reach
  SQL and silently return an empty page. On rejection the caller's own request is used
  (an unfiltered search beats an empty one) and the reason is logged. Precedence is
  unchanged and worth knowing: the agent's filters win over the request's, while the
  query text and page window always come from the caller.
- **The parse cache is keyed on "the model answered", not on "the answer differs".**
  An unchanged reply can still carry filters the model extracted, and the prompt now
  asks it to preserve the user's wording (30 of 38 eval rewrites come back identical),
  so caching only changed queries meant those searches re-called the model on every
  repeat — spending budget and a second of latency for an answer already known.
  Failures are still not cached, so a transient outage is not remembered for the TTL.
  Cache hits are free in both senses: no budget unit and no model call.
- **The model budget is a spend guard, and it is in-memory.** `AGENT_DAILY_BUDGET`
  (default 300) caps model-backed requests per **UTC** day, shared across all clients,
  because per-IP limits cannot bound a bill — every plot search calls the model once.
  `GET /` and `npm run check` report `used`/`remaining`/`resetsAt`. Two behaviours to
  know when it is exhausted: chat answers **429** (a turn needs several model calls),
  while plot search keeps working with the **unrewritten** query. The counter lives in
  memory: on a single instance a restart resets it, and if the service is ever scaled
  to several instances each gets its own budget — it is an abuse guard, not accounting.
- **Account sync is local-first, revisioned snapshots, not a live collaborative document.** The first sign-in merges guest lists (movies union by id), search history (deduped by URL params, newest 25) and transcript (deduped, last 40) into one `user_sync_data` row. Each device caches locally, pushes mutations, and polls for a newer revision every 30s. Signed-in data is namespaced in localStorage by user id; sign-out clears the visible account cache and restores the guest cache, so changing accounts cannot expose the previous user's lists. V1 resolves simultaneous cross-device edits by last write wins; there is no operation log / tombstone model yet, so a truly simultaneous delete-vs-edit is the remaining sync edge.
- **Before enabling accounts in a deployment, configure both sides.** Supabase magic-link redirects must allow the production `/account` URL and `http://localhost:5173/account`; frontend `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY`, backend `SUPABASE_URL` + `SUPABASE_ANON_KEY`. The anon key is public, the `service_role` key must never be in the browser. Apply the idempotent DB migration (`npm run init:db`; if the local pooler cannot connect, Actions → Migrate Supabase schema with explicit confirmation). `GET /` reports whether the backend is configured; `/account` shows a clear disabled state if the browser is not.
- **Plot search depends on the agent, and the rewrite is part of ranking.**
  `/search/semantic` and `/search/hybrid` run the query through the LLM parser and
  embed the *interpreted* query, not the user's words (falling back to the raw
  query when the agent is disabled or fails). The prompt is load-bearing: when it
  asked for a short "theme", it deleted the details that make a film findable ("a
  **Paris bridge**") and scored worse than embedding the raw query at every weight.
  It now requires concrete detail and rewards expanding references. When debugging
  relevance, check what was embedded: `npm run eval:relevance -- --via-agent
  --verbose` prints it, and rewrites are cached at
  `/tmp/flickfindr-agent-rewrites.json`. Delete that file to see fresh rewrites —
  otherwise you are re-scoring old text.
- **The embedded document is TMDB's marketing blurb, which withholds the premise
  — hence two vectors.** Plot vectors come from the overview alone: The Sixth
  Sense's never says the boy sees dead people, Titanic's never says "iceberg".
  `keywords_embedding` (title + genres + TMDB keywords, weight
  `SEMANTIC_KEYWORD_WEIGHT`, default 0.5) is searched alongside `plot_embedding`
  and its cosine is *added*, never blended into the plot document. Ranking by each
  vector separately is how to check the mechanism: for "that film about the ship
  hitting an iceberg", Titanic is 370th by plot and 13th by keywords. If you change
  what either vector contains, `npm run embeddings` re-embeds locally;
  `npm run embeddings:remote -- --all` does production, and re-embedding is ~7
  minutes per vector locally.
- **"Failure is not empty" has a sharp edge: a 404 *is* an answer.** The TMDB client
  now reports the HTTP status alongside the payload, so a film TMDB says does not
  exist is recorded as checked-with-nothing (`providers = []`, empty keywords) rather
  than retried forever, while a network failure still leaves the row unchecked for a
  later run. Two deleted films had been sitting permanently pending — confirmed by
  hand as `404 The resource you requested could not be found` — and were re-fetched on
  every refresh for nothing. The distinction is why `TmdbResponse.status` exists; do
  not collapse it back into "null means no".
- **Keywords come from `npm run backfill:keywords`** (one TMDB
  `/movie/{id}/keywords` call per film, resumable via `keywords_checked`, ordered
  most-voted-first). 26,130 of 30,712 films have them. `tmdbGet` retries only when
  a caller asks (`attempts`), so request-time paths keep their single-shot
  behaviour while batch jobs retry: without that, one connection reset was recorded
  as "TMDB has no keywords for this film" — 13 of the first 20 films failed.
- **Embedding configuration is explicit, and pooling is not cosmetic.** The model
  (`EMBEDDING_MODEL`, default `Xenova/all-MiniLM-L6-v2`), its query/passage prefixes
  and its pooling (`EMBEDDING_POOLING`, mean for MiniLM, cls for BGE) all come from
  the environment so a candidate can be A/B tested. Two traps: the dimension must
  stay 384, or both `vector(384)` columns and every row need changing; and using the
  wrong pooling for a model quietly degrades every result, which makes a comparison
  measure the mistake instead of the model. Prefixes are applied by role —
  `generateEmbedding` is the query path, `batchGenerateEmbeddings` is the document
  path — so swapping them silently degrades search.
- **Ranking relevance is measured, not eyeballed.** `npm run eval:relevance` scores
  plot search against `scripts/relevance-queries.ts` (hits@10, MRR, plus mean votes
  and distinct top-1s to catch a ranker that has stopped reading the query). Run it
  before and after touching ranking or retrieval. The vote weight is
  `SEMANTIC_VOTE_WEIGHT` (default 0.12); above ~0.2 the long-tail guards in the
  fixture start to fail, which is what they are there for. The fixture also holds
  five colloquial queries ("the spinning top dream movie") because those are the
  case that justifies the agent call at all, and they must not regress.
- **Ranked queries must break ties by `id`.** Without a tiebreaker, `OFFSET`
  paging on a tied sort repeats some rows and silently skips others.
- **Sorting by rating means the vote-weighted score, not the raw column**
  (`src/services/rating.ts`, m = 1000). Raw `rating` let ~100-vote films top every
  browse list. Expect `/flicks`, `/search/structural` and `/flicks/filter` to agree
  on the order, and results to carry `weighted_rating`. Raising `m` makes the
  ranking more mainstream, lowering it lets more obscure films rise; the value is
  kept equal to the frontend's `BEST_OF_MIN_VOTES`.
- **Do not add a keep-alive pinger for Render.** A 24/7 ping consumes ~744 of
  the 750 free instance-hours and exhausting it suspends every free service until
  the cycle resets; cold starts are covered in the UI instead.
- **Tests must not load `backend/.env`** (provider keys are skipped when
  `NODE_ENV=test`); otherwise the suite calls live LLM APIs.
