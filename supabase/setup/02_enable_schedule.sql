-- Run in the PRODUCTION Supabase project only, after 01_vault_secrets.sql.
-- Idempotent: cron.schedule() with a job name replaces any existing job of that name.
--
-- 2 minutes past every fourth UTC hour: 00:02, 04:02, 08:02, 12:02, 16:02, 20:02 UTC.
-- pg_cron evaluates schedules in UTC on Supabase.

select cron.schedule(
  'bot-trading-cycle',
  '2 */4 * * *',
  $$select public.invoke_trading_cycle();$$
);

select jobid, jobname, schedule, active from cron.job where jobname = 'bot-trading-cycle';
