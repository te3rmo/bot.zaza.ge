"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { postJson } from "./api";

const RUN_OUTCOME: Record<string, string> = {
  finished: "ციკლი დასრულდა. იხილე ჟურნალი.",
  already_done: "ამ ინტერვალის ციკლი უკვე დასრულებული იყო. ახალი გარიგება არ შექმნილა.",
  in_progress: "ამ ინტერვალის ციკლი უკვე მუშავდება.",
  paused: "ექსპერიმენტი შეჩერებულია.",
  before_start: "ბოლო ინტერვალი ექსპერიმენტის დაწყებამდე დაიხურა.",
  window_closed: "დამუშავების ფანჯარა დახურულია. დაელოდე შემდეგ ინტერვალს.",
  no_experiment: "აქტიური ექსპერიმენტი არ არსებობს.",
  lease_lost: "ციკლი სხვა გაშვებამ გადაიბარა. ეს გაშვება არაფერს წერს.",
};

interface Props {
  status: "none" | "running" | "paused" | "ended";
  runEligible: boolean;
  runHint: string;
}

export function Controls({ status, runEligible, runHint }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function act(name: string, path: string, body: unknown, success: (data: Record<string, unknown>) => string) {
    setBusy(name);
    setMessage(null);
    const result = await postJson(path, body);
    setBusy(null);
    if (result.status === 401) {
      router.replace("/login");
      return;
    }
    setMessage(
      result.ok
        ? { kind: "ok", text: success(result.data) }
        : { kind: "error", text: typeof result.data.message === "string" ? result.data.message : "მოქმედება ვერ შესრულდა." },
    );
    router.refresh();
  }

  const experiment = (action: "start" | "pause" | "resume", text: string) =>
    act(action, "/api/experiment", { action }, () => text);

  return (
    <div>
      <div className="controls">
        {status === "none" || status === "ended" ? (
          <button className="primary" disabled={busy !== null} onClick={() => experiment("start", "ექსპერიმენტი დაიწყო 1 000 ვირტუალური USDT-ით.")}>
            {busy === "start" ? "იწყება…" : "დაწყება"}
          </button>
        ) : null}
        {status === "running" ? (
          <button disabled={busy !== null} onClick={() => experiment("pause", "ექსპერიმენტი შეჩერდა. ახალი გარიგებები არ შესრულდება.")}>
            {busy === "pause" ? "ჩერდება…" : "შეჩერება"}
          </button>
        ) : null}
        {status === "paused" ? (
          <button className="primary" disabled={busy !== null} onClick={() => experiment("resume", "ექსპერიმენტი გაგრძელდა.")}>
            {busy === "resume" ? "გრძელდება…" : "გაგრძელება"}
          </button>
        ) : null}
        {status === "running" || status === "paused" ? (
          <button
            disabled={busy !== null || !runEligible}
            onClick={() =>
              act("run", "/api/cycle/run", {}, (data) => RUN_OUTCOME[String(data.outcome)] ?? "მოთხოვნა დამუშავდა.")
            }
          >
            {busy === "run" ? "მუშავდება… (1 წუთამდე)" : "ახლავე გაშვება"}
          </button>
        ) : null}
      </div>
      {status === "running" || status === "paused" ? <p className="muted small" style={{ marginTop: 8 }}>{runHint}</p> : null}
      {message ? <div className={`notice ${message.kind}`} role="status">{message.text}</div> : null}
    </div>
  );
}

export function LogoutButton() {
  const router = useRouter();
  return (
    <button
      className="link"
      onClick={async () => {
        await postJson("/api/auth/logout");
        router.replace("/login");
        router.refresh();
      }}
    >
      გასვლა
    </button>
  );
}
