-- Catalogue freshness: when each film arrived, and one row per weekly sync.
--
-- Apply in the Supabase SQL Editor, or via `DATABASE_URL=<...> npm run init:db`
-- (the application migration is the same and idempotent; the weekly refresh
-- workflow runs it first).

-- Existing rows stay NULL ("before tracking"); only films added from now on get a time.
alter table public.movies add column if not exists added_at timestamptz;
alter table public.movies alter column added_at set default now();

create table if not exists public.catalog_sync (
  id serial primary key,
  ran_at timestamptz not null default now(),
  started_at timestamptz not null,
  trigger text not null default 'manual',
  years text not null default '',
  films_total integer not null,
  films_added integer not null,
  missing_embeddings integer not null,
  newest_release_year integer
);

-- No policies: keeps the table out of the public API.
alter table public.catalog_sync enable row level security;
