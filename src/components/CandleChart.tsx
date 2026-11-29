import type { CandleRow } from "@/lib/chart";
import { formatAmount, formatSigned, trend } from "@/lib/format";
import { ACTION_LABEL } from "@/lib/labels";
import { formatTbilisi } from "@/lib/time";

const WIDTH = 720;
const PRICE_TOP = 14;
const PRICE_HEIGHT = 230;
const GAP = 26;
const PNL_HEIGHT = 70;
const HEIGHT = PRICE_TOP + PRICE_HEIGHT + GAP + PNL_HEIGHT + 22;
const LEFT = 62;
const RIGHT = 10;

function outcomeWord(row: CandleRow): string {
  const cycle = row.cycle;
  if (!cycle) return "გადაწყვეტილება არ ყოფილა";
  if (cycle.fill) return cycle.fill.side === "BUY" ? "იყიდა" : "გაიყიდა";
  if (cycle.status === "failed") return "ჩავარდა";
  if (cycle.status === "claimed") return "მუშავდება";
  if (cycle.ai_action === "HOLD") return "მოცდა";
  return cycle.ai_action ? `${ACTION_LABEL[cycle.ai_action]} ურჩია, არ შესრულდა` : "გარიგება არ ყოფილა";
}

/**
 * Candlestick chart of the traded pair with the experiment's decisions marked on the
 * candle they followed, and, underneath, how much the strategy's equity changed over
 * each candle. Hovering a candle shows its details.
 */
