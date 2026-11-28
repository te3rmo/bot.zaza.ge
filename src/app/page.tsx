import { redirect } from "next/navigation";
import { ConnectivityCheck } from "@/components/ConnectivityCheck";
import { Controls, LogoutButton } from "@/components/Controls";
import { EquityChart } from "@/components/EquityChart";
import { Journal } from "@/components/Journal";
import { getOwnerSession } from "@/lib/auth/session";
import { ConfigError, getAiPricing, getNewExperimentConfig, isAuthConfigured } from "@/lib/config";
import type { Dashboard } from "@/lib/db/repo";
import { formatAmount, formatBtc, formatPercent, trend } from "@/lib/format";
import { ELIGIBILITY_TEXT } from "@/lib/labels";
import { MarketDataError } from "@/lib/market/errors";
import { computeMetrics } from "@/lib/metrics";
import { sanitizeMessage } from "@/lib/sanitize";
import { getMarket, getRepo } from "@/lib/server/container";
import { formatTbilisi, nextScheduledRun } from "@/lib/time";
import type { Quote } from "@/lib/trading/math";

export const maxDuration = 30;
// Private, per-request page: never prerender or cache it.
export const dynamic = "force-dynamic";

function Header({ status }: { status?: "running" | "paused" | "ended" }) {
  return (
    <div className="topbar">
      <div className="title">
        <h1>BTCUSDT AI ბოტი</h1>
        <span className="paper-badge">Paper Trading</span>
        {status === "running" ? <span className="status-badge status-running">მუშაობს</span> : null}
        {status === "paused" ? <span className="status-badge status-paused">შეჩერებულია</span> : null}
        {status === "ended" ? <span className="status-badge">დასრულებულია</span> : null}
      </div>
      <LogoutButton />
    </div>
  );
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
    const config = getNewExperimentConfig();
    return `საკომისიო ${config.fee_bps} bps თითო მხარეს, slippage ${config.slippage_bps} bps, მოდელი ${config.model}.`;
  } catch (error) {
    return error instanceof ConfigError ? `კონფიგურაცია არასრულია: ${error.message}` : "კონფიგურაცია ვერ წაიკითხა.";
  }
}

