"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

const timeFormat = new Intl.DateTimeFormat("ka-GE", {
  timeZone: "Asia/Tbilisi",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Re-renders the server page on a timer, so prices, candles, decisions and trades
 * appear without a manual reload. It pauses while the tab is hidden and refreshes
 * at once when the tab becomes visible again.
 */
export function AutoRefresh({ seconds, renderedAt }: { seconds: number; renderedAt: string }) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    if (!enabled) return;
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = window.setInterval(refreshIfVisible, seconds * 1000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [enabled, seconds, router]);

  return (
    <p className="muted small" style={{ margin: "-8px 0 12px", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <span
        aria-hidden="true"
        style={{ width: 8, height: 8, borderRadius: 999, background: enabled ? "var(--up)" : "var(--muted)", display: "inline-block" }}
      />
      <span>
        {enabled ? `ცოცხალი რეჟიმი: ახლდება ყოველ ${seconds} წამში.` : "ავტომატური განახლება გამორთულია."} ბოლო განახლება:{" "}
        <span className="num">{timeFormat.format(new Date(renderedAt))}</span>
      </span>
      <button className="link" onClick={() => setEnabled((value) => !value)}>
        {enabled ? "გამორთვა" : "ჩართვა"}
      </button>
    </p>
  );
}
