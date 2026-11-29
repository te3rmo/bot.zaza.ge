-- Several experiments side by side, each with its own strategy and candle interval.
--
--   * An experiment now carries a strategy_key (e.g. 'trend-4h', 'dip-4h', 'trend-1h').
--     At most one live experiment per owner AND strategy.
--   * interval_seconds may be 3600 (1h) or 14400 (4h).
--   * Functions that used to find "the" live experiment now take the experiment id.
--   * Experiments can be ended from the app.
-- Existing experiments keep running unchanged as 'trend-4h'.

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------
alter table public.experiments
  add column strategy_key text not null default 'trend-4h'
  check (length(strategy_key) between 1 and 50);
alter table public.experiments alter column strategy_key drop default;

alter table public.experiments drop constraint if exists experiments_interval_seconds_check;
alter table public.experiments alter column interval_seconds drop default;
alter table public.experiments
  add constraint experiments_interval_seconds_check check (interval_seconds in (3600, 14400));
alter table public.experiments
  add constraint experiments_grace_within_interval check (grace_seconds < interval_seconds);

drop index if exists public.experiments_one_active_per_owner;
create unique index experiments_one_active_per_strategy
  on public.experiments (owner_id, strategy_key)
  where status in ('running', 'paused');

-- ---------------------------------------------------------------------------
-- experiment_json: now includes the strategy
-- ---------------------------------------------------------------------------
create or replace function public.experiment_json(e public.experiments)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', e.id,
    'owner_id', e.owner_id,
    'symbol', e.symbol,
    'status', e.status,
    'strategy_key', e.strategy_key,
    'started_at', e.started_at,
    'paused_at', e.paused_at,
    'ended_at', e.ended_at,
    'interval_seconds', e.interval_seconds,
    'initial_cash_usdt', e.initial_cash_usdt::text,
    'trade_notional_usdt', e.trade_notional_usdt::text,
    'min_trade_usdt', e.min_trade_usdt::text,
    'fee_bps', e.fee_bps::text,
    'slippage_bps', e.slippage_bps::text,
    'grace_seconds', e.grace_seconds,
    'max_quote_age_seconds', e.max_quote_age_seconds,
    'model', e.model,
    'prompt_version', e.prompt_version,
    'cash_usdt', e.cash_usdt::text,
    'btc_qty', e.btc_qty::text,
    'benchmark_cash_usdt', e.benchmark_cash_usdt::text,
    'benchmark_btc_qty', e.benchmark_btc_qty::text,
    'benchmark_entry_price', e.benchmark_entry_price::text,
    'benchmark_entry_gross_usdt', e.benchmark_entry_gross_usdt::text,
    'benchmark_entry_fee_usdt', e.benchmark_entry_fee_usdt::text,
    'start_bid', e.start_bid::text,
    'start_ask', e.start_ask::text,
    'start_quote_at', e.start_quote_at
  );
$$;

