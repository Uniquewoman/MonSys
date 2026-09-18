-- MonSys 003 — email verification flag.
--
-- Existing accounts are backfilled as already verified — they signed up
-- before this feature existed and are already using a real login email, so
-- there is nothing to gain by suddenly nagging them to confirm it.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

alter table app_users add column if not exists email_verified boolean not null default false;
update app_users set email_verified = true where email is not null;

commit;
