-- Core schema for the single-owner BTCUSDT paper-trading experiment.
--
-- Design rules:
--   * Every table has RLS enabled and NO policies: anon/authenticated can read nothing.
--     The Next.js server uses the service-role key, after verifying the Supabase Auth
--     user against OWNER_USER_ID, and passes that owner id into every function.
--   * Every function re-checks ownership, experiment state and the cycle lease itself.
--   * Money is NUMERIC(28,8). Functions exchange numerics as text inside jsonb so that
--     no value ever passes through a JavaScript double.
--   * Timestamps are timestamptz (stored in UTC).

-- ---------------------------------------------------------------------------
-- Clock
-- ---------------------------------------------------------------------------
-- All time-dependent logic reads the database clock through bot_now().
-- The custom setting bot.test_now exists only for the automated test-suite; it can
-- only be set by a role with a direct SQL session (never through PostgREST).
create or replace function public.bot_now()
returns timestamptz
language sql
stable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(nullif(current_setting('bot.test_now', true), '')::timestamptz, now());
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table public.experiments (
  id                        uuid primary key default gen_random_uuid(),
  owner_id                  uuid not null,
  symbol                    text not null default 'BTCUSDT' check (symbol = 'BTCUSDT'),
  status                    text not null check (status in ('running', 'paused', 'ended')),
  started_at                timestamptz not null,
  paused_at                 timestamptz,
  ended_at                  timestamptz,
  created_at                timestamptz not null default now(),

  -- Configuration, fixed for the lifetime of the experiment.
  interval_seconds          integer not null default 14400 check (interval_seconds = 14400),
  initial_cash_usdt         numeric(28, 8) not null check (initial_cash_usdt > 0),
  trade_notional_usdt       numeric(28, 8) not null check (trade_notional_usdt > 0),
  min_trade_usdt            numeric(28, 8) not null check (min_trade_usdt >= 0),
  fee_bps                   numeric(10, 4) not null check (fee_bps >= 0 and fee_bps <= 1000),
  slippage_bps              numeric(10, 4) not null check (slippage_bps >= 0 and slippage_bps <= 1000),
  grace_seconds             integer not null check (grace_seconds between 60 and 3600),
  max_quote_age_seconds     integer not null check (max_quote_age_seconds between 1 and 60),
  model                     text not null check (length(model) between 1 and 200),
  prompt_version            text not null check (length(prompt_version) between 1 and 100),

  -- Strategy portfolio (always equal to the sum of its ledger entries).
  cash_usdt                 numeric(28, 8) not null check (cash_usdt >= 0),
  btc_qty                   numeric(28, 8) not null check (btc_qty >= 0),

  -- Buy-and-hold benchmark, created once from the experiment's first valid quote.
  benchmark_cash_usdt       numeric(28, 8) not null check (benchmark_cash_usdt >= 0),
  benchmark_btc_qty         numeric(28, 8) not null check (benchmark_btc_qty >= 0),
  benchmark_entry_price     numeric(28, 8) not null check (benchmark_entry_price > 0),
  benchmark_entry_gross_usdt numeric(28, 8) not null check (benchmark_entry_gross_usdt > 0),
  benchmark_entry_fee_usdt  numeric(28, 8) not null check (benchmark_entry_fee_usdt >= 0),
  start_bid                 numeric(28, 8) not null check (start_bid > 0),
  start_ask                 numeric(28, 8) not null check (start_ask >= start_bid),
  start_quote_at            timestamptz not null
);

-- At most one live (running or paused) experiment per owner.
create unique index experiments_one_active_per_owner
  on public.experiments (owner_id)
  where status in ('running', 'paused');