export default async function DashboardPage() {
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

  const now = new Date(data.now);
  const nextRun = nextScheduledRun(now);

  if (data.experiment === null) {
    return (
      <>
        <Header />
        <div className="panel">
          <h2>ექსპერიმენტი ჯერ არ დაწყებულა</h2>
          <p>აქ ჯერ არც ერთი გადაწყვეტილება, გარიგება ან შეფასება არ არსებობს.</p>
          <p className="muted small">
            „დაწყება“ შექმნის ექსპერიმენტს 1 000 ვირტუალური USDT-ით მხოლოდ BTCUSDT spot წყვილზე და იმავე ფასით
            იყიდის შესადარებელ „ყიდვა და შენახვა“ პორტფელს. რეალური ფული, ბირჟის გასაღებები და რეალური ორდერები არ გამოიყენება.
          </p>
          <p className="muted small">{describeNewExperiment()}</p>
          <Controls status="none" runEligible={false} runHint="" />
        </div>
        <div className="panel">
          <ConnectivityCheck />
        </div>
      </>
    );
  }

  let liveQuote: Quote | null = null;
  let liveError: string | null = null;
  try {
    liveQuote = await getMarket(4_000).fetchQuote();
  } catch (error) {
    liveError = error instanceof MarketDataError ? error.code : "MARKET_ERROR";
  }

  const { experiment, eligibility, cycles, snapshots } = data;
  const pricing = getAiPricing();
  const metrics = computeMetrics(data, liveQuote, pricing);
  const lastCycle = cycles[0];
  const active = experiment.status === "running" || experiment.status === "paused";

  return (
    <>
      <Header status={experiment.status} />

      <div className="panel">
        <Controls
          status={experiment.status}
          runEligible={eligibility.eligible}
          runHint={`${ELIGIBILITY_TEXT[eligibility.reason]} ინტერვალი დაიხურა ${formatTbilisi(eligibility.interval_close_at, true)}-ზე, დამუშავება შესაძლებელია ${formatTbilisi(eligibility.deadline_at, true)}-მდე.`}
        />
      </div>

      <div className="grid">
        <div className="card">
          <div className="label">AI სტრატეგიის კაპიტალი</div>
          <div className="value">{formatAmount(metrics.strategy.equityUsdt)} USDT</div>
          <div className={`sub ${trend(metrics.strategy.netReturn)}`}>{formatPercent(metrics.strategy.netReturn)} საწყისთან</div>
        </div>
        <div className="card">
          <div className="label">ყიდვა და შენახვა (BTC)</div>
          <div className="value">{formatAmount(metrics.benchmark.equityUsdt)} USDT</div>
          <div className={`sub ${trend(metrics.benchmark.netReturn)}`}>{formatPercent(metrics.benchmark.netReturn)} საწყისთან</div>
        </div>
        <div className="card">
          <div className="label">თავისუფალი ბალანსი</div>
          <div className="value">{formatAmount(metrics.strategy.cashUsdt)} USDT</div>
          <div className="sub">ვირტუალური</div>
        </div>
        <div className="card">
          <div className="label">BTC პოზიცია</div>
          <div className="value">{formatBtc(metrics.strategy.btcQty)}</div>
          <div className="sub">≈ {formatAmount(metrics.strategy.btcValueUsdt)} USDT (bid-ით)</div>
        </div>
        <div className="card">
          <div className="label">BTC ფასი (bid)</div>
          <div className="value">{formatAmount(metrics.valuation.bid)}</div>
          <div className="sub">
            {formatTbilisi(metrics.valuation.at)} · {metrics.valuation.source === "live" ? "ცოცხალი" : `ბოლო შენახული${liveError ? ` (ცოცხალი ფასი მიუწვდომელია: ${liveError})` : ""}`}
          </div>
        </div>
        <div className="card">
          <div className="label">განრიგი</div>
          <div className="value" style={{ fontSize: 16 }}>
            შემდეგი: {active && experiment.status === "running" ? formatTbilisi(nextRun, true) : "—"}
          </div>
          <div className="sub">ბოლო გაშვება: {lastCycle ? formatTbilisi(lastCycle.finished_at ?? lastCycle.claimed_at, true) : "ჯერ არ ყოფილა"}</div>
        </div>
      </div>

      <div className="panel">
        <h2>კაპიტალის შედარება</h2>
        <EquityChart points={snapshots} />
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
          <li>ერთი გადაწყვეტილება: ყიდვა მაქსიმუმ {formatAmount(experiment.trade_notional_usdt)} USDT (საკომისიოს ჩათვლით), გაყიდვა მაქსიმუმ {formatAmount(experiment.trade_notional_usdt)} USDT-ის BTC. ზომას კოდი ადგენს და არა მოდელი.</li>
          <li>ორივე პორტფელი ფასდება ერთსა და იმავე დროს, ერთი და იმავე bid ფასით. გასვლის (ლიკვიდაციის) ჰიპოთეტური ხარჯები კაპიტალში ჩათვლილი არ არის, არც ერთ პორტფელში.</li>
          <li>„ყიდვა და შენახვა“ დაწყებისას ერთხელ ყიდულობს BTC-ს {formatAmount(experiment.initial_cash_usdt)} USDT-ით იმავე ask + slippage + საკომისიო პირობებით (შესვლის ფასი {formatAmount(experiment.benchmark_entry_price)} USDT).</li>
          <li>ვარდნა ითვლება მხოლოდ შენახულ შეფასებებზე (დაწყება და ყოველი ციკლი), ამიტომ შუალედური რყევები მასში არ ჩანს.</li>
          <li>ციკლი მუშავდება 4-საათიანი UTC სანთლის დახურვიდან {Math.round(experiment.grace_seconds / 60)} წუთის განმავლობაში. გამოტოვებული ციკლები უკანა თარიღით არ სრულდება.</li>
          <li>დაწყება: {formatTbilisi(experiment.started_at)} · მოდელი: {experiment.model} · პრომპტი: {experiment.prompt_version} · დრო ყველგან თბილისისაა.</li>
        </ul>
      </div>

      <div className="panel">
        <h2>გადაწყვეტილებების ჟურნალი</h2>
        <Journal cycles={cycles} nowIso={data.now} />
      </div>

      <div className="panel">
        <ConnectivityCheck />
      </div>
    </>
  );
}
