-- Run in the PRODUCTION Supabase project only, after 01_vault_secrets.sql.
-- Idempotent: cron.schedule() with a job name replaces any existing job of that name.
--
-- Every 15 minutes, 2 minutes after each quarter hour. Each experiment only does work
-- when one of its own candles has just closed: a 15-minute experiment decides on every
-- run, a 1-hour one at minute 2 of each hour, a 4-hour one at 00:02, 04:02, 08:02,
-- 12:02, 16:02 and 20:02 UTC. On the other runs an experiment answers "window_closed"
-- without calling the model.
-- pg_cron evaluates schedules in UTC on Supabase.

select cron.schedule(
  'bot-trading-cycle',
  '2,17,32,47 * * * *',
  $$select public.invoke_trading_cycle();$$
);

select jobid, jobname, schedule, active from cron.job where jobname = 'bot-trading-cycle';
