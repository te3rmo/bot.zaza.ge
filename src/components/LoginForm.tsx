"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { postJson } from "./api";

export function LoginForm() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const result = await postJson("/api/auth/login", { email: form.get("email"), password: form.get("password") });
    if (result.ok) {
      router.replace("/");
      router.refresh();
      return;
    }
    setBusy(false);
    setError(typeof result.data.message === "string" ? result.data.message : "შესვლა ვერ მოხერხდა.");
  }

  return (
    <form onSubmit={onSubmit}>
      <label htmlFor="email">ელფოსტა</label>
      <input id="email" name="email" type="email" autoComplete="username" required />
      <label htmlFor="password">პაროლი</label>
      <input id="password" name="password" type="password" autoComplete="current-password" required />
      <div className="controls" style={{ marginTop: 16 }}>
        <button className="primary" type="submit" disabled={busy}>
          {busy ? "მიმდინარეობს…" : "შესვლა"}
        </button>
      </div>
      {error ? <div className="notice error" role="alert">{error}</div> : null}
    </form>
  );
}