create table public.cycles (
  id                   uuid primary key default gen_random_uuid(),
  experiment_id        uuid not null references public.experiments (id) on delete cascade,
  symbol               text not null check (symbol = 'BTCUSDT'),
  interval_open_at     timestamptz not null,
  interval_close_at    timestamptz not null,
  status               text not null check (status in ('claimed', 'completed', 'failed', 'skipped')),
  trigger              text not null check (trigger in ('cron', 'manual')),
  attempt              integer not null default 1 check (attempt >= 1),
  lease_token          uuid,
  lease_expires_at     timestamptz,
  claimed_at           timestamptz not null,
  finished_at          timestamptz,

  -- AI decision (token counters accumulate over every model call made for this cycle).
  model                text,
  prompt_version       text,
  input_snapshot       jsonb,
  ai_response          jsonb,
  ai_started_at        timestamptz,
  ai_finished_at       timestamptz,
  ai_action            text check (ai_action in ('BUY', 'SELL', 'HOLD')),
  ai_rationale         text,
  ai_calls             integer not null default 0,
  input_tokens         bigint not null default 0,
  cached_input_tokens  bigint not null default 0,
  output_tokens        bigint not null default 0,
  reasoning_tokens     bigint not null default 0,
  total_tokens         bigint not null default 0,
  usage_reported       boolean not null default false,

  -- Outcome.
  executed_action      text check (executed_action in ('BUY', 'SELL', 'NONE')),
  outcome_code         text,
  error_message        text,
  retryable            boolean not null default false,
  quote_bid            numeric(28, 8),
  quote_ask            numeric(28, 8),
  quote_at             timestamptz,

  constraint cycles_interval_unique unique (experiment_id, symbol, interval_open_at),
  constraint cycles_interval_order check (interval_close_at > interval_open_at)
);

create index cycles_experiment_close_idx on public.cycles (experiment_id, interval_close_at desc);

create table public.fills (
  id             uuid primary key default gen_random_uuid(),
  experiment_id  uuid not null references public.experiments (id) on delete cascade,
  cycle_id       uuid not null references public.cycles (id) on delete cascade,
  side           text not null check (side in ('BUY', 'SELL')),
  quote_bid      numeric(28, 8) not null check (quote_bid > 0),
  quote_ask      numeric(28, 8) not null check (quote_ask >= quote_bid),
  quote_at       timestamptz not null,
  exec_price     numeric(28, 8) not null check (exec_price > 0),
  qty_btc        numeric(28, 8) not null check (qty_btc > 0),
  gross_usdt     numeric(28, 8) not null check (gross_usdt > 0),
  fee_usdt       numeric(28, 8) not null check (fee_usdt >= 0),
  fee_bps        numeric(10, 4) not null,
  slippage_bps   numeric(10, 4) not null,
  cash_after     numeric(28, 8) not null check (cash_after >= 0),
  btc_after      numeric(28, 8) not null check (btc_after >= 0),
  created_at     timestamptz not null,
  -- A cycle can never produce more than one fill.
  constraint fills_one_per_cycle unique (cycle_id)
);

create table public.ledger_entries (
  id             bigint generated always as identity primary key,
  experiment_id  uuid not null references public.experiments (id) on delete cascade,
  portfolio      text not null check (portfolio in ('strategy', 'benchmark')),
  cycle_id       uuid references public.cycles (id) on delete cascade,
  fill_id        uuid references public.fills (id) on delete cascade,
  kind           text not null check (kind in ('deposit', 'trade', 'fee')),
  asset          text not null check (asset in ('USDT', 'BTC')),
  amount         numeric(28, 8) not null,
  balance_after  numeric(28, 8) not null check (balance_after >= 0),
  created_at     timestamptz not null
);

create index ledger_entries_experiment_idx on public.ledger_entries (experiment_id, id);

create table public.equity_snapshots (
  id                    bigint generated always as identity primary key,
  experiment_id         uuid not null references public.experiments (id) on delete cascade,
  cycle_id              uuid references public.cycles (id) on delete cascade,
  taken_at              timestamptz not null,
  bid                   numeric(28, 8) not null check (bid > 0),
  strategy_cash_usdt    numeric(28, 8) not null,
  strategy_btc_qty      numeric(28, 8) not null,
  strategy_equity_usdt  numeric(28, 8) not null,
  benchmark_cash_usdt   numeric(28, 8) not null,
  benchmark_btc_qty     numeric(28, 8) not null,
  benchmark_equity_usdt numeric(28, 8) not null,
  constraint equity_snapshots_one_per_cycle unique (cycle_id)
);

create index equity_snapshots_experiment_idx on public.equity_snapshots (experiment_id, taken_at);

