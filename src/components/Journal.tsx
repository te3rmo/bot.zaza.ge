import type { Cycle } from "@/lib/db/repo";
import { formatAmount } from "@/lib/format";
import { ACTION_LABEL, describeCycle } from "@/lib/labels";
import { formatTbilisi } from "@/lib/time";

export function Journal({ cycles, nowIso, base = "BTC" }: { cycles: Cycle[]; nowIso: string; base?: string }) {
  if (cycles.length === 0) {
    return (
      <p className="muted">
        ჩანაწერები ჯერ არ არის. პირველი გადაწყვეტილება გამოჩნდება შემდეგი სანთლის დახურვის შემდეგ.
      </p>
    );
  }

  return (
    <div className="journal">
      {cycles.map((cycle) => {
        const text = describeCycle(cycle, nowIso, base);
        return (
          <article className="entry" key={cycle.id}>
            <div className="entry-head">
              <strong className="num">{formatTbilisi(cycle.interval_close_at)}</strong>
              <span className={`tone tone-${text.tone}`}>{text.badge}</span>
            </div>
            <dl>
              <dt>AI-ის რჩევა</dt>
              <dd>
                {cycle.ai_action ? (
                  <>
                    <strong>{ACTION_LABEL[cycle.ai_action]}</strong> ({cycle.ai_action})
                  </>
                ) : (
                  <span className="muted">გადაწყვეტილება არ მიღებულა</span>
                )}
              </dd>
              {cycle.ai_rationale ? (
                <>
                  <dt>ახსნა</dt>
                  <dd>{cycle.ai_rationale}</dd>
                </>
              ) : null}
              <dt>რა მოხდა</dt>
              <dd>{text.happened}</dd>
              {cycle.quote_bid && cycle.quote_ask ? (
                <>
                  <dt>ფასი იმ მომენტში</dt>
                  <dd className="num">
                    bid {formatAmount(cycle.quote_bid)} / ask {formatAmount(cycle.quote_ask)} USDT
                  </dd>
                </>
              ) : null}
              {cycle.status === "failed" && cycle.error_message ? (
                <>
                  <dt>ტექნიკური დეტალი</dt>
                  <dd className="muted small">
                    {cycle.outcome_code}: {cycle.error_message}
                  </dd>
                </>
              ) : null}
              <dt>გაშვება</dt>
              <dd className="muted small">
                {cycle.trigger === "cron" ? "განრიგით" : "ხელით"}
                {cycle.attempt > 1 ? ` · მცდელობა ${cycle.attempt}` : ""}
                {cycle.model ? ` · ${cycle.model}` : ""}
                {cycle.ai_calls > 0 ? ` · ${cycle.input_tokens} + ${cycle.output_tokens} ტოკენი` : ""}
              </dd>
            </dl>
          </article>
        );
      })}
    </div>
  );
}
