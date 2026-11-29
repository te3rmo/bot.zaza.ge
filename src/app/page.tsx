import Link from "next/link";
import { redirect } from "next/navigation";
import { AutoRefresh } from "@/components/AutoRefresh";
import { CandleChart } from "@/components/CandleChart";
import { ConnectivityCheck } from "@/components/ConnectivityCheck";
import { Controls, LogoutButton, StartButton } from "@/components/Controls";
import { EquityChart } from "@/components/EquityChart";
import { Journal } from "@/components/Journal";
import { getOwnerSession } from "@/lib/auth/session";
import { buildCandleRows, type CandleRow } from "@/lib/chart";
import { ConfigError, getAiPricing, getNewExperimentConfig, isAuthConfigured, type AiPricing } from "@/lib/config";
import type { Dashboard, ExperimentView } from "@/lib/db/repo";
import { formatAmount, formatBtc, formatPercent, formatSigned, trend } from "@/lib/format";
import { ELIGIBILITY_TEXT } from "@/lib/labels";
import { parseCandles } from "@/lib/market/candles";
import { MarketDataError } from "@/lib/market/errors";
import { computeMetrics, type DashboardMetrics } from "@/lib/metrics";
import { sanitizeMessage } from "@/lib/sanitize";
import { getMarket, getRepo } from "@/lib/server/container";
import { baseAsset, getStrategy, STRATEGIES, strategyLabel } from "@/lib/strategies";
import { formatTbilisi, nextScheduledRun } from "@/lib/time";
import { D, type Quote } from "@/lib/trading/math";

export const maxDuration = 30;
// Private, per-request page: never prerender or cache it.
export const dynamic = "force-dynamic";

function Header() {
  return (
    <div className="topbar">
      <div className="title">
        <h1>AI სავაჭრო ბოტი</h1>
        <span className="paper-badge">Paper Trading</span>
      </div>
      <LogoutButton />
    </div>
  );
}

function StatusBadge({ status }: { status: "running" | "paused" | "ended" }) {
  if (status === "running") return <span className="status-badge status-running">მუშაობს</span>;
  if (status === "paused") return <span className="status-badge status-paused">შეჩერებულია</span>;
  return <span className="status-badge">დასრულებულია</span>;
}

function Problem({ title, detail }: { title: string; detail: string }) {
  return (
    <>
      <Header />
      <div className="panel">
        <h2>{title}</h2>
        <div className="notice error">{detail}</div>
      </div>
      <div className="panel">
        <ConnectivityCheck />
      </div>
    </>
  );
}

function describeNewExperiment(): string {
  try {
    const config = getNewExperimentConfig(STRATEGIES.find((strategy) => !strategy.retired) ?? STRATEGIES[0]!);
    return `ახალი ექსპერიმენტის პირობები: საკომისიო ${config.fee_bps} bps თითო მხარეს, slippage ${config.slippage_bps} bps, მოდელი ${config.model}.`;
  } catch (error) {
    return error instanceof ConfigError ? `კონფიგურაცია არასრულია: ${error.message}` : "კონფიგურაცია ვერ წაიკითხა.";
  }
}

/** Strategy return minus buy-and-hold return, as a fraction. */
function edge(metrics: DashboardMetrics): string {
  return new D(metrics.strategy.netReturn).minus(metrics.benchmark.netReturn).toFixed(6);
}

