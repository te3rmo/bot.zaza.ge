-- Stops the scheduler. Idempotent: does nothing if the job does not exist.
-- Re-enable with 02_enable_schedule.sql.

select cron.unschedule(jobid) from cron.job where jobname = 'bot-trading-cycle';

select count(*) as remaining_jobs from cron.job where jobname = 'bot-trading-cycle';
