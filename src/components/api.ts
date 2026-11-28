/** Browser helper for same-origin JSON mutations (adds the CSRF header). */
export async function postJson(path: string, body: unknown = {}): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  try {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Requested-With": "bot-dashboard" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: response.ok && data.ok === true, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { message: "ქსელის შეცდომა. სცადე თავიდან." } };
  }
}
