"use client";

import { useState } from "react";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

interface Report {
  ok: boolean;
  function_region?: string;
  vercel_env?: string;
  binance_base_url?: string;
  checks?: Check[];
  message?: string;
}

const NAMES: Record<string, string> = {
  binance_time: "Binance: სერვერის დრო",
  binance_klines: "Binance: 4სთ სანთლები",
  binance_book_ticker: "Binance: bid/ask",
  supabase_database: "Supabase: მონაცემთა ბაზა",
  openai_model: "OpenAI: მოდელზე წვდომა",
};

export function ConnectivityCheck() {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<Report | null>(null);

  async function run() {
    setBusy(true);
    setReport(null);
    try {
      const response = await fetch("/api/health/connectivity", { cache: "no-store", credentials: "same-origin" });
      setReport((await response.json()) as Report);
    } catch {
      setReport({ ok: false, message: "შემოწმება ვერ გაეშვა (ქსელის შეცდომა)." });
    }
    setBusy(false);
  }

  return (
    <div>
      <div className="controls">
        <button onClick={run} disabled={busy}>{busy ? "მოწმდება…" : "კავშირის შემოწმება"}</button>
        <span className="muted small">რეალური მოთხოვნები სერვერიდან Binance-ზე, Supabase-სა და OpenAI-ზე.</span>
      </div>
      {report ? (
        <div className={`notice ${report.ok ? "ok" : "error"}`}>
          {report.message ? <p>{report.message}</p> : null}
          {report.checks ? (
            <>
              <p className="small muted">
                გარემო: {report.vercel_env} · რეგიონი: {report.function_region} · {report.binance_base_url}
              </p>
              <ul className="plain">
                {report.checks.map((check) => (
                  <li key={check.name}>
                    {check.ok ? "✓" : "✗"} {NAMES[check.name] ?? check.name}: {check.detail} ({check.ms} ms)
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
