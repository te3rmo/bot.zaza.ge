-- Run ONCE in the PRODUCTION Supabase project (SQL Editor), after replacing both
-- placeholders. Safe to re-run: existing secrets are updated in place.
--
--   <PRODUCTION_DOMAIN>  the fixed production domain on Vercel, e.g. bot.example.com
--                        (never a preview URL)
--   <CRON_SECRET>        exactly the value of the CRON_SECRET environment variable
--                        configured for the Vercel *Production* environment
--
-- Do not commit a filled-in copy of this file.

do $$
declare
  v_url    text := 'https://<PRODUCTION_DOMAIN>/api/cron/cycle';
  v_secret text := '<CRON_SECRET>';
  v_id     uuid;
begin
  if v_url like '%<%' or v_secret like '%<%' then
    raise exception 'Replace the <PRODUCTION_DOMAIN> and <CRON_SECRET> placeholders first';
  end if;
  if length(v_secret) < 32 then
    raise exception 'CRON_SECRET must be at least 32 characters';
  end if;

  select id into v_id from vault.secrets where name = 'bot_cycle_url';
  if v_id is null then
    perform vault.create_secret(v_url, 'bot_cycle_url', 'Paper-trading bot: production cycle endpoint');
  else
    perform vault.update_secret(v_id, v_url, 'bot_cycle_url', 'Paper-trading bot: production cycle endpoint');
  end if;

  select id into v_id from vault.secrets where name = 'bot_cron_secret';
  if v_id is null then
    perform vault.create_secret(v_secret, 'bot_cron_secret', 'Paper-trading bot: bearer secret for the cycle endpoint');
  else
    perform vault.update_secret(v_id, v_secret, 'bot_cron_secret', 'Paper-trading bot: bearer secret for the cycle endpoint');
  end if;
end;
$$;

-- Verify (shows names only, never the values):
select name, description, updated_at from vault.secrets where name in ('bot_cycle_url', 'bot_cron_secret');
