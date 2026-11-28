-- Read-only diagnostics for "no decision appeared".

-- 1. Is the job scheduled and active?
select jobid, jobname, schedule, active from cron.job where jobname = 'bot-trading-cycle';

-- 2. Did pg_cron run it, and did the SQL succeed?
select runid, status, return_message, start_time, end_time
from cron.job_run_details
where jobid in (select jobid from cron.job where jobname = 'bot-trading-cycle')
order by start_time desc
limit 10;

-- 3. What did the endpoint answer? (pg_net keeps responses for about 6 hours)
--    200 = handled, 401 = secret mismatch, 404 = wrong URL, timed_out = function too slow.
select id, status_code, timed_out, error_msg, left(content, 300) as body, created
from net._http_response
order by created desc
limit 10;

-- 4. Latest cycles as stored by the app.
select interval_close_at, status, trigger, attempt, ai_action, executed_action, outcome_code, error_message
from public.cycles
order by interval_close_at desc
limit 10;

-- 5. Ledger reconciliation: both differences must be exactly 0.
select e.id,
       e.cash_usdt - coalesce(sum(l.amount) filter (where l.asset = 'USDT'), 0) as cash_difference,
       e.btc_qty  - coalesce(sum(l.amount) filter (where l.asset = 'BTC'), 0)  as btc_difference
from public.experiments e
left join public.ledger_entries l on l.experiment_id = e.id and l.portfolio = 'strategy'
group by e.id;