-- ---------------------------------------------------------------------------
-- Row level security: enabled everywhere, no policies.
-- ---------------------------------------------------------------------------
alter table public.experiments      enable row level security;
alter table public.cycles           enable row level security;
alter table public.fills            enable row level security;
alter table public.ledger_entries   enable row level security;
alter table public.equity_snapshots enable row level security;

revoke all on public.experiments, public.cycles, public.fills, public.ledger_entries, public.equity_snapshots
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.experiments, public.cycles, public.fills, public.ledger_entries, public.equity_snapshots
  to service_role;

-- ---------------------------------------------------------------------------
-- JSON helpers (numerics rendered as text)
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

create or replace function public.cycle_json(c public.cycles)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', c.id,
    'interval_open_at', c.interval_open_at,
    'interval_close_at', c.interval_close_at,
    'status', c.status,
    'trigger', c.trigger,
    'attempt', c.attempt,
    'lease_expires_at', c.lease_expires_at,
    'claimed_at', c.claimed_at,
    'finished_at', c.finished_at,
    'model', c.model,
    'prompt_version', c.prompt_version,
    'ai_action', c.ai_action,
    'ai_rationale', c.ai_rationale,
    'ai_calls', c.ai_calls,
    'input_tokens', c.input_tokens,
    'cached_input_tokens', c.cached_input_tokens,
    'output_tokens', c.output_tokens,
    'reasoning_tokens', c.reasoning_tokens,
    'total_tokens', c.total_tokens,
    'usage_reported', c.usage_reported,
    'executed_action', c.executed_action,
    'outcome_code', c.outcome_code,
    'error_message', c.error_message,
    'retryable', c.retryable,
    'quote_bid', c.quote_bid::text,
    'quote_ask', c.quote_ask::text,
    'quote_at', c.quote_at,
    'fill', (
      select jsonb_build_object(
        'side', f.side,
        'exec_price', f.exec_price::text,
        'qty_btc', f.qty_btc::text,
        'gross_usdt', f.gross_usdt::text,
        'fee_usdt', f.fee_usdt::text,
        'cash_after', f.cash_after::text,
        'btc_after', f.btc_after::text
      )
      from public.fills f
      where f.cycle_id = c.id
    )
  );
$$;

-- Latest completed interval and its processing deadline for an experiment.
create or replace function public.current_interval(
  p_interval_seconds integer,
  p_grace_seconds integer,
  p_now timestamptz,
  out interval_open_at timestamptz,
  out interval_close_at timestamptz,
  out deadline_at timestamptz
)
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select
    to_timestamp(floor(extract(epoch from p_now) / p_interval_seconds) * p_interval_seconds - p_interval_seconds),
    to_timestamp(floor(extract(epoch from p_now) / p_interval_seconds) * p_interval_seconds),
    to_timestamp(floor(extract(epoch from p_now) / p_interval_seconds) * p_interval_seconds + p_grace_seconds);
$$;

