import { formatAmount } from "@/lib/format";
import { formatTbilisi } from "@/lib/time";

interface Point {
  taken_at: string;
  strategy_equity_usdt: string;
  benchmark_equity_usdt: string;
}

const WIDTH = 640;
const HEIGHT = 240;
const PAD = { top: 12, right: 12, bottom: 26, left: 62 };

/** Two comparable equity lines drawn from the SAME sampled valuation points. */
export function EquityChart({ points, base = "BTC" }: { points: Point[]; base?: string }) {
  if (points.length < 2) {
    return <p className="muted">გრაფიკი გამოჩნდება, როცა მინიმუმ ორი შეფასება დაგროვდება (ახლა: {points.length}).</p>;
  }

  const times = points.map((point) => new Date(point.taken_at).getTime());
  const strategy = points.map((point) => Number(point.strategy_equity_usdt));
  const benchmark = points.map((point) => Number(point.benchmark_equity_usdt));
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  let minV = Math.min(...strategy, ...benchmark);
  let maxV = Math.max(...strategy, ...benchmark);
  const margin = Math.max((maxV - minV) * 0.08, 1);
  minV -= margin;
  maxV += margin;

  const x = (t: number) => PAD.left + ((t - minT) / Math.max(maxT - minT, 1)) * (WIDTH - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - (v - minV) / (maxV - minV)) * (HEIGHT - PAD.top - PAD.bottom);
  const path = (values: number[]) =>
    values.map((value, index) => `${index === 0 ? "M" : "L"}${x(times[index] as number).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  const ticks = [0, 0.5, 1].map((fraction) => minV + (maxV - minV) * fraction);

  return (
    <div>
      <div className="legend">
        <span><i style={{ background: "var(--strategy)" }} />AI სტრატეგია</span>
        <span><i style={{ background: "var(--benchmark)" }} />{base}-ის ყიდვა და შენახვა</span>
      </div>
      <svg className="chart" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={`კაპიტალის გრაფიკი: AI სტრატეგია და ${base}-ის ყიდვა-შენახვა`}>
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" strokeWidth="1" />
            <text x={PAD.left - 6} y={y(tick) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">
              {formatAmount(tick.toFixed(2), 0)}
            </text>
          </g>
        ))}
        <path d={path(benchmark)} fill="none" stroke="var(--benchmark)" strokeWidth="2" />
        <path d={path(strategy)} fill="none" stroke="var(--strategy)" strokeWidth="2" />
        <text x={PAD.left} y={HEIGHT - 6} fontSize="11" fill="var(--muted)">{formatTbilisi(points[0]?.taken_at, true)}</text>
        <text x={WIDTH - PAD.right} y={HEIGHT - 6} fontSize="11" fill="var(--muted)" textAnchor="end">
          {formatTbilisi(points[points.length - 1]?.taken_at, true)}
        </text>
      </svg>
      <p className="muted small">ერთეული: USDT. დრო: თბილისი. წერტილები: {points.length}.</p>
    </div>
  );
}