export function CandleChart({ rows, base, startedAt }: { rows: CandleRow[]; base: string; startedAt: string }) {
  if (rows.length === 0) return <p className="muted">სანთლების მონაცემები ცარიელია.</p>;

  const highs = rows.map((row) => row.candle.high);
  const lows = rows.map((row) => row.candle.low);
  let minPrice = Math.min(...lows);
  let maxPrice = Math.max(...highs);
  const pad = Math.max((maxPrice - minPrice) * 0.06, maxPrice * 0.0005);
  minPrice -= pad;
  maxPrice += pad;

  const slot = (WIDTH - LEFT - RIGHT) / rows.length;
  const body = Math.max(Math.min(slot * 0.62, 12), 1.5);
  const cx = (index: number) => LEFT + slot * (index + 0.5);
  const py = (price: number) => PRICE_TOP + (1 - (price - minPrice) / (maxPrice - minPrice)) * PRICE_HEIGHT;

  const deltas = rows.map((row) => (row.equityDelta === null ? null : Number(row.equityDelta)));
  const maxAbs = Math.max(0.01, ...deltas.map((delta) => Math.abs(delta ?? 0)));
  const pnlMid = PRICE_TOP + PRICE_HEIGHT + GAP + PNL_HEIGHT / 2;
  const pnlScale = (PNL_HEIGHT / 2 - 4) / maxAbs;

  const startMs = new Date(startedAt).getTime();
  const startIndex = rows.findIndex((row) => row.candle.closeTime >= startMs);
  const priceTicks = [0, 0.5, 1].map((fraction) => minPrice + (maxPrice - minPrice) * fraction);
  const decided = rows.filter((row) => row.cycle !== null);

  return (
    <div>
      <div className="legend">
        <span><i style={{ background: "var(--up)" }} />ზრდის სანთელი</span>
        <span><i style={{ background: "var(--down)" }} />ვარდნის სანთელი</span>
        <span>▲ იყიდა</span>
        <span>▼ გაიყიდა</span>
        <span>● მოცდა</span>
        <span>✕ ჩავარდა</span>
      </div>
      {/* On narrow screens the chart keeps a readable width and scrolls sideways. */}
      <div style={{ overflowX: "auto" }}>
      <svg className="chart" style={{ minWidth: 560 }} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={`${base}-ის სანთლების გრაფიკი გადაწყვეტილებებით და კაპიტალის ცვლილებით`}>
        {priceTicks.map((tick) => (
          <g key={tick}>
            <line x1={LEFT} x2={WIDTH - RIGHT} y1={py(tick)} y2={py(tick)} stroke="var(--border)" strokeWidth="1" />
            <text x={LEFT - 6} y={py(tick) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">
              {formatAmount(tick.toFixed(2), tick >= 10_000 ? 0 : 2)}
            </text>
          </g>
        ))}

        {startIndex > 0 ? (
          <g>
            <line x1={cx(startIndex) - slot / 2} x2={cx(startIndex) - slot / 2} y1={PRICE_TOP} y2={pnlMid + PNL_HEIGHT / 2} stroke="var(--accent)" strokeWidth="1" strokeDasharray="4 3" />
            <text x={cx(startIndex) - slot / 2 + 4} y={PRICE_TOP + 10} fontSize="11" fill="var(--accent)">დაწყება</text>
          </g>
        ) : null}

        <line x1={LEFT} x2={WIDTH - RIGHT} y1={pnlMid} y2={pnlMid} stroke="var(--border)" strokeWidth="1" />
        <text x={LEFT - 6} y={pnlMid + 4} textAnchor="end" fontSize="11" fill="var(--muted)">0</text>
        <text x={LEFT - 6} y={pnlMid - PNL_HEIGHT / 2 + 10} textAnchor="end" fontSize="10" fill="var(--muted)">+{maxAbs.toFixed(2)}</text>
        <text x={LEFT - 6} y={pnlMid + PNL_HEIGHT / 2 - 2} textAnchor="end" fontSize="10" fill="var(--muted)">-{maxAbs.toFixed(2)}</text>

        {rows.map((row, index) => {
          const { candle, cycle } = row;
          const rising = candle.close >= candle.open;
          const color = rising ? "var(--up)" : "var(--down)";
          const top = py(Math.max(candle.open, candle.close));
          const bottom = py(Math.min(candle.open, candle.close));
          const delta = deltas[index] ?? null;
          const x = cx(index);
          const title =
            `${formatTbilisi(new Date(candle.closeTime + 1), true)} · O ${formatAmount(String(candle.open))} H ${formatAmount(String(candle.high))} ` +
            `L ${formatAmount(String(candle.low))} C ${formatAmount(String(candle.close))} · ${outcomeWord(row)}` +
            (row.equityDelta === null ? "" : ` · კაპიტალი ${formatSigned(row.equityDelta)} USDT`);

          return (
            <g key={candle.openTime}>
              <title>{title}</title>
              {/* transparent hit area so the tooltip works across the whole column */}
              <rect x={x - slot / 2} y={PRICE_TOP} width={slot} height={pnlMid + PNL_HEIGHT / 2 - PRICE_TOP} fill="transparent" />
              <line x1={x} x2={x} y1={py(candle.high)} y2={py(candle.low)} stroke={color} strokeWidth="1" />
              <rect x={x - body / 2} y={top} width={body} height={Math.max(bottom - top, 1)} fill={color} />

              {cycle?.fill?.side === "BUY" ? (
                <text x={x} y={Math.min(py(candle.low) + 13, PRICE_TOP + PRICE_HEIGHT + 12)} textAnchor="middle" fontSize="12" fill="var(--up)">▲</text>
              ) : null}
              {cycle?.fill?.side === "SELL" ? (
                <text x={x} y={Math.max(py(candle.high) - 5, PRICE_TOP + 8)} textAnchor="middle" fontSize="12" fill="var(--down)">▼</text>
              ) : null}
              {cycle && !cycle.fill && cycle.status === "failed" ? (
                <text x={x} y={Math.max(py(candle.high) - 5, PRICE_TOP + 8)} textAnchor="middle" fontSize="11" fill="var(--warn)">✕</text>
              ) : null}
              {cycle && !cycle.fill && cycle.status !== "failed" ? (
                <circle cx={x} cy={Math.max(py(candle.high) - 7, PRICE_TOP + 4)} r="2" fill="var(--muted)" />
              ) : null}

              {delta !== null && delta !== 0 ? (
                <rect
                  x={x - body / 2}
                  y={delta > 0 ? pnlMid - delta * pnlScale : pnlMid}
                  width={body}
                  height={Math.max(Math.abs(delta) * pnlScale, 1)}
                  fill={delta > 0 ? "var(--up)" : "var(--down)"}
                />
              ) : null}
            </g>
          );
        })}

        <text x={LEFT} y={HEIGHT - 5} fontSize="11" fill="var(--muted)">{formatTbilisi(new Date((rows[0] as CandleRow).candle.openTime), true)}</text>
        <text x={WIDTH - RIGHT} y={HEIGHT - 5} fontSize="11" fill="var(--muted)" textAnchor="end">
          {formatTbilisi(new Date((rows[rows.length - 1] as CandleRow).candle.closeTime + 1), true)}
        </text>
      </svg>
      </div>
      <p className="muted small">
        ზედა ნაწილი: {base}-ის ფასი (USDT). ქვედა ზოლები: რამდენით შეიცვალა სტრატეგიის კაპიტალი იმ სანთელზე (მწვანე მოგება, წითელი ზარალი).
        ნიშანი დგას იმ სანთელზე, რომლის დახურვის შემდეგაც მიიღო AI-მ გადაწყვეტილება. დეტალისთვის მიიტანე კურსორი სანთელზე. დრო: თბილისი.
      </p>

      {decided.length > 0 ? (
        <div style={{ overflowX: "auto", marginTop: 12 }}>
          <table>
            <thead>
              <tr>
                <th>სანთლის დახურვა</th>
                <th className="right">დახურვის ფასი</th>
                <th>რა მოხდა</th>
                <th className="right">კაპიტალის ცვლილება (USDT)</th>
                <th className="right">კაპიტალი შემდეგ</th>
              </tr>
            </thead>
            <tbody className="num">
              {[...decided].reverse().map((row) => (
                <tr key={row.candle.openTime}>
                  <td>{formatTbilisi(new Date(row.candle.closeTime + 1), true)}</td>
                  <td className="right">{formatAmount(String(row.candle.close))}</td>
                  <td>{outcomeWord(row)}</td>
                  <td className={`right ${trend(row.equityDelta)}`}>{row.equityDelta === null ? "—" : formatSigned(row.equityDelta)}</td>
                  <td className="right">{row.equityAfter === null ? "—" : formatAmount(row.equityAfter)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted small">ამ სანთლებზე ჯერ არც ერთი გადაწყვეტილება არ მიღებულა.</p>
      )}
    </div>
  );
}
