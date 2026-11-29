-- More than one market, shorter candles and time-boxed experiments.
--
--   * symbol may be BTCUSDT or ETHUSDT; the ledger records the pair's base asset.
--     (The quantity columns keep their original names, e.g. btc_qty, and hold the
--     base-asset quantity of whatever pair the experiment trades.)
--   * interval_seconds may also be 900 (15 minutes).
--   * auto_end_at: an experiment can be started with a fixed duration and ends itself.
--   * The dashboard also returns ended experiments that have at least one cycle, so the
--     result of a finished experiment stays visible.
-- Existing experiments are not changed.

alter table public.experiments drop constraint if exists experiments_symbol_check;
alter table public.experiments add constraint experiments_symbol_check check (symbol in ('BTCUSDT', 'ETHUSDT'));

alter table public.cycles drop constraint if exists cycles_symbol_check;
alter table public.cycles add constraint cycles_symbol_check check (symbol in ('BTCUSDT', 'ETHUSDT'));

alter table public.ledger_entries drop constraint if exists ledger_entries_asset_check;
alter table public.ledger_entries add constraint ledger_entries_asset_check check (asset in ('USDT', 'BTC', 'ETH'));

alter table public.experiments drop constraint if exists experiments_interval_seconds_check;
alter table public.experiments
  add constraint experiments_interval_seconds_check check (interval_seconds in (900, 3600, 14400));

alter table public.experiments add column auto_end_at timestamptz;