-- ---------------------------------------------------------------------------
-- start_experiment
-- ---------------------------------------------------------------------------
-- Creates the experiment, funds the strategy portfolio and buys the benchmark's BTC
-- once, all from the same fresh quote and in one transaction.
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

  if exists (
    select 1 from public.experiments
    where owner_id = p_owner_id and status in ('running', 'paused')
  ) then
    return jsonb_build_object('ok', false, 'reason', 'already_active');
  end if;

  if v_initial is null or v_initial <= 0 or v_max_age is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_config');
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
    owner_id, status, started_at,
    initial_cash_usdt, trade_notional_usdt, min_trade_usdt, fee_bps, slippage_bps,
    grace_seconds, max_quote_age_seconds, model, prompt_version,
    cash_usdt, btc_qty,
    benchmark_cash_usdt, benchmark_btc_qty, benchmark_entry_price,
    benchmark_entry_gross_usdt, benchmark_entry_fee_usdt,
    start_bid, start_ask, start_quote_at
  ) values (
    p_owner_id, 'running', v_now,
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
-- set_experiment_status (pause / resume)
-- ---------------------------------------------------------------------------
create or replace function public.set_experiment_status(p_owner_id uuid, p_action text)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := public.bot_now();
  v_exp public.experiments%rowtype;
begin
  if p_action not in ('pause', 'resume') then
    raise exception 'invalid action';
  end if;

  select * into v_exp
  from public.experiments
  where owner_id = p_owner_id and status in ('running', 'paused')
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
  else
    if v_exp.status <> 'paused' then
      return jsonb_build_object('ok', false, 'reason', 'not_paused');
    end if;
    update public.experiments set status = 'running', paused_at = null
    where id = v_exp.id returning * into v_exp;
  end if;

  return jsonb_build_object('ok', true, 'experiment', public.experiment_json(v_exp));
end;
$$;

-- ---------------------------------------------------------------------------
-- claim_cycle
-- ---------------------------------------------------------------------------
-- Claims the latest completed four-hour UTC interval. The unique key
-- (experiment, symbol, interval_open_at) plus the experiment row lock guarantee that
-- overlapping scheduled/manual calls resolve to one cycle row. A claim is a lease:
-- if the worker dies, the lease expires and a later call may take it over (new token),
-- which makes every write from the old worker a no-op.
create or replace function public.claim_cycle(
  p_owner_id uuid,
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
  where owner_id = p_owner_id and status in ('running', 'paused')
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
-- record_ai_result
-- ---------------------------------------------------------------------------
-- Persists one model call (successful or not) for a cycle. Requires a live lease.
create or replace function public.record_ai_result(
  p_cycle_id uuid,
  p_lease_token uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_now    timestamptz := public.bot_now();
  v_cycle  public.cycles%rowtype;
  v_usage  jsonb := p_payload->'usage';
  v_action text := p_payload->>'action';
begin
  select * into v_cycle from public.cycles where id = p_cycle_id for update;

  if not found
     or v_cycle.status <> 'claimed'
     or v_cycle.lease_token is distinct from p_lease_token
     or v_cycle.lease_expires_at < v_now then
    return jsonb_build_object('ok', false, 'reason', 'lease_lost');
  end if;

  if v_action is not null and v_action not in ('BUY', 'SELL', 'HOLD') then
    raise exception 'invalid action';
  end if;

  update public.cycles
  set model = p_payload->>'model',
      prompt_version = p_payload->>'prompt_version',
      input_snapshot = p_payload->'input_snapshot',
      ai_response = p_payload->'response',
      ai_started_at = (p_payload->>'started_at')::timestamptz,
      ai_finished_at = (p_payload->>'finished_at')::timestamptz,
      ai_action = v_action,
      ai_rationale = left(p_payload->>'rationale', 2000),
      ai_calls = ai_calls + 1,
      input_tokens = input_tokens + coalesce((v_usage->>'input_tokens')::bigint, 0),
      cached_input_tokens = cached_input_tokens + coalesce((v_usage->>'cached_input_tokens')::bigint, 0),
      output_tokens = output_tokens + coalesce((v_usage->>'output_tokens')::bigint, 0),
      reasoning_tokens = reasoning_tokens + coalesce((v_usage->>'reasoning_tokens')::bigint, 0),
      total_tokens = total_tokens + coalesce((v_usage->>'total_tokens')::bigint, 0),
      usage_reported = usage_reported or (v_usage is not null and jsonb_typeof(v_usage) = 'object')
  where id = p_cycle_id;

  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- finalize_cycle
-- ---------------------------------------------------------------------------
-- Finalizes the decision, optional fill, balance changes, valuation and cycle status
-- in ONE transaction. The lease, the owner, the experiment state and every number of
-- the proposed fill are re-checked here; the application is not trusted to have
-- checked them. A worker whose lease was superseded gets {ok:false, lease_lost} and
-- nothing is written.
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
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', 'BTC',  v_qty, v_btc, v_now);
    else
      insert into public.ledger_entries
        (experiment_id, portfolio, cycle_id, fill_id, kind, asset, amount, balance_after, created_at)
      values
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', 'USDT', v_gross, v_exp.cash_usdt + v_gross, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'fee',   'USDT', -v_fee, v_cash, v_now),
        (v_exp.id, 'strategy', v_cycle.id, v_fill_id, 'trade', 'BTC',  -v_qty, v_btc, v_now);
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
-- get_dashboard (single read used by the private dashboard)
-- ---------------------------------------------------------------------------
create or replace function public.get_dashboard(p_owner_id uuid, p_cycle_limit integer default 100)
returns jsonb
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_now    timestamptz := public.bot_now();
  v_exp    public.experiments%rowtype;
  v_iv     record;
  v_cycle  public.cycles%rowtype;
  v_reason text;
  v_limit  integer := least(greatest(coalesce(p_cycle_limit, 100), 1), 500);
begin
  select * into v_exp
  from public.experiments
  where owner_id = p_owner_id
  order by (status in ('running', 'paused')) desc, created_at desc
  limit 1;

  if not found then
    return jsonb_build_object('now', v_now, 'experiment', null);
  end if;

  select * into v_iv from public.current_interval(v_exp.interval_seconds, v_exp.grace_seconds, v_now);

  select * into v_cycle
  from public.cycles
  where experiment_id = v_exp.id and symbol = v_exp.symbol and interval_open_at = v_iv.interval_open_at;

  v_reason := case
    when v_exp.status = 'ended' then 'ended'
    when v_exp.status = 'paused' then 'paused'
    when v_iv.interval_close_at < v_exp.started_at then 'before_start'
    when v_now > v_iv.deadline_at then 'window_closed'
    when v_cycle.id is null then 'eligible'
    when v_cycle.status = 'claimed' and v_cycle.lease_expires_at >= v_now then 'in_progress'
    when v_cycle.status = 'claimed' then 'eligible'
    when v_cycle.status = 'failed' and v_cycle.retryable then 'eligible'
    else 'already_done'
  end;

  return jsonb_build_object(
    'now', v_now,
    'experiment', public.experiment_json(v_exp),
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
        'calls_without_usage', count(*) filter (where c.ai_calls > 0 and not c.usage_reported)
      )
      from public.cycles c
      where c.experiment_id = v_exp.id
    ) || (
      select jsonb_build_object(
        'trade_count', count(*),
        'fees_usdt', coalesce(sum(f.fee_usdt), 0)::text
      )
      from public.fills f
      where f.experiment_id = v_exp.id
    ),
    'cycles', coalesce((
      select jsonb_agg(public.cycle_json(c) order by c.interval_close_at desc)
      from (
        select * from public.cycles
        where experiment_id = v_exp.id
        order by interval_close_at desc
        limit v_limit
      ) c
    ), '[]'::jsonb),
    'snapshots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'taken_at', s.taken_at,
        'bid', s.bid::text,
        'strategy_equity_usdt', s.strategy_equity_usdt::text,
        'benchmark_equity_usdt', s.benchmark_equity_usdt::text
      ) order by s.taken_at, s.id)
      from public.equity_snapshots s
      where s.experiment_id = v_exp.id
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Function privileges: server (service_role) only.
-- ---------------------------------------------------------------------------
revoke execute on function public.bot_now() from public, anon, authenticated;
revoke execute on function public.experiment_json(public.experiments) from public, anon, authenticated;
revoke execute on function public.cycle_json(public.cycles) from public, anon, authenticated;
revoke execute on function public.current_interval(integer, integer, timestamptz) from public, anon, authenticated;
revoke execute on function public.start_experiment(uuid, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke execute on function public.set_experiment_status(uuid, text) from public, anon, authenticated;
revoke execute on function public.claim_cycle(uuid, text, integer, integer) from public, anon, authenticated;
revoke execute on function public.record_ai_result(uuid, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.finalize_cycle(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.get_dashboard(uuid, integer) from public, anon, authenticated;

grant execute on function public.bot_now() to service_role;
grant execute on function public.experiment_json(public.experiments) to service_role;
grant execute on function public.cycle_json(public.cycles) to service_role;
grant execute on function public.current_interval(integer, integer, timestamptz) to service_role;
grant execute on function public.start_experiment(uuid, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.set_experiment_status(uuid, text) to service_role;
grant execute on function public.claim_cycle(uuid, text, integer, integer) to service_role;
grant execute on function public.record_ai_result(uuid, uuid, jsonb) to service_role;
grant execute on function public.finalize_cycle(uuid, uuid, uuid, jsonb) to service_role;
grant execute on function public.get_dashboard(uuid, integer) to service_role;