-- ---------------------------------------------------------------------------
-- start_experiment: one live experiment per strategy
-- ---------------------------------------------------------------------------
create or replace function public.start_experiment(
  p_owner_id uuid,
  p_config jsonb,
  p_quote jsonb,
  p_benchmark jsonb
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now        timestamptz := public.bot_now();
  v_exp        public.experiments%rowtype;
  v_strategy   text := p_config->>'strategy_key';
  v_interval   integer := (p_config->>'interval_seconds')::integer;
  v_initial    numeric := (p_config->>'initial_cash_usdt')::numeric;
  v_max_age    integer := (p_config->>'max_quote_age_seconds')::integer;
  v_bid        numeric := (p_quote->>'bid')::numeric;
  v_ask        numeric := (p_quote->>'ask')::numeric;
  v_quote_at   timestamptz := (p_quote->>'at')::timestamptz;
  v_price      numeric := (p_benchmark->>'exec_price')::numeric;
  v_qty        numeric := (p_benchmark->>'qty_btc')::numeric;
  v_gross      numeric := (p_benchmark->>'gross_usdt')::numeric;
  v_fee        numeric := (p_benchmark->>'fee_usdt')::numeric;
  v_bench_cash numeric;
begin
  if p_owner_id is null then
    raise exception 'owner id is required';
  end if;

  if v_strategy is null or v_interval is null or v_interval not in (3600, 14400)
     or v_initial is null or v_initial <= 0 or v_max_age is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_config');
  end if;

  if exists (
    select 1 from public.experiments
    where owner_id = p_owner_id and strategy_key = v_strategy and status in ('running', 'paused')
  ) then
    return jsonb_build_object('ok', false, 'reason', 'already_active');
  end if;

  if v_bid is null or v_ask is null or v_quote_at is null or v_bid <= 0 or v_ask < v_bid then
    return jsonb_build_object('ok', false, 'reason', 'invalid_quote');
  end if;

  if v_quote_at > v_now + interval '5 seconds'
     or v_now - v_quote_at > make_interval(secs => v_max_age) then
    return jsonb_build_object('ok', false, 'reason', 'stale_quote');
  end if;

  if v_price is null or v_qty is null or v_gross is null or v_fee is null
     or v_qty <= 0 or v_gross <= 0 or v_fee < 0
     or v_price < v_ask
     or v_gross + v_fee > v_initial
     or v_initial - (v_gross + v_fee) > 0.01
     or abs(v_gross - v_qty * v_price) > 0.00000002 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_benchmark');
  end if;

  v_bench_cash := v_initial - v_gross - v_fee;

  insert into public.experiments (
    owner_id, status, strategy_key, started_at, interval_seconds,
    initial_cash_usdt, trade_notional_usdt, min_trade_usdt, fee_bps, slippage_bps,
    grace_seconds, max_quote_age_seconds, model, prompt_version,
    cash_usdt, btc_qty,
    benchmark_cash_usdt, benchmark_btc_qty, benchmark_entry_price,
    benchmark_entry_gross_usdt, benchmark_entry_fee_usdt,
    start_bid, start_ask, start_quote_at
  ) values (
    p_owner_id, 'running', v_strategy, v_now, v_interval,
    v_initial,
    (p_config->>'trade_notional_usdt')::numeric,
    (p_config->>'min_trade_usdt')::numeric,
    (p_config->>'fee_bps')::numeric,
    (p_config->>'slippage_bps')::numeric,
    (p_config->>'grace_seconds')::integer,
    v_max_age,
    p_config->>'model',
    p_config->>'prompt_version',
    v_initial, 0,
    v_bench_cash, v_qty, v_price, v_gross, v_fee,
    v_bid, v_ask, v_quote_at
  )
  returning * into v_exp;

  insert into public.ledger_entries (experiment_id, portfolio, kind, asset, amount, balance_after, created_at)
  values
    (v_exp.id, 'strategy',  'deposit', 'USDT', v_initial, v_initial, v_now),
    (v_exp.id, 'benchmark', 'deposit', 'USDT', v_initial, v_initial, v_now),
    (v_exp.id, 'benchmark', 'trade',   'USDT', -v_gross, v_initial - v_gross, v_now),
    (v_exp.id, 'benchmark', 'fee',     'USDT', -v_fee, v_bench_cash, v_now),
    (v_exp.id, 'benchmark', 'trade',   'BTC',  v_qty, v_qty, v_now);

  insert into public.equity_snapshots (
    experiment_id, cycle_id, taken_at, bid,
    strategy_cash_usdt, strategy_btc_qty, strategy_equity_usdt,
    benchmark_cash_usdt, benchmark_btc_qty, benchmark_equity_usdt
  ) values (
    v_exp.id, null, v_quote_at, v_bid,
    v_initial, 0, v_initial,
    v_bench_cash, v_qty, round(v_bench_cash + v_qty * v_bid, 8)
  );

  return jsonb_build_object('ok', true, 'experiment', public.experiment_json(v_exp));
end;
$$;

-- ---------------------------------------------------------------------------
-- set_experiment_status: pause / resume / end, by experiment id
-- ---------------------------------------------------------------------------
drop function if exists public.set_experiment_status(uuid, text);

create or replace function public.set_experiment_status(
  p_owner_id uuid,
  p_experiment_id uuid,
  p_action text
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := public.bot_now();
  v_exp public.experiments%rowtype;
begin
  if p_action not in ('pause', 'resume', 'end') then
    raise exception 'invalid action';
  end if;

  select * into v_exp
  from public.experiments
  where id = p_experiment_id and owner_id = p_owner_id and status in ('running', 'paused')
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_experiment');
  end if;

  if p_action = 'pause' then
    if v_exp.status <> 'running' then
      return jsonb_build_object('ok', false, 'reason', 'not_running');
    end if;
    update public.experiments set status = 'paused', paused_at = v_now
    where id = v_exp.id returning * into v_exp;
  elsif p_action = 'resume' then
    if v_exp.status <> 'paused' then
      return jsonb_build_object('ok', false, 'reason', 'not_paused');
    end if;
    update public.experiments set status = 'running', paused_at = null
    where id = v_exp.id returning * into v_exp;
  else
    -- Ending is final: the row and its history stay, but it never trades again.
    update public.experiments set status = 'ended', ended_at = v_now
    where id = v_exp.id returning * into v_exp;
  end if;

  return jsonb_build_object('ok', true, 'experiment', public.experiment_json(v_exp));
end;
$$;

-- ---------------------------------------------------------------------------
-- list_running_experiments: what the scheduler has to process
-- ---------------------------------------------------------------------------
create or replace function public.list_running_experiments(p_owner_id uuid)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id,
    'strategy_key', e.strategy_key,
    'interval_seconds', e.interval_seconds
  ) order by e.started_at, e.created_at, e.id), '[]'::jsonb)
  from public.experiments e
  where e.owner_id = p_owner_id and e.status = 'running';
