-- Run this file once in Supabase SQL Editor before deploying the Worker.
create extension if not exists pgcrypto;

create table if not exists public.app_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.app_users add column if not exists enabled boolean not null default true;
alter table public.app_users drop column if exists role;
-- Preserve existing accounts when migrating from the earlier allow-list design.
insert into public.app_users (user_id, enabled)
select id, true from auth.users
on conflict (user_id) do nothing;

create table if not exists public.books (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  author text,
  cover_url text,
  source_domain text not null,
  source_index_url text not null,
  last_read_external_id text not null default '',
  last_read_number integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.books add column if not exists author text;
alter table public.books add column if not exists cover_url text;

create table if not exists public.chapters (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  external_id text not null,
  chapter_number integer,
  title text not null,
  source_url text not null,
  source_text text,
  translated_text text,
  translation_draft text,
  translation_chunk_draft text,
  translation_raw_draft text,
  translation_repair_attempts integer not null default 0,
  translation_cursor integer not null default 0,
  translation_title text,
  translation_progress integer not null default 0 check (translation_progress between 0 and 100),
  translation_error text,
  translation_status text not null default 'idle' check (translation_status in ('idle', 'queued', 'translating', 'ready', 'failed')),
  content_hash text,
  created_at timestamptz not null default now(),
  unique (book_id, external_id)
);
alter table public.chapters alter column translation_status set default 'idle';
alter table public.chapters drop constraint if exists chapters_translation_status_check;
alter table public.chapters add constraint chapters_translation_status_check check (translation_status in ('idle', 'queued', 'translating', 'ready', 'failed'));
alter table public.chapters add column if not exists translation_draft text;
alter table public.chapters add column if not exists translation_chunk_draft text;
alter table public.chapters add column if not exists translation_raw_draft text;
alter table public.chapters add column if not exists translation_repair_attempts integer not null default 0;
alter table public.chapters add column if not exists translation_cursor integer not null default 0;
alter table public.chapters add column if not exists translation_title text;
alter table public.chapters add column if not exists translation_progress integer not null default 0;
alter table public.chapters add column if not exists translation_error text;

-- A deliberately skinny Realtime payload. Publishing chapters directly would
-- broadcast source_text and large drafts again on every checkpoint. This
-- mirror is maintained by a database trigger, so the Worker makes no extra
-- request and readers only receive status/progress/error metadata over WS.
create table if not exists public.translation_signals (
  chapter_id uuid primary key references public.chapters(id) on delete cascade,
  book_id uuid not null references public.books(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  translation_status text not null check (translation_status in ('idle', 'queued', 'translating', 'ready', 'failed')),
  translation_progress integer not null default 0 check (translation_progress between 0 and 100),
  translation_error text,
  updated_at timestamptz not null default now()
);
create index if not exists translation_signals_book_idx on public.translation_signals (book_id, updated_at desc);

create or replace function public.sync_translation_signal()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.translation_signals (chapter_id, book_id, owner_id, title, translation_status, translation_progress, translation_error, updated_at)
  select new.id, new.book_id, book.owner_id, new.title, new.translation_status, new.translation_progress, new.translation_error, now()
  from public.books as book
  where book.id = new.book_id
  on conflict (chapter_id) do update set
    title = excluded.title,
    translation_status = excluded.translation_status,
    translation_progress = excluded.translation_progress,
    translation_error = excluded.translation_error,
    updated_at = excluded.updated_at;
  return new;
end;
$$;
drop trigger if exists sync_translation_signal_after_change on public.chapters;
create trigger sync_translation_signal_after_change
after insert or update of title, translation_status, translation_progress, translation_error on public.chapters
for each row execute function public.sync_translation_signal();

insert into public.translation_signals (chapter_id, book_id, owner_id, title, translation_status, translation_progress, translation_error, updated_at)
select chapter.id, chapter.book_id, book.owner_id, chapter.title, chapter.translation_status, chapter.translation_progress, chapter.translation_error, now()
from public.chapters as chapter join public.books as book on book.id = chapter.book_id
on conflict (chapter_id) do update set
  title = excluded.title,
  translation_status = excluded.translation_status,
  translation_progress = excluded.translation_progress,
  translation_error = excluded.translation_error,
  updated_at = excluded.updated_at;

-- Small, replaceable translation memory. This intentionally holds terms only;
-- chapter prose remains solely in chapters.translated_text and is never copied.
create table if not exists public.translation_memory_terms (
  book_id uuid not null references public.books(id) on delete cascade,
  source_term text not null check (char_length(source_term) between 2 and 16),
  translated_term text not null check (char_length(translated_term) between 2 and 60),
  confidence smallint not null default 50 check (confidence between 0 and 100),
  locked boolean not null default false,
  seen_count integer not null default 1 check (seen_count > 0),
  source_chapter_id uuid references public.chapters(id) on delete set null,
  last_used_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '45 days',
  created_at timestamptz not null default now(),
  primary key (book_id, source_term)
);
alter table public.translation_memory_terms add column if not exists kind text not null default 'term';
alter table public.translation_memory_terms drop constraint if exists translation_memory_terms_kind_check;
alter table public.translation_memory_terms add constraint translation_memory_terms_kind_check check (kind in ('person', 'place', 'faction', 'technique', 'artifact', 'realm', 'term'));
create index if not exists translation_memory_terms_book_canon_idx on public.translation_memory_terms (book_id, locked desc, kind, seen_count desc, last_used_at desc);

create table if not exists public.crawl_jobs (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  requested_by uuid references auth.users(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  source text not null default 'manual' check (source in ('manual', 'schedule')),
  kind text not null default 'prefetch' check (kind in ('import', 'prefetch', 'backfill')),
  start_url text,
  max_chapters integer not null default 3 check (max_chapters between 1 and 3),
  attempts integer not null default 0,
  chapters_added integer not null default 0 check (chapters_added >= 0),
  next_run_at timestamptz not null default now(),
  locked_at timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  error_message text
);
alter table public.crawl_jobs add column if not exists kind text not null default 'prefetch';
alter table public.crawl_jobs drop constraint if exists crawl_jobs_kind_check;
alter table public.crawl_jobs add constraint crawl_jobs_kind_check check (kind in ('import', 'prefetch', 'backfill'));
alter table public.crawl_jobs add column if not exists start_url text;
alter table public.crawl_jobs add column if not exists max_chapters integer not null default 3 check (max_chapters between 1 and 3);
alter table public.crawl_jobs add column if not exists attempts integer not null default 0;
alter table public.crawl_jobs add column if not exists chapters_added integer not null default 0 check (chapters_added >= 0);
alter table public.crawl_jobs add column if not exists next_run_at timestamptz not null default now();
alter table public.crawl_jobs add column if not exists locked_at timestamptz;
create unique index if not exists one_active_crawl_job_per_book on public.crawl_jobs (book_id) where status in ('queued', 'running');

-- Save a crawl batch and its inserted-chapter count atomically. Duplicate
-- source pages are ignored by the unique (book_id, external_id) constraint.
create or replace function public.save_crawl_chapters(p_job_id uuid, p_book_id uuid, p_chapters jsonb)
returns integer language plpgsql security definer set search_path = public as $$
declare inserted_count integer;
begin
  insert into public.chapters (book_id, external_id, chapter_number, title, source_url, source_text, content_hash, translation_status)
  select
    p_book_id,
    item->>'external_id',
    nullif(item->>'chapter_number', '')::integer,
    item->>'title',
    item->>'source_url',
    item->>'source_text',
    item->>'content_hash',
    'idle'
  from jsonb_array_elements(coalesce(p_chapters, '[]'::jsonb)) as entries(item)
  on conflict (book_id, external_id) do nothing;
  get diagnostics inserted_count = row_count;

  update public.crawl_jobs
  set chapters_added = chapters_added + inserted_count
  where id = p_job_id and book_id = p_book_id;
  if not found then raise exception 'Crawl job not found for book'; end if;
  return inserted_count;
end;
$$;
revoke all on function public.save_crawl_chapters(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_crawl_chapters(uuid, uuid, jsonb) to service_role;

create table if not exists public.translation_jobs (
  id uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references public.chapters(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts integer not null default 0,
  next_run_at timestamptz not null default now(),
  locked_at timestamptz,
  error_message text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table public.translation_jobs add column if not exists locked_at timestamptz;
alter table public.translation_jobs add column if not exists priority integer not null default 0;
alter table public.translation_jobs drop constraint if exists translation_jobs_status_check;
alter table public.translation_jobs add constraint translation_jobs_status_check check (status in ('queued', 'running', 'done', 'failed', 'cancelled'));
create unique index if not exists one_active_translation_job_per_chapter on public.translation_jobs (chapter_id) where status in ('queued', 'running');

-- Each source slice is independently committed. If a Worker disappears after
-- the provider responded, the next attempt reuses this row instead of paying
-- to translate already completed prose again.
create table if not exists public.translation_chunks (
  id uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references public.chapters(id) on delete cascade,
  source_start integer not null check (source_start >= 0),
  source_end integer not null check (source_end > source_start),
  source_hash text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  claim_token uuid,
  translated_text text,
  translated_title text,
  draft_text text,
  next_run_at timestamptz not null default now(),
  locked_at timestamptz,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (chapter_id, source_start, source_hash)
);
create index if not exists translation_chunks_chapter_idx on public.translation_chunks (chapter_id, source_start);
create index if not exists translation_chunks_recovery_idx on public.translation_chunks (status, locked_at) where status = 'running';
alter table public.translation_chunks enable row level security;

-- Cron, reader wake and checkpoint relay can overlap. Keep one upstream AI
-- stream per owner, with an expiry if Cloudflare ends detached work abruptly.
create table if not exists public.translation_worker_leases (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  locked_until timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.translation_worker_leases enable row level security;

-- Crawling never implies translation. Correct legacy rows that were labelled
-- queued before an actual translation job existed.
update public.chapters as chapter
set translation_status = 'idle'
where chapter.translation_status = 'queued'
  and not exists (
    select 1 from public.translation_jobs as job
    where job.chapter_id = chapter.id and job.status in ('queued', 'running')
  );

-- These are claim/read paths used repeatedly by the Worker and reader. They
-- keep the private reader responsive as its local library grows, without
-- changing data or triggering any translation work.
create index if not exists chapters_book_number_idx on public.chapters (book_id, chapter_number);
create index if not exists translation_jobs_claim_idx on public.translation_jobs (status, next_run_at, priority desc, created_at);
create index if not exists crawl_jobs_claim_idx on public.crawl_jobs (status, next_run_at, created_at);

create table if not exists public.app_settings (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  ai_model text,
  daily_request_limit integer not null default 12 check (daily_request_limit >= 1),
  daily_input_char_limit integer not null default 120000 check (daily_input_char_limit between 1000 and 5000000),
  translations_per_cron integer not null default 1 check (translations_per_cron between 1 and 5),
  translation_mode text not null default 'window' check (translation_mode in ('window', 'continuous')),
  prefetch_chapters integer not null default 2 check (prefetch_chapters between 1 and 5),
  updated_at timestamptz not null default now()
);

-- Existing installations created before the daily-budget controls need these
-- fields too. Keep this migration re-runnable from the Supabase SQL editor.
alter table public.app_settings add column if not exists daily_request_limit integer not null default 12;
alter table public.app_settings add column if not exists daily_input_char_limit integer not null default 120000;
alter table public.app_settings add column if not exists translations_per_cron integer not null default 1;
alter table public.app_settings add column if not exists translation_mode text not null default 'window';
alter table public.app_settings add column if not exists prefetch_chapters integer not null default 2;
alter table public.app_settings drop constraint if exists app_settings_translations_per_cron_check;
do $$ begin
  alter table public.app_settings add constraint app_settings_daily_request_limit_check check (daily_request_limit >= 1);
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_translation_mode_check check (translation_mode in ('window', 'continuous'));
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_prefetch_chapters_check check (prefetch_chapters between 1 and 5);
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_translations_per_cron_check check (translations_per_cron between 1 and 5);
exception when duplicate_object then null;
end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_daily_input_char_limit_check check (daily_input_char_limit between 1000 and 5000000);
exception when duplicate_object then null;
end $$;

create table if not exists public.provider_models (
  id text primary key,
  refreshed_at timestamptz not null default now()
);

-- Per-user provider credentials are ciphertext only. Encryption/decryption
-- happens exclusively inside the Cloudflare Worker.
create table if not exists public.ai_provider_vaults (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  priority integer not null check (priority between 1 and 3),
  base_url text not null,
  model text not null,
  api_key_ciphertext text not null,
  api_key_iv text not null,
  enabled boolean not null default true,
  last_error text,
  updated_at timestamptz not null default now(),
  unique (owner_id, priority)
);

-- Immutable safety ledger: a Worker must reserve budget before it can call AI.
-- The hard limits here are deliberately conservative for a single personal reader.
create table if not exists public.ai_daily_usage (
  owner_id uuid not null references auth.users(id) on delete cascade,
  usage_date date not null default (timezone('Asia/Ho_Chi_Minh', now()))::date,
  request_count integer not null default 0 check (request_count >= 0),
  input_chars integer not null default 0 check (input_chars >= 0),
  prompt_tokens integer not null default 0 check (prompt_tokens >= 0),
  completion_tokens integer not null default 0 check (completion_tokens >= 0),
  total_tokens integer not null default 0 check (total_tokens >= 0),
  token_usage_request_count integer not null default 0 check (token_usage_request_count >= 0),
  created_at timestamptz not null default now(),
  primary key (owner_id, usage_date)
);
alter table public.ai_daily_usage alter column usage_date set default (timezone('Asia/Ho_Chi_Minh', now()))::date;
alter table public.ai_daily_usage add column if not exists prompt_tokens integer not null default 0;
alter table public.ai_daily_usage add column if not exists completion_tokens integer not null default 0;
alter table public.ai_daily_usage add column if not exists total_tokens integer not null default 0;
alter table public.ai_daily_usage add column if not exists token_usage_request_count integer not null default 0;

alter table public.books enable row level security;
alter table public.chapters enable row level security;
alter table public.crawl_jobs enable row level security;
alter table public.translation_jobs enable row level security;
alter table public.translation_chunks enable row level security;
alter table public.app_settings enable row level security;
alter table public.app_users enable row level security;
alter table public.provider_models enable row level security;
alter table public.ai_provider_vaults enable row level security;
alter table public.ai_daily_usage enable row level security;
alter table public.translation_memory_terms enable row level security;
alter table public.translation_signals enable row level security;

drop policy if exists "Owners read their books" on public.books;
drop policy if exists "Users manage their books" on public.books;
create policy "Users manage their books" on public.books for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
drop policy if exists "Owners read their chapters" on public.chapters;
create policy "Users read their chapters" on public.chapters for select using (exists (select 1 from public.books where books.id = chapters.book_id and books.owner_id = auth.uid()));
drop policy if exists "Owners read their jobs" on public.crawl_jobs;
drop policy if exists "Users create and read their crawl jobs" on public.crawl_jobs;
drop policy if exists "Users queue their crawl jobs" on public.crawl_jobs;
create policy "Users create and read their crawl jobs" on public.crawl_jobs for select using (exists (select 1 from public.books where books.id = crawl_jobs.book_id and books.owner_id = auth.uid()));
create policy "Users queue their crawl jobs" on public.crawl_jobs for insert with check (requested_by = auth.uid() and exists (select 1 from public.books where books.id = crawl_jobs.book_id and books.owner_id = auth.uid()));
drop policy if exists "Owners read their translation jobs" on public.translation_jobs;
drop policy if exists "Users read their translation jobs" on public.translation_jobs;
drop policy if exists "Users queue their translation jobs" on public.translation_jobs;
create policy "Users read their translation jobs" on public.translation_jobs for select using (exists (select 1 from public.chapters join public.books on books.id = chapters.book_id where chapters.id = translation_jobs.chapter_id and books.owner_id = auth.uid()));
create policy "Users queue their translation jobs" on public.translation_jobs for insert with check (exists (select 1 from public.chapters join public.books on books.id = chapters.book_id where chapters.id = translation_jobs.chapter_id and books.owner_id = auth.uid()));
drop policy if exists "Users read their translation chunks" on public.translation_chunks;
create policy "Users read their translation chunks" on public.translation_chunks for select using (exists (select 1 from public.chapters join public.books on books.id = chapters.book_id where chapters.id = translation_chunks.chapter_id and books.owner_id = auth.uid()));
drop policy if exists "Owners read their settings" on public.app_settings;
create policy "Users manage their settings" on public.app_settings for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
drop policy if exists "Users read their own role" on public.app_users;
drop policy if exists "Users read their own access" on public.app_users;
create policy "Users read their own access" on public.app_users for select using (auth.uid() = user_id and enabled = true);
drop policy if exists "Enabled users read cached models" on public.provider_models;
drop policy if exists "Authenticated users read cached models" on public.provider_models;
-- Model IDs are non-sensitive; provider credentials never leave the Worker.
create policy "Authenticated users read cached models" on public.provider_models for select to authenticated using (true);
drop policy if exists "Users read provider vault metadata" on public.ai_provider_vaults;
create policy "Users read provider vault metadata" on public.ai_provider_vaults for select using (auth.uid() = owner_id);
drop policy if exists "Users read their AI usage" on public.ai_daily_usage;
create policy "Users read their AI usage" on public.ai_daily_usage for select using (auth.uid() = owner_id);
drop policy if exists "Users read their translation memory" on public.translation_memory_terms;
create policy "Users read their translation memory" on public.translation_memory_terms for select using (exists (select 1 from public.books where books.id = translation_memory_terms.book_id and books.owner_id = auth.uid()));
drop policy if exists "Users read their translation signals" on public.translation_signals;
create policy "Users read their translation signals" on public.translation_signals for select using (auth.uid() = owner_id);

-- Realtime is the primary reader transport; HTTP polling remains a slow
-- fallback whenever a client cannot establish this channel.
do $$ begin
  alter publication supabase_realtime add table public.translation_signals;
exception when duplicate_object then null;
end $$;

create or replace function public.claim_crawl_job()
returns setof public.crawl_jobs language plpgsql security definer set search_path = public as $$
declare claimed public.crawl_jobs;
begin
  update public.crawl_jobs set status = 'queued', locked_at = null
  where status = 'running' and locked_at < now() - interval '20 minutes';
  select * into claimed from public.crawl_jobs
  where status = 'queued' and next_run_at <= now()
  order by created_at for update skip locked limit 1;
  if found then
    update public.crawl_jobs set status = 'running', locked_at = now(), attempts = attempts + 1 where id = claimed.id returning * into claimed;
    return next claimed;
  end if;
end;
$$;

create or replace function public.claim_translation_job()
returns setof public.translation_jobs language plpgsql security definer set search_path = public as $$
declare
  claimed public.translation_jobs;
  candidate_owner uuid;
  leased_owner uuid;
begin
  -- A terminated Worker may have already spent an upstream streaming request.
  -- Preserve its chapter checkpoint and require a deliberate user retry rather
  -- than reclaiming it and accidentally replaying the same request.
  update public.translation_jobs
  set status = 'failed',
      finished_at = now(),
      locked_at = null,
      error_message = 'Lượt dịch bị ngắt giữa chừng; checkpoint đã được giữ. Hãy bấm thử lại khi sẵn sàng.'
  where status = 'running' and locked_at < now() - interval '3 minutes';
  select * into claimed from public.translation_jobs
  where status = 'queued' and next_run_at <= now()
  order by priority desc, created_at for update skip locked limit 1;
  if not found then return; end if;

  select book.owner_id into candidate_owner
  from public.chapters as chapter join public.books as book on book.id = chapter.book_id
  where chapter.id = claimed.chapter_id;
  if candidate_owner is null then return; end if;

  -- Covers jobs that began before the lease table existed and avoids a second
  -- stream while a healthy checkpoint is already running.
  if exists (
    select 1
    from public.translation_jobs as active
    join public.chapters as active_chapter on active_chapter.id = active.chapter_id
    join public.books as active_book on active_book.id = active_chapter.book_id
    where active.status = 'running'
      and active_book.owner_id = candidate_owner
      and active.locked_at >= now() - interval '3 minutes'
  ) then return; end if;

  insert into public.translation_worker_leases as lease (owner_id, locked_until, updated_at)
  values (candidate_owner, now() + interval '90 seconds', now())
  on conflict (owner_id) do update
  set locked_until = excluded.locked_until, updated_at = excluded.updated_at
  where lease.locked_until < now()
  returning owner_id into leased_owner;
  if leased_owner is null then return; end if;

  update public.translation_jobs
  set status = 'running', locked_at = now(), attempts = attempts + 1
  where id = claimed.id
  returning * into claimed;
  return next claimed;
end;
$$;

create or replace function public.release_translation_worker_lease(p_job_id uuid)
returns void language sql security definer set search_path = public as $$
  delete from public.translation_worker_leases as lease
  using public.translation_jobs as job
  join public.chapters as chapter on chapter.id = job.chapter_id
  join public.books as book on book.id = chapter.book_id
  where job.id = p_job_id and lease.owner_id = book.owner_id;
$$;
revoke all on function public.release_translation_worker_lease(uuid) from public, anon, authenticated;
grant execute on function public.release_translation_worker_lease(uuid) to service_role;

-- A chapter is only "queued" while there is an active job that can claim it.
-- This repairs legacy/cancelled jobs without creating work or touching drafts.
create or replace function public.reconcile_translation_states()
returns void language sql security definer set search_path = public as $$
  update public.chapters as chapter
  set translation_status = 'idle',
      translation_progress = 0,
      translation_error = null
  where chapter.translation_status = 'queued'
    and chapter.translated_text is null
    and not exists (
      select 1
      from public.translation_jobs as job
      where job.chapter_id = chapter.id
        and job.status in ('queued', 'running')
    );

  update public.chapters as chapter
  set translation_status = 'failed',
      translation_error = coalesce(
        (
          select job.error_message
          from public.translation_jobs as job
          where job.chapter_id = chapter.id
            and job.status in ('failed', 'cancelled')
          order by job.created_at desc
          limit 1
        ),
        'Lượt dịch đã dừng. Bấm khôi phục checkpoint để tiếp tục phần còn lại.'
      )
  where chapter.translation_status = 'translating'
    and chapter.translated_text is null
    and not exists (
      select 1
      from public.translation_jobs as job
      where job.chapter_id = chapter.id
        and job.status in ('queued', 'running')
    )
    and exists (
      select 1
      from public.translation_jobs as job
      where job.chapter_id = chapter.id
        and job.status in ('failed', 'cancelled')
    );
$$;

drop function if exists public.reserve_ai_budget(uuid, integer);
create or replace function public.reserve_ai_budget(p_owner_id uuid, p_input_chars integer, p_request_limit integer, p_char_limit integer, p_chapter_limit integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare reserved boolean := false;
begin
  -- Absolute ceilings remain even if a Worker variable is set incorrectly.
  if p_input_chars < 1 or p_input_chars > least(greatest(p_chapter_limit, 1), 100000) then return false; end if;
  if p_request_limit < 1 or p_char_limit < p_input_chars or p_char_limit > 5000000 then return false; end if;
  insert into public.ai_daily_usage as usage (owner_id, usage_date, request_count, input_chars)
  values (p_owner_id, timezone('Asia/Ho_Chi_Minh', now())::date, 1, p_input_chars)
  on conflict (owner_id, usage_date) do update
    set request_count = usage.request_count + 1,
        input_chars = usage.input_chars + p_input_chars
    where usage.request_count < p_request_limit and usage.input_chars + p_input_chars <= p_char_limit
  returning true into reserved;
  return coalesce(reserved, false);
end;
$$;

revoke all on function public.claim_crawl_job() from public, anon, authenticated;
revoke all on function public.claim_translation_job() from public, anon, authenticated;
revoke all on function public.reserve_ai_budget(uuid, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_crawl_job() to service_role;
grant execute on function public.claim_translation_job() to service_role;
grant execute on function public.reserve_ai_budget(uuid, integer, integer, integer, integer) to service_role;

-- Token usage is reported after a provider stream completes. It is accounting
-- only: the character/request reservation above stays the pre-call safety
-- guard because actual usage cannot be known before making the request.
create or replace function public.record_ai_token_usage(p_owner_id uuid, p_prompt_tokens integer, p_completion_tokens integer, p_total_tokens integer)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_prompt_tokens < 0 or p_completion_tokens < 0 or p_total_tokens < 0 then
    raise exception 'Token counts cannot be negative';
  end if;
  insert into public.ai_daily_usage as usage (owner_id, usage_date, prompt_tokens, completion_tokens, total_tokens, token_usage_request_count)
  values (p_owner_id, timezone('Asia/Ho_Chi_Minh', now())::date, p_prompt_tokens, p_completion_tokens, p_total_tokens, 1)
  on conflict (owner_id, usage_date) do update
    set prompt_tokens = usage.prompt_tokens + excluded.prompt_tokens,
        completion_tokens = usage.completion_tokens + excluded.completion_tokens,
        total_tokens = usage.total_tokens + excluded.total_tokens,
        token_usage_request_count = usage.token_usage_request_count + 1;
end;
$$;
revoke all on function public.record_ai_token_usage(uuid, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.record_ai_token_usage(uuid, integer, integer, integer) to service_role;

-- Cache hygiene: ephemeral candidates expire after 45 days; a long serial
-- needs room for characters who disappear for dozens of chapters, so retain a
-- compact 600-term working glossary. Locked future canon terms are never
-- removed by this cleanup.
create or replace function public.prune_translation_memory(p_book_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.translation_memory_terms
  where book_id = p_book_id and not locked and expires_at < now();

  delete from public.translation_memory_terms
  where (book_id, source_term) in (
    select book_id, source_term
    from public.translation_memory_terms
    where book_id = p_book_id and not locked
    order by
      case kind when 'term' then 1 else 0 end asc,
      last_used_at asc
    limit greatest((select count(*) from public.translation_memory_terms where book_id = p_book_id) - 600, 0)
  );
end;
$$;
revoke all on function public.prune_translation_memory(uuid) from public, anon, authenticated;
grant execute on function public.prune_translation_memory(uuid) to service_role;

create or replace function public.touch_translation_memory(p_book_id uuid, p_terms text[])
returns void language sql security definer set search_path = public as $$
  update public.translation_memory_terms
  set seen_count = seen_count + 1,
      -- A recurring named entity has now demonstrated it is stable canon. Do
      -- not lock one-off terms: they remain an expiring cache entry instead.
      locked = locked or (kind <> 'term' and seen_count + 1 >= 4),
      last_used_at = now(),
      expires_at = now() + interval '45 days'
  where book_id = p_book_id and source_term = any(p_terms);
$$;
revoke all on function public.touch_translation_memory(uuid, text[]) from public, anon, authenticated;
grant execute on function public.touch_translation_memory(uuid, text[]) to service_role;
