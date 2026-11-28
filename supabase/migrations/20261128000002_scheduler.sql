-- Scheduler plumbing: pg_cron + pg_net + Vault.
--
-- This migration only installs the extensions and the function that performs the HTTP
-- call. It does NOT create a schedule. The schedule is turned on explicitly with
-- supabase/setup/02_enable_schedule.sql, and only in the production project, so a
-- preview/staging database never calls anything.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;

-- Reads the fixed production URL and the bearer secret from Vault and POSTs to the
-- protected cycle endpoint. Returns the pg_net request id (see net._http_response).
create or replace function public.invoke_trading_cycle()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url        text;
  v_secret     text;
  v_request_id bigint;
begin
  select decrypted_secret into v_url
  from vault.decrypted_secrets where name = 'bot_cycle_url';

  select decrypted_secret into v_secret
  from vault.decrypted_secrets where name = 'bot_cron_secret';

  if v_url is null or v_secret is null then
    raise exception 'Vault secrets bot_cycle_url and bot_cron_secret must be set (see supabase/setup/01_vault_secrets.sql)';
  end if;

  if v_url !~ '^https://[^/]+/api/cron/cycle$' then
    raise exception 'bot_cycle_url must look like https://<production-domain>/api/cron/cycle';
  end if;

  select net.http_post(
    url := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_secret
    ),
    body := jsonb_build_object('trigger', 'cron'),
    -- The Vercel function is capped at 60 s; wait slightly longer so the real status
    -- code is recorded in net._http_response instead of a client-side timeout.
    timeout_milliseconds := 70000
  ) into v_request_id;

  return v_request_id;
end;
$$;

revoke execute on function public.invoke_trading_cycle() from public, anon, authenticated;