$$;

-- ---------------------------------------------------------------------------
-- claim_cycle: by experiment id
-- ---------------------------------------------------------------------------
drop function if exists public.claim_cycle(uuid, text, integer, integer);

create or replace function public.claim_cycle(
  p_owner_id uuid,
  p_experiment_id uuid,
  p_trigger text,
  p_lease_seconds integer default 90,
  p_max_attempts integer default 3
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now      timestamptz := public.bot_now();
  v_exp      public.experiments%rowtype;
  v_cycle    public.cycles%rowtype;
  v_iv       record;
  v_token    uuid := gen_random_uuid();
  v_lease    timestamptz;
  v_reclaim  boolean := false;
  v_timing   jsonb;
begin
  if p_trigger not in ('cron', 'manual') then
    raise exception 'invalid trigger';
  end if;
  if p_lease_seconds < 30 or p_lease_seconds > 600 or p_max_attempts < 1 then
    raise exception 'invalid lease parameters';
  end if;

  select * into v_exp
  from public.experiments
  where id = p_experiment_id and owner_id = p_owner_id and status in ('running', 'paused')
  for update;

  if not found then
    return jsonb_build_object('outcome', 'no_experiment');
  end if;

  select * into v_iv from public.current_interval(v_exp.interval_seconds, v_exp.grace_seconds, v_now);
  v_lease := v_now + make_interval(secs => p_lease_seconds);
  v_timing := jsonb_build_object(
    'now', v_now,
    'interval_open_at', v_iv.interval_open_at,
    'interval_close_at', v_iv.interval_close_at,
    'deadline_at', v_iv.deadline_at
  );

  -- Close claims that can no longer be recovered (older interval, or window over).
  update public.cycles
  set status = 'failed',
      outcome_code = 'LEASE_EXPIRED',
      error_message = 'The worker did not finish before its lease expired; no trade was made.',
      executed_action = 'NONE',
      retryable = false,
      finished_at = v_now,
      lease_token = null
  where experiment_id = v_exp.id
    and status = 'claimed'
    and lease_expires_at < v_now
    and (interval_open_at <> v_iv.interval_open_at or v_now > v_iv.deadline_at);

  if v_exp.status <> 'running' then
    return v_timing || jsonb_build_object('outcome', 'paused');
  end if;

  -- Never create cycles for intervals that closed before the experiment existed,
  -- and never process an interval after its grace window (no back-filled trades).
  if v_iv.interval_close_at < v_exp.started_at then
    return v_timing || jsonb_build_object('outcome', 'before_start');
  end if;
  if v_now > v_iv.deadline_at then
    return v_timing || jsonb_build_object('outcome', 'window_closed');
  end if;

  insert into public.cycles (
    experiment_id, symbol, interval_open_at, interval_close_at,
    status, trigger, attempt, lease_token, lease_expires_at, claimed_at
  ) values (
    v_exp.id, v_exp.symbol, v_iv.interval_open_at, v_iv.interval_close_at,
    'claimed', p_trigger, 1, v_token, v_lease, v_now
  )
  on conflict on constraint cycles_interval_unique do nothing
  returning * into v_cycle;

  if not found then
    select * into v_cycle
    from public.cycles
    where experiment_id = v_exp.id
      and symbol = v_exp.symbol
      and interval_open_at = v_iv.interval_open_at
    for update;

    if v_cycle.status = 'claimed' and v_cycle.lease_expires_at >= v_now then
      return v_timing || jsonb_build_object('outcome', 'in_progress', 'cycle', public.cycle_json(v_cycle));
    end if;

    if v_cycle.status in ('completed', 'skipped')
       or (v_cycle.status = 'failed' and not v_cycle.retryable) then
      return v_timing || jsonb_build_object('outcome', 'already_done', 'cycle', public.cycle_json(v_cycle));
    end if;

    -- Remaining cases: expired claim, or retryable failure.
    if v_cycle.attempt >= p_max_attempts then
      update public.cycles
      set status = 'failed',
          outcome_code = coalesce(outcome_code, 'LEASE_EXPIRED'),
          error_message = coalesce(error_message, 'The worker did not finish before its lease expired; no trade was made.'),
          executed_action = 'NONE',
          retryable = false,
          finished_at = coalesce(finished_at, v_now),
          lease_token = null
      where id = v_cycle.id
      returning * into v_cycle;
      return v_timing || jsonb_build_object('outcome', 'already_done', 'cycle', public.cycle_json(v_cycle));
    end if;

    update public.cycles
    set status = 'claimed',
        trigger = p_trigger,
        attempt = attempt + 1,
        lease_token = v_token,
        lease_expires_at = v_lease,
        finished_at = null,
        executed_action = null,
        outcome_code = null,
        error_message = null,
        retryable = false
    where id = v_cycle.id
    returning * into v_cycle;
    v_reclaim := true;
  end if;

  return v_timing || jsonb_build_object(
    'outcome', 'claimed',
    'reclaimed', v_reclaim,
    'lease_token', v_token,
    'cycle', public.cycle_json(v_cycle),
    'experiment', public.experiment_json(v_exp),
    'recent_decisions', coalesce((
      select jsonb_agg(d.item order by d.interval_close_at)
      from (
        select c.interval_close_at,
               jsonb_build_object(
                 'interval_close_at', c.interval_close_at,
                 'status', c.status,
                 'ai_action', c.ai_action,
                 'executed_action', c.executed_action,
                 'outcome_code', c.outcome_code,
                 'exec_price', (select f.exec_price::text from public.fills f where f.cycle_id = c.id)
               ) as item
        from public.cycles c
        where c.experiment_id = v_exp.id
          and c.id <> v_cycle.id
          and c.status <> 'claimed'
        order by c.interval_close_at desc
        limit 6
      ) d
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Dashboard: every live experiment of the owner
-- ---------------------------------------------------------------------------
create or replace function public.experiment_dashboard(
  e public.experiments,
  p_now timestamptz,
  p_cycle_limit integer
)
returns jsonb
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_iv     record;
  v_cycle  public.cycles%rowtype;
  v_reason text;
begin
  select * into v_iv from public.current_interval(e.interval_seconds, e.grace_seconds, p_now);

  select * into v_cycle
  from public.cycles
  where experiment_id = e.id and symbol = e.symbol and interval_open_at = v_iv.interval_open_at;

  v_reason := case
    when e.status = 'ended' then 'ended'
    when e.status = 'paused' then 'paused'
    when v_iv.interval_close_at < e.started_at then 'before_start'
    when p_now > v_iv.deadline_at then 'window_closed'
    when v_cycle.id is null then 'eligible'
    when v_cycle.status = 'claimed' and v_cycle.lease_expires_at >= p_now then 'in_progress'
    when v_cycle.status = 'claimed' then 'eligible'
    when v_cycle.status = 'failed' and v_cycle.retryable then 'eligible'
    else 'already_done'
  end;

  return jsonb_build_object(
    'experiment', public.experiment_json(e),
    'eligibility', jsonb_build_object(
      'eligible', v_reason = 'eligible',
      'reason', v_reason,
      'interval_open_at', v_iv.interval_open_at,
      'interval_close_at', v_iv.interval_close_at,
      'deadline_at', v_iv.deadline_at
    ),
    'totals', (
      select jsonb_build_object(
        'cycles', count(*),
        'ai_calls', coalesce(sum(c.ai_calls), 0),
        'input_tokens', coalesce(sum(c.input_tokens), 0),
        'cached_input_tokens', coalesce(sum(c.cached_input_tokens), 0),
        'output_tokens', coalesce(sum(c.output_tokens), 0),
        'calls_without_usage', count(*) filter (where c.ai_calls > 0 and not c.usage_reported),
        'last_cycle_at', max(coalesce(c.finished_at, c.claimed_at))
      )
      from public.cycles c
      where c.experiment_id = e.id
    ) || (
      select jsonb_build_object(
        'trade_count', count(*),
        'fees_usdt', coalesce(sum(f.fee_usdt), 0)::text
      )
      from public.fills f
      where f.experiment_id = e.id
    ),
    'cycles', coalesce((
      select jsonb_agg(public.cycle_json(c) order by c.interval_close_at desc)
      from (
        select * from public.cycles
        where experiment_id = e.id
        order by interval_close_at desc
        limit p_cycle_limit
      ) c
    ), '[]'::jsonb),
    'snapshots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'taken_at', s.taken_at,
        'bid', s.bid::text,
        'strategy_equity_usdt', s.strategy_equity_usdt::text,
        'benchmark_equity_usdt', s.benchmark_equity_usdt::text
      ) order by s.taken_at, s.id)
      from (
        select * from public.equity_snapshots
        where experiment_id = e.id
        order by taken_at desc, id desc
        limit 3000
      ) s
    ), '[]'::jsonb)
  );
