-- MonSys 005 — persisted login sessions.
--
-- Sessions used to live only in the Node process's memory: every deploy,
-- crash, or restart silently logged out everyone signed in, with no way to
-- tell the difference between "your session expired" and "the server
-- restarted a second ago". Moving them into Postgres means a restart no
-- longer costs anyone their session.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

create table if not exists app_sessions (
  token text primary key,
  user_id uuid not null references app_users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists app_sessions_user_idx on app_sessions (user_id);
create index if not exists app_sessions_expires_idx on app_sessions (expires_at);

alter table app_sessions enable row level security;

commit;
