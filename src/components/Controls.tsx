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

type Message = { kind: "ok" | "error"; text: string } | null;

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);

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

  return { busy, message, act };
}

/** Starts a new experiment for one strategy preset. */
export function StartButton({ strategy, label }: { strategy: string; label: string }) {
  const { busy, message, act } = useAction();
  return (
    <span>
      <button
        className="primary"
        disabled={busy !== null}
        onClick={() => act("start", "/api/experiment", { action: "start", strategy }, () => `„${label}“ დაიწყო 1 000 ვირტუალური USDT-ით.`)}
      >
        {busy ? "იწყება…" : "დაწყება"}
      </button>
      {message ? <span className={`notice ${message.kind}`} role="status" style={{ display: "inline-block", marginLeft: 8 }}>{message.text}</span> : null}
    </span>
  );
}

interface Props {
  experimentId: string;
  status: "running" | "paused" | "ended";
  runEligible: boolean;
  runHint: string;
}

/** Pause, resume, run now and end for one experiment. */
export function Controls({ experimentId, status, runEligible, runHint }: Props) {
  const { busy, message, act } = useAction();
  const mutate = (action: "pause" | "resume" | "end", text: string) =>
    act(action, "/api/experiment", { action, experiment_id: experimentId }, () => text);

  if (status === "ended") return null;

  return (
    <div>
      <div className="controls">
        {status === "running" ? (
          <button disabled={busy !== null} onClick={() => mutate("pause", "ექსპერიმენტი შეჩერდა. ახალი გარიგებები არ შესრულდება.")}>
            {busy === "pause" ? "ჩერდება…" : "შეჩერება"}
          </button>
        ) : (
          <button className="primary" disabled={busy !== null} onClick={() => mutate("resume", "ექსპერიმენტი გაგრძელდა.")}>
            {busy === "resume" ? "გრძელდება…" : "გაგრძელება"}
          </button>
        )}
        <button
          disabled={busy !== null || !runEligible}
          onClick={() =>
            act("run", "/api/cycle/run", { experiment_id: experimentId }, (data) => RUN_OUTCOME[String(data.outcome)] ?? "მოთხოვნა დამუშავდა.")
          }
        >
          {busy === "run" ? "მუშავდება… (1 წუთამდე)" : "ახლავე გაშვება"}
        </button>
        <button
          className="link"
          disabled={busy !== null}
          onClick={() => {
            if (window.confirm("ექსპერიმენტი სამუდამოდ დასრულდება და ვაჭრობას აღარ გააგრძელებს. ისტორია ბაზაში დარჩება. გავაგრძელო?")) {
              void mutate("end", "ექსპერიმენტი დასრულდა.");
            }
          }}
        >
          დასრულება
        </button>
      </div>
      <p className="muted small" style={{ marginTop: 8 }}>{runHint}</p>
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