-- ---------------------------------------------------------------------------
-- experiment_json: includes auto_end_at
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
    'auto_end_at', e.auto_end_at,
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
-- start_experiment: symbol, optional duration, base asset in the ledger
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
  v_symbol     text := coalesce(p_config->>'symbol', 'BTCUSDT');
  v_base       text;
  v_duration   integer := (p_config->>'duration_seconds')::integer;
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

  if v_strategy is null or v_interval is null or v_interval not in (900, 3600, 14400)
     or v_symbol not in ('BTCUSDT', 'ETHUSDT')
     or (v_duration is not null and (v_duration < v_interval or v_duration > 2592000))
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
  -- Base asset of the pair: BTCUSDT -> BTC, ETHUSDT -> ETH.
  v_base := left(v_symbol, length(v_symbol) - 4);

  insert into public.experiments (
    owner_id, status, strategy_key, symbol, started_at, auto_end_at, interval_seconds,
    initial_cash_usdt, trade_notional_usdt, min_trade_usdt, fee_bps, slippage_bps,
    grace_seconds, max_quote_age_seconds, model, prompt_version,
    cash_usdt, btc_qty,
    benchmark_cash_usdt, benchmark_btc_qty, benchmark_entry_price,
    benchmark_entry_gross_usdt, benchmark_entry_fee_usdt,
    start_bid, start_ask, start_quote_at
  ) values (
    p_owner_id, 'running', v_strategy, v_symbol, v_now,
    case when v_duration is not null then v_now + make_interval(secs => v_duration) end,
    v_interval,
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
    (v_exp.id, 'benchmark', 'trade',   v_base, v_qty, v_qty, v_now);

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
-- claim_cycle: ends a time-boxed experiment once its time is up
-- ---------------------------------------------------------------------------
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

  -- A time-boxed experiment ends itself the first time it is touched after its end time.
  if v_exp.auto_end_at is not null and v_now >= v_exp.auto_end_at then
    update public.experiments set status = 'ended', ended_at = v_exp.auto_end_at where id = v_exp.id;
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
-- finalize_cycle: ledger entries use the pair's base asset
-- ---------------------------------------------------------------------------
create or replace function public.finalize_cycle(
  p_owner_id uuid,
  p_cycle_id uuid,
  p_lease_token uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now       timestamptz := public.bot_now();
  v_exp       public.experiments%rowtype;
  v_cycle     public.cycles%rowtype;
  v_exp_id    uuid;
  v_status    text := p_payload->>'status';
  v_code      text := p_payload->>'outcome_code';
  v_message   text := left(p_payload->>'error_message', 500);
  v_retryable boolean := coalesce((p_payload->>'retryable')::boolean, false);
  v_quote     jsonb := p_payload->'quote';
  v_fill      jsonb := p_payload->'fill';
  v_has_quote boolean := false;
  v_has_fill  boolean := false;
  v_bid       numeric;
  v_ask       numeric;
  v_quote_at  timestamptz;
  v_side      text;
  v_price     numeric;
  v_qty       numeric;
  v_gross     numeric;
  v_fee       numeric;
  v_cash      numeric;
  v_btc       numeric;
  v_fill_id   uuid;
  v_reject    text;
  v_base      text;
begin
  if v_status not in ('completed', 'failed', 'skipped') or v_code is null then
    raise exception 'invalid finalize payload';
  end if;

  select experiment_id into v_exp_id from public.cycles where id = p_cycle_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- Lock order is always experiment -> cycle (same as claim_cycle).
  select * into v_exp
  from public.experiments
  where id = v_exp_id and owner_id = p_owner_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  v_base := left(v_exp.symbol, length(v_exp.symbol) - 4);

  select * into v_cycle from public.cycles where id = p_cycle_id for update;

  if v_cycle.status <> 'claimed'
     or v_cycle.lease_token is distinct from p_lease_token
     or v_cycle.lease_expires_at < v_now then
    return jsonb_build_object('ok', false, 'reason', 'lease_lost');
  end if;

  -- Quote: must be well-formed and fresh according to the database clock.
  if v_quote is not null and jsonb_typeof(v_quote) = 'object' then
    v_bid := (v_quote->>'bid')::numeric;
    v_ask := (v_quote->>'ask')::numeric;
    v_quote_at := (v_quote->>'at')::timestamptz;
    if v_bid is null or v_ask is null or v_quote_at is null or v_bid <= 0 or v_ask < v_bid then
      v_reject := 'INVALID_QUOTE';
    elsif v_quote_at > v_now + interval '5 seconds'
       or v_now - v_quote_at > make_interval(secs => v_exp.max_quote_age_seconds) then
      v_reject := 'STALE_QUOTE';
    else
      v_has_quote := true;
    end if;
  end if;

  if v_fill is not null and jsonb_typeof(v_fill) = 'object' then
    v_side  := v_fill->>'side';
    v_price := (v_fill->>'exec_price')::numeric;
    v_qty   := (v_fill->>'qty_btc')::numeric;
    v_gross := (v_fill->>'gross_usdt')::numeric;
    v_fee   := (v_fill->>'fee_usdt')::numeric;

    if v_status <> 'completed' then
      v_reject := coalesce(v_reject, 'INVALID_FILL');
    elsif v_exp.status <> 'running' then
      -- Paused while the model was thinking: the decision is kept, the fill is not.
      v_status := 'skipped';
      v_code := 'PAUSED';
      v_message := null;
      v_retryable := false;
    elsif v_reject is not null then
      null; -- quote problem already recorded
    elsif not v_has_quote then
      v_reject := 'INVALID_QUOTE';
    elsif v_side is null or v_side not in ('BUY', 'SELL')
       or v_cycle.ai_action is distinct from v_side then
      v_reject := 'INVALID_FILL';
    elsif (p_payload->>'expected_cash_usdt')::numeric is distinct from v_exp.cash_usdt
       or (p_payload->>'expected_btc_qty')::numeric is distinct from v_exp.btc_qty then
      v_reject := 'BALANCE_MISMATCH';
    elsif v_price is null or v_qty is null or v_gross is null or v_fee is null
       or v_price <= 0 or v_qty <= 0 or v_gross <= 0 or v_fee < 0
       or abs(v_gross - v_qty * v_price) > 0.00000002 then
      v_reject := 'INVALID_FILL';
    elsif v_side = 'BUY' and (
            v_price < v_ask
            or v_gross + v_fee > least(v_exp.trade_notional_usdt, v_exp.cash_usdt)
          ) then
      v_reject := 'INVALID_FILL';
    elsif v_side = 'SELL' and (
            v_price > v_bid
            or v_qty > v_exp.btc_qty
            or v_gross > v_exp.trade_notional_usdt
            or v_fee > v_gross
          ) then
      v_reject := 'INVALID_FILL';
    else
      v_has_fill := true;
    end if;
  end if;

  if v_reject is not null then
    v_status := 'failed';
    v_code := v_reject;
    v_message := 'The database rejected the proposed quote or fill; no trade was made.';
    v_retryable := false;
    v_has_fill := false;
  end if;

  v_cash := v_exp.cash_usdt;
  v_btc := v_exp.btc_qty;

  if v_has_fill then
    if v_side = 'BUY' then
      v_cash := v_exp.cash_usdt - v_gross - v_fee;
      v_btc := v_exp.btc_qty + v_qty;
    else
      v_cash := v_exp.cash_usdt + v_gross - v_fee;
      v_btc := v_exp.btc_qty - v_qty;
    end if;

    insert into public.fills (
      experiment_id, cycle_id, side, quote_bid, quote_ask, quote_at,
      exec_price, qty_btc, gross_usdt, fee_usdt, fee_bps, slippage_bps,
      cash_after, btc_after, created_at
    ) values (
      v_exp.id, v_cycle.id, v_side, v_bid, v_ask, v_quote_at,
      v_price, v_qty, v_gross, v_fee, v_exp.fee_bps, v_exp.slippage_bps,
      v_cash, v_btc, v_now
    )
    returning id into v_fill_id;

    if v_side = 'BUY' then
      insert into public.ledger_entries
        (experiment_id, portfolio, cycle_id, fill_id, kind, asset, amount, balance_after, created_at)
      values
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', 'USDT', -v_gross, v_exp.cash_usdt - v_gross, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'fee',   'USDT', -v_fee, v_cash, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', v_base,  v_qty, v_btc, v_now);
    else
      insert into public.ledger_entries
        (experiment_id, portfolio, cycle_id, fill_id, kind, asset, amount, balance_after, created_at)
      values
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', 'USDT', v_gross, v_exp.cash_usdt + v_gross, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'fee',   'USDT', -v_fee, v_cash, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', v_base,  -v_qty, v_btc, v_now);
    end if;

    -- The CHECK constraints on experiments reject negative balances as a last line of defence.
    update public.experiments set cash_usdt = v_cash, btc_qty = v_btc where id = v_exp.id;
  end if;

  -- Valuation: both portfolios are marked at the same bid at the same instant.
  if v_has_quote then
    insert into public.equity_snapshots (
      experiment_id, cycle_id, taken_at, bid,
      strategy_cash_usdt, strategy_btc_qty, strategy_equity_usdt,
      benchmark_cash_usdt, benchmark_btc_qty, benchmark_equity_usdt
    ) values (
      v_exp.id, v_cycle.id, v_quote_at, v_bid,
      v_cash, v_btc, round(v_cash + v_btc * v_bid, 8),
      v_exp.benchmark_cash_usdt, v_exp.benchmark_btc_qty,
      round(v_exp.benchmark_cash_usdt + v_exp.benchmark_btc_qty * v_bid, 8)
    )
    on conflict on constraint equity_snapshots_one_per_cycle do nothing;
  end if;

  update public.cycles
  set status = v_status,
      outcome_code = v_code,
      error_message = v_message,
      retryable = v_retryable,
      executed_action = case when v_has_fill then v_side else 'NONE' end,
      quote_bid = case when v_has_quote then v_bid end,
      quote_ask = case when v_has_quote then v_ask end,
      quote_at = case when v_has_quote then v_quote_at end,
      finished_at = v_now,
      lease_token = null
  where id = v_cycle.id
  returning * into v_cycle;

  return jsonb_build_object('ok', true, 'cycle', public.cycle_json(v_cycle));
end;
$$;

-- ---------------------------------------------------------------------------
-- get_dashboard: live experiments plus ended ones that actually ran
-- ---------------------------------------------------------------------------
create or replace function public.get_dashboard(p_owner_id uuid, p_cycle_limit integer default 60)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'now', public.bot_now(),
    -- Ended experiments that never completed a cycle are kept in the database but not shown.
    'ended_count', (
      select count(*) from public.experiments e
      where e.owner_id = p_owner_id and e.status = 'ended'
        and not exists (select 1 from public.cycles c where c.experiment_id = e.id)
    ),
    'experiments', coalesce((
      select jsonb_agg(
        public.experiment_dashboard(e, public.bot_now(), least(greatest(coalesce(p_cycle_limit, 60), 1), 300))
        order by e.started_at, e.created_at, e.id
      )
      from public.experiments e
      where e.owner_id = p_owner_id
        and (
          e.status in ('running', 'paused')
          or exists (select 1 from public.cycles c where c.experiment_id = e.id)
        )
    ), '[]'::jsonb)
  );
$$;
