-- MonSys 002 — token budget + usage tracking for the per-account AI agent.
--
-- Each account gets a monthly token allowance. usage_periods rolls over
-- automatically the first time an account is billed in a new month; nothing
-- needs a cron job to reset it.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

create table if not exists usage_periods (
  owner_id uuid not null references app_users(id) on delete cascade,
  period text not null,              -- 'YYYY-MM' in UTC
  tokens_used bigint not null default 0,
  requests_used integer not null default 0,
  primary key (owner_id, period)
);

create index if not exists usage_periods_owner_idx on usage_periods (owner_id);

-- One row per agent turn, kept for the account's own "recent activity" view
-- and for debugging cost spikes. Trimmed the same way checks are.
create table if not exists agent_messages (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references app_users(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  tokens_in integer,
  tokens_out integer,
  at timestamptz not null default now()
);

create index if not exists agent_messages_owner_idx on agent_messages (owner_id, at desc);

-- Simple reminders the agent can set on a user's behalf ("remind me in an
-- hour to check X"). The checker's existing tick loop fires due ones.
create table if not exists agent_reminders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references app_users(id) on delete cascade,
  message text not null,
  due_at timestamptz not null,
  fired boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists agent_reminders_due_idx on agent_reminders (due_at) where not fired;

-- Atomic upsert-and-add so two agent replies finishing at the same moment
-- cannot race and silently drop one turn's tokens.
create or replace function increment_usage(p_owner_id uuid, p_period text, p_tokens bigint)
returns void
language sql
as $$
  insert into usage_periods (owner_id, period, tokens_used, requests_used)
  values (p_owner_id, p_period, greatest(p_tokens, 0), 1)
  on conflict (owner_id, period) do update
    set tokens_used = usage_periods.tokens_used + greatest(excluded.tokens_used, 0),
        requests_used = usage_periods.requests_used + 1;
$$;

commit;
