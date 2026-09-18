-- MonSys 006 — DB-backed password-reset codes and email-verification tokens.
--
-- The Node server keeps these in an in-memory Map (see src/auth.js) because a
-- single long-running process can do that safely. The Cloudflare Worker
-- deployment has no equivalent: Cloudflare can recycle or spread requests
-- across isolates at any time, so a code stored only in one isolate's memory
-- could vanish before the person gets to use it. Storing them on the user
-- row instead makes both deployments correct, not just the Node one.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

alter table app_users add column if not exists reset_code text;
alter table app_users add column if not exists reset_code_expires timestamptz;
alter table app_users add column if not exists verify_token text;
alter table app_users add column if not exists verify_token_expires timestamptz;

create unique index if not exists app_users_verify_token_key on app_users (verify_token) where verify_token is not null;

commit;