function Comparison({
  rows,
  selectedId,
}: {
  rows: Array<{ view: ExperimentView; metrics: DashboardMetrics }>;
  selectedId: string | null;
}) {
  const live = new Set(
    rows.filter((row) => row.view.experiment.status !== "ended").map((row) => row.view.experiment.strategy_key),
  );
  const available = STRATEGIES.filter((strategy) => !strategy.retired && !live.has(strategy.key));

  return (
    <div className="panel">
      <h2>სტრატეგიების შედარება</h2>
      {rows.length > 0 ? (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>სტრატეგია</th>
                <th className="right">მოგება / ზარალი (USDT)</th>
                <th className="right">უკუგება</th>
                <th className="right">ყიდვა და შენახვა</th>
                <th className="right">სხვაობა</th>
                <th className="right">გარიგებები</th>
                <th className="right">AI ხარჯი (USD)</th>
              </tr>
            </thead>
            <tbody className="num">
              {rows.map(({ view, metrics }) => (
                <tr key={view.experiment.id}>
                  <td>
                    <Link href={`/?e=${view.experiment.id}`} style={{ color: "inherit", fontWeight: view.experiment.id === selectedId ? 700 : 400 }}>
                      {strategyLabel(view.experiment.strategy_key)}
                    </Link>{" "}
                    <StatusBadge status={view.experiment.status} />
                  </td>
                  <td className={`right ${trend(metrics.cashOut.pnlUsdt)}`}>{formatSigned(metrics.cashOut.pnlUsdt)}</td>
                  <td className={`right ${trend(metrics.strategy.netReturn)}`}>{formatPercent(metrics.strategy.netReturn)}</td>
                  <td className={`right ${trend(metrics.benchmark.netReturn)}`}>{formatPercent(metrics.benchmark.netReturn)}</td>
                  <td className={`right ${trend(edge(metrics))}`}>{formatPercent(edge(metrics))}</td>
                  <td className="right">{metrics.tradeCount}</td>
                  <td className="right">{metrics.ai.costUsd === null ? "უცნობია" : formatAmount(metrics.ai.costUsd, 4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>აქ ჯერ არც ერთი გაშვებული ექსპერიმენტი, გადაწყვეტილება ან გარიგება არ არსებობს.</p>
      )}
      <p className="muted small" style={{ marginTop: 10 }}>
        „მოგება / ზარალი“ არის თანხა, რომელსაც მოიგებდი ან წააგებდი, ეს რეალური ფული რომ ყოფილიყო და დარჩენილი პოზიციაც ახლავე გაგეყიდა (გაყიდვის ხარჯის ჩათვლით, AI-ის ხარჯის გარეშე).
        თითო სტრატეგიას თავისი 1 000 ვირტუალური USDT და თავისი „ყიდვა და შენახვა“ პორტფელი აქვს, რომელიც მისი დაწყების მომენტის ფასით იყიდა იმავე მონეტას (BTC ან ETH).
        ამიტომ სტრატეგიები ერთმანეთს „სხვაობით“ შეადარე (სტრატეგიის უკუგებას გამოკლებული მისივე „ყიდვა და შენახვა“) და არა კაპიტალით:
        სხვადასხვა დროს დაწყებულებს სხვადასხვა საწყისი ფასი აქვთ.
      </p>

      {available.length > 0 ? (
        <>
          <h2 style={{ marginTop: 16 }}>გასაშვები სტრატეგიები</h2>
          <table>
            <tbody>
              {available.map((strategy) => (
                <tr key={strategy.key}>
                  <td>
                    <strong>{strategy.label}</strong>
                    <div className="muted small">{strategy.description}</div>
                  </td>
                  <td className="right">
                    <StartButton strategy={strategy.key} label={strategy.label} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small" style={{ marginTop: 10 }}>
            „დაწყება“ ქმნის ექსპერიმენტს 1 000 ვირტუალური USDT-ით, სტრატეგიაში მითითებულ spot წყვილზე (BTCUSDT ან ETHUSDT). რეალური ფული, ბირჟის გასაღებები და რეალური ორდერები არ გამოიყენება. {describeNewExperiment()}
          </p>
        </>
      ) : null}
    </div>
  );
}

function Detail({
  view,
  metrics,
  pricing,
  now,
  nowIso,
  liveError,
  candleRows,
  candleError,
}: {
  candleRows: CandleRow[] | null;
  candleError: string | null;
  view: ExperimentView;
  metrics: DashboardMetrics;
  pricing: AiPricing;
  now: Date;
  nowIso: string;
  liveError: string | null;
}) {
  const { experiment, eligibility, cycles, snapshots, totals } = view;
  const intervalMs = experiment.interval_seconds * 1000;
  const candleLabel =
    experiment.interval_seconds === 900 ? "15-წუთიანი" : experiment.interval_seconds === 3600 ? "1-საათიანი" : "4-საათიანი";
  const base = baseAsset(experiment.symbol);
  const ended = experiment.status === "ended";

  return (
    <>
      <div className="panel">
        <div className="title" style={{ marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>{strategyLabel(experiment.strategy_key)}</h2>
          <StatusBadge status={experiment.status} />
        </div>
        {experiment.auto_end_at && !ended ? (
          <p className="muted small">ეს ექსპერიმენტი დროში შეზღუდულია და ავტომატურად დასრულდება {formatTbilisi(experiment.auto_end_at, true)}-ის შემდეგ პირველ გაშვებაზე.</p>
        ) : null}
        {ended ? (
          <p className="muted small">დასრულდა {formatTbilisi(experiment.ended_at)}-ზე. ქვემოთ ნაჩვენებია ბოლო შენახული შეფასება; ის აღარ იცვლება.</p>
        ) : null}
        <Controls
          experimentId={experiment.id}
          status={experiment.status}
          runEligible={eligibility.eligible}
          runHint={`${ELIGIBILITY_TEXT[eligibility.reason]} ბოლო ${candleLabel} სანთელი დაიხურა ${formatTbilisi(eligibility.interval_close_at, true)}-ზე, დამუშავება შესაძლებელია ${formatTbilisi(eligibility.deadline_at, true)}-მდე.`}
        />
      </div>

      <div className="panel">
        <h2>{ended ? "საბოლოო შედეგი" : "შედეგი ამ მომენტში"}</h2>
        <p style={{ fontSize: 18 }}>
          რეალური ფული რომ ყოფილიყო, {formatAmount(experiment.initial_cash_usdt)} USDT-დან{" "}
          {ended ? "" : "ახლა რომ გაჩერებულიყავი, "}
          <strong className={trend(metrics.cashOut.pnlUsdt)}>
            {new D(metrics.cashOut.pnlUsdt).gt(0) ? "მოიგებდი" : new D(metrics.cashOut.pnlUsdt).lt(0) ? "წააგებდი" : "არც მოიგებდი და არც წააგებდი:"}{" "}
            {formatAmount(new D(metrics.cashOut.pnlUsdt).abs().toFixed(8))} USDT
          </strong>
          . ხელში დაგრჩებოდა {formatAmount(metrics.cashOut.valueUsdt)} USDT.
        </p>
        <ul className="plain muted small">
          <li>
            AI-ის ხარჯის გამოკლებით:{" "}
            {metrics.cashOut.pnlAfterAiCostUsdt === null
              ? "უცნობია (მოდელის ფასები მითითებული არ არის)"
              : `${formatSigned(metrics.cashOut.pnlAfterAiCostUsdt)} USDT (AI დაჯდა ${formatAmount(metrics.ai.costUsdt, 4)} USDT)`}
            .
          </li>
          <li>
            {new D(metrics.strategy.btcQty).gt(0)
              ? `ჩათვლილია, რომ დარჩენილ ${formatBtc(metrics.strategy.btcQty)} ${base}-ს ${ended ? "ბოლო შენახული" : "ახლანდელი"} bid ფასით გაყიდდი; გაყიდვა დაჯდებოდა ${formatAmount(metrics.cashOut.exitCostUsdt, 4)} USDT (slippage და საკომისიო).`
              : `ღია პოზიცია არ არის, მთელი თანხა USDT-შია.`}
          </li>
          <li>
            იმავე პერიოდში {base}-ის უბრალოდ ყიდვა და შენახვა მოგცემდა {formatSigned(new D(metrics.benchmark.equityUsdt).minus(experiment.initial_cash_usdt).toFixed(8))} USDT-ს (გაყიდვის ხარჯის გარეშე).
          </li>
          <li>ეს სიმულაციაა: რეალურ ბირჟაზე ფასი, საკომისიო და შესრულება განსხვავებული იქნებოდა, ამიტომ ციფრი მიახლოებითია.</li>
        </ul>
      </div>

      <div className="grid">
        <div className="card">
          <div className="label">AI სტრატეგიის კაპიტალი</div>
          <div className="value">{formatAmount(metrics.strategy.equityUsdt)} USDT</div>
          <div className={`sub ${trend(metrics.strategy.netReturn)}`}>{formatPercent(metrics.strategy.netReturn)} საწყისთან</div>
        </div>
        <div className="card">
          <div className="label">ყიდვა და შენახვა ({base})</div>
          <div className="value">{formatAmount(metrics.benchmark.equityUsdt)} USDT</div>
          <div className={`sub ${trend(metrics.benchmark.netReturn)}`}>{formatPercent(metrics.benchmark.netReturn)} საწყისთან</div>
        </div>
        <div className="card">
          <div className="label">თავისუფალი ბალანსი</div>
          <div className="value">{formatAmount(metrics.strategy.cashUsdt)} USDT</div>
          <div className="sub">ვირტუალური</div>
        </div>
        <div className="card">
          <div className="label">{base} პოზიცია</div>
          <div className="value">{formatBtc(metrics.strategy.btcQty)}</div>
          <div className="sub">≈ {formatAmount(metrics.strategy.btcValueUsdt)} USDT (bid-ით)</div>
        </div>
        <div className="card">
          <div className="label">{base} ფასი (bid)</div>
          <div className="value">{formatAmount(metrics.valuation.bid)}</div>
          <div className="sub">
            {formatTbilisi(metrics.valuation.at)} · {metrics.valuation.source === "live" ? "ცოცხალი" : `ბოლო შენახული${liveError ? ` (ცოცხალი ფასი მიუწვდომელია: ${liveError})` : ""}`}
          </div>
        </div>
        <div className="card">
          <div className="label">განრიგი</div>
          <div className="value" style={{ fontSize: 16 }}>
            შემდეგი: {experiment.status === "running" ? formatTbilisi(nextScheduledRun(now, intervalMs), true) : "—"}
          </div>
          <div className="sub">ბოლო გაშვება: {totals.last_cycle_at ? formatTbilisi(totals.last_cycle_at, true) : "ჯერ არ ყოფილა"}</div>
        </div>
      </div>

      <div className="panel">
        <h2>{base}-ის სანთლები და გადაწყვეტილებები</h2>
        {candleRows ? (
          <CandleChart rows={candleRows} base={base} startedAt={experiment.started_at} />
        ) : (
          <p className="muted">სანთლების გრაფიკი ახლა მიუწვდომელია{candleError ? ` (${candleError})` : ""}. დანარჩენი მონაცემები ბაზიდანაა და სწორია.</p>
        )}
      </div>

      <div className="panel">
        <h2>კაპიტალის შედარება</h2>
        <EquityChart points={snapshots} base={base} />
      </div>

      <div className="panel">
        <h2>შედეგები</h2>
        <table>
          <thead>
            <tr>
              <th>მაჩვენებელი</th>
              <th className="right">AI სტრატეგია</th>
              <th className="right">ყიდვა და შენახვა</th>
            </tr>
          </thead>
          <tbody className="num">
            <tr>
              <td>კაპიტალი (USDT)</td>
              <td className="right">{formatAmount(metrics.strategy.equityUsdt)}</td>
              <td className="right">{formatAmount(metrics.benchmark.equityUsdt)}</td>
            </tr>
            <tr>
              <td>წმინდა სავაჭრო უკუგება</td>
              <td className={`right ${trend(metrics.strategy.netReturn)}`}>{formatPercent(metrics.strategy.netReturn)}</td>
              <td className={`right ${trend(metrics.benchmark.netReturn)}`}>{formatPercent(metrics.benchmark.netReturn)}</td>
            </tr>
            <tr>
              <td>მაქსიმალური ვარდნა (პიკიდან)</td>
              <td className="right">{formatPercent(metrics.strategy.maxDrawdown, false)}</td>
              <td className="right">{formatPercent(metrics.benchmark.maxDrawdown, false)}</td>
            </tr>
            <tr>
              <td>სავაჭრო საკომისიოები (USDT)</td>
              <td className="right">{formatAmount(metrics.feesUsdt, 4)}</td>
              <td className="right">{formatAmount(experiment.benchmark_entry_fee_usdt, 4)}</td>
            </tr>
            <tr>
              <td>გარიგებების რაოდენობა</td>
              <td className="right">{metrics.tradeCount}</td>
              <td className="right">1</td>
            </tr>
            <tr>
              <td>AI-ის სავარაუდო ხარჯი (USD)</td>
              <td className="right">
                {metrics.ai.costUsd === null ? "უცნობია" : `${metrics.ai.incomplete ? "≥ " : ""}${formatAmount(metrics.ai.costUsd, 4)}`}
              </td>
              <td className="right">—</td>
            </tr>
            <tr>
              <td>უკუგება AI-ის ხარჯის შემდეგ</td>
              <td className={`right ${trend(metrics.netReturnAfterAiCost)}`}>{formatPercent(metrics.netReturnAfterAiCost)}</td>
              <td className="right">—</td>
            </tr>
          </tbody>
        </table>
        <p className="muted small" style={{ marginTop: 10 }}>
          AI გამოძახებები: {metrics.ai.calls} · შემავალი ტოკენები: {metrics.ai.inputTokens} (აქედან ქეშირებული {metrics.ai.cachedInputTokens}) · გამომავალი: {metrics.ai.outputTokens}.{" "}
          {metrics.ai.costUsd === null
            ? "ხარჯი უცნობია, რადგან მოდელის ფასები (OPENAI_PRICE_INPUT_USD_PER_1M, OPENAI_PRICE_OUTPUT_USD_PER_1M) მითითებული არ არის."
            : `ფასები: შემავალი ${pricing.inputUsdPer1M} USD / 1 მლნ ტოკენი, გამომავალი ${pricing.outputUsdPer1M} USD / 1 მლნ ტოკენი. დაშვება: 1 USD = ${pricing.usdToUsdt} USDT.`}
          {metrics.ai.incomplete ? " ზოგ გამოძახებაზე OpenAI-მ მოხმარება არ დააბრუნა, ამიტომ ხარჯი ქვედა ზღვარია." : ""}
        </p>
      </div>

      <div className="panel">
        <h2>სიმულაციის დაშვებები</h2>
        <ul className="plain muted small">
          <li>ეს არის paper trading: ფული ვირტუალურია, რეალური ორდერები არ იგზავნება, ბირჟის გასაღებები არ გამოიყენება.</li>
          <li>ყიდვა სრულდება ask ფასზე, გაყიდვა bid ფასზე; ორივეს ემატება არასასურველი slippage {experiment.slippage_bps} bps და საკომისიო {experiment.fee_bps} bps თითო მხარეს. ეს დაშვებებია და არა ბირჟის რეალური პირობები.</li>
          <li>ერთი გადაწყვეტილება: ყიდვა მაქსიმუმ {formatAmount(experiment.trade_notional_usdt)} USDT (საკომისიოს ჩათვლით), გაყიდვა მაქსიმუმ {formatAmount(experiment.trade_notional_usdt)} USDT-ის {base}. ზომას კოდი ადგენს და არა მოდელი.</li>
          <li>ორივე პორტფელი ფასდება ერთსა და იმავე დროს, ერთი და იმავე bid ფასით. გასვლის (ლიკვიდაციის) ჰიპოთეტური ხარჯები კაპიტალში ჩათვლილი არ არის, არც ერთ პორტფელში.</li>
          <li>„ყიდვა და შენახვა“ დაწყებისას ერთხელ ყიდულობს {base}-ს {formatAmount(experiment.initial_cash_usdt)} USDT-ით იმავე ask + slippage + საკომისიო პირობებით (შესვლის ფასი {formatAmount(experiment.benchmark_entry_price)} USDT).</li>
          <li>ვარდნა ითვლება მხოლოდ შენახულ შეფასებებზე (დაწყება და ყოველი ციკლი), ამიტომ შუალედური რყევები მასში არ ჩანს.</li>
          <li>ციკლი მუშავდება {candleLabel} UTC სანთლის დახურვიდან {Math.round(experiment.grace_seconds / 60)} წუთის განმავლობაში. გამოტოვებული ციკლები უკანა თარიღით არ სრულდება.</li>
          <li>წყვილი: {experiment.symbol} · დაწყება: {formatTbilisi(experiment.started_at)} · მოდელი: {experiment.model} · პრომპტი: {experiment.prompt_version} · დრო ყველგან თბილისისაა.</li>
        </ul>
      </div>

      <div className="panel">
        <h2>გადაწყვეტილებების ჟურნალი</h2>
        <Journal cycles={cycles} nowIso={nowIso} base={base} />
        {totals.cycles > cycles.length ? (
          <p className="muted small" style={{ marginTop: 10 }}>ნაჩვენებია ბოლო {cycles.length} ჩანაწერი {totals.cycles}-დან.</p>
        ) : null}
      </div>
    </>
  );
}

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ e?: string | string[] }> }) {
  if (!isAuthConfigured()) redirect("/login");
  const session = await getOwnerSession();
  if (!session) redirect("/login");

  let data: Dashboard;
  try {
    data = await getRepo().getDashboard(session.ownerId);
  } catch (error) {
    console.error(`[dashboard] ${error instanceof Error ? error.name : "Error"}: ${sanitizeMessage(error)}`);
    return (
      <Problem
        title="მონაცემები ვერ ჩაიტვირთა"
        detail={error instanceof ConfigError ? error.message : "მონაცემთა ბაზასთან კავშირი ვერ მოხერხდა. შეამოწმე მიგრაციები და SUPABASE_SECRET_KEY."}
      />
    );
  }

  // One fresh quote per traded pair. Ended experiments are NOT revalued: their result
  // is frozen at their last stored valuation.
  const liveSymbols = [...new Set(data.experiments.filter((view) => view.experiment.status !== "ended").map((view) => view.experiment.symbol))];
  const fetched = await Promise.all(
    liveSymbols.map(async (symbol): Promise<{ symbol: string; quote: Quote | null; error: string | null }> => {
      try {
        return { symbol, quote: await getMarket(4_000).fetchQuote(symbol), error: null };
      } catch (error) {
        return { symbol, quote: null, error: error instanceof MarketDataError ? error.code : "MARKET_ERROR" };
      }
    }),
  );
  const quotes = new Map<string, Quote>();
  for (const item of fetched) if (item.quote) quotes.set(item.symbol, item.quote);
  const liveError = fetched.find((item) => item.error)?.error ?? null;

  const pricing = getAiPricing();
  // Running experiments first, then paused, then finished. Inside a group the fastest
  // candles come first (they change most often), then the newest. The first row is the
  // one opened by default.
  const statusRank = { running: 0, paused: 1, ended: 2 } as const;
  const rows = data.experiments
    .map((view) => ({
      view,
      metrics: computeMetrics(
        view,
        view.experiment.status === "ended" ? null : (quotes.get(view.experiment.symbol) ?? null),
        pricing,
      ),
    }))
    .sort(
      (a, b) =>
        statusRank[a.view.experiment.status] - statusRank[b.view.experiment.status] ||
        a.view.experiment.interval_seconds - b.view.experiment.interval_seconds ||
        new Date(b.view.experiment.started_at).getTime() - new Date(a.view.experiment.started_at).getTime(),
    );
  const requested = (await searchParams).e;
  const requestedId = Array.isArray(requested) ? requested[0] : requested;
  const selected = rows.find((row) => row.view.experiment.id === requestedId) ?? rows[0] ?? null;

  // Candles for the selected experiment's chart. Display only; a failure here never
  // affects the numbers above, which all come from the database.
  let candleRows: CandleRow[] | null = null;
  let candleError: string | null = null;
  if (selected) {
    const { experiment, cycles, snapshots } = selected.view;
    const strategy = getStrategy(experiment.strategy_key);
    const intervalMs = experiment.interval_seconds * 1000;
    if (strategy) {
      try {
        // A finished experiment is drawn around its own period, not around "now".
        const endTime = experiment.ended_at ? new Date(experiment.ended_at).getTime() + 2 * intervalMs : undefined;
        const raw = await getMarket(4_000).fetchKlines(strategy.klineInterval, experiment.symbol, endTime);
        candleRows = buildCandleRows(parseCandles(raw, intervalMs), cycles, snapshots, intervalMs);
      } catch (error) {
        candleError = error instanceof MarketDataError ? error.code : "MARKET_ERROR";
      }
    }
  }

  return (
    <>
      <Header />
      <AutoRefresh seconds={15} renderedAt={new Date().toISOString()} />
      <Comparison rows={rows} selectedId={selected?.view.experiment.id ?? null} />
      {data.ended_count > 0 ? (
        <p className="muted small" style={{ margin: "-8px 0 16px" }}>ერთი გადაწყვეტილების გარეშე დასრულებული ექსპერიმენტები: {data.ended_count} (ინახება ბაზაში, აქ არ ჩანს).</p>
      ) : null}
      {selected ? (
        <Detail
          view={selected.view}
          metrics={selected.metrics}
          pricing={pricing}
          now={new Date(data.now)}
          nowIso={data.now}
          liveError={liveError}
          candleRows={candleRows}
          candleError={candleError}
        />
      ) : null}
      <div className="panel">
        <ConnectivityCheck />
      </div>
    </>
  );
}