end;
$$;

drop function if exists public.get_dashboard(uuid, integer);

create or replace function public.get_dashboard(p_owner_id uuid, p_cycle_limit integer default 60)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'now', public.bot_now(),
    'ended_count', (
      select count(*) from public.experiments
      where owner_id = p_owner_id and status = 'ended'
    ),
    'experiments', coalesce((
      select jsonb_agg(
        public.experiment_dashboard(e, public.bot_now(), least(greatest(coalesce(p_cycle_limit, 60), 1), 300))
        order by e.started_at, e.created_at, e.id
      )
      from public.experiments e
      where e.owner_id = p_owner_id and e.status in ('running', 'paused')
    ), '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------------
-- Function privileges: server (service_role) only.
-- ---------------------------------------------------------------------------
revoke execute on function public.set_experiment_status(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.list_running_experiments(uuid) from public, anon, authenticated;
revoke execute on function public.claim_cycle(uuid, uuid, text, integer, integer) from public, anon, authenticated;
revoke execute on function public.experiment_dashboard(public.experiments, timestamptz, integer) from public, anon, authenticated;
revoke execute on function public.get_dashboard(uuid, integer) from public, anon, authenticated;

grant execute on function public.set_experiment_status(uuid, uuid, text) to service_role;
grant execute on function public.list_running_experiments(uuid) to service_role;
grant execute on function public.claim_cycle(uuid, uuid, text, integer, integer) to service_role;
grant execute on function public.experiment_dashboard(public.experiments, timestamptz, integer) to service_role;
grant execute on function public.get_dashboard(uuid, integer) to service_role;
