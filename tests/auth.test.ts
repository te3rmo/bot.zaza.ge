import { describe, expect, it } from "vitest";
import { checkSameOrigin, isOwner, verifyBearer } from "@/lib/auth/policy";
import { sanitizeMessage } from "@/lib/sanitize";

const OWNER = "11111111-1111-4111-8111-111111111111";
const SECRET = "a-cron-secret-that-is-at-least-32-chars-long";

describe("owner check", () => {
  it("accepts only the configured owner id", () => {
    expect(isOwner(OWNER, OWNER)).toBe(true);
    expect(isOwner(OWNER.toUpperCase(), OWNER)).toBe(true);
    expect(isOwner("22222222-2222-4222-8222-222222222222", OWNER)).toBe(false);
    expect(isOwner(undefined, OWNER)).toBe(false);
    expect(isOwner(null, OWNER)).toBe(false);
    expect(isOwner("", OWNER)).toBe(false);
  });
});

describe("cron bearer secret", () => {
  it("rejects missing, malformed and wrong secrets", () => {
    expect(verifyBearer(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(verifyBearer(null, SECRET)).toBe(false);
    expect(verifyBearer("", SECRET)).toBe(false);
    expect(verifyBearer(SECRET, SECRET)).toBe(false);
    expect(verifyBearer(`Basic ${SECRET}`, SECRET)).toBe(false);
    expect(verifyBearer(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(verifyBearer(`Bearer ${SECRET.slice(0, -1)}`, SECRET)).toBe(false);
    expect(verifyBearer("Bearer ", "")).toBe(false);
  });
});

describe("cross-site request protection", () => {
  const good = { host: "bot.example.com", origin: "https://bot.example.com", "x-requested-with": "bot-dashboard" };

  it("accepts a same-origin request carrying the custom header", () => {
    expect(checkSameOrigin(new Headers(good))).toEqual({ ok: true });
    expect(checkSameOrigin(new Headers({ ...good, "sec-fetch-site": "same-origin" }))).toEqual({ ok: true });
  });

  it("rejects cross-site, header-less and origin-less requests", () => {
    expect(checkSameOrigin(new Headers({ ...good, origin: "https://evil.example" }))).toMatchObject({ ok: false, reason: "origin_mismatch" });
    expect(checkSameOrigin(new Headers({ ...good, "sec-fetch-site": "cross-site" }))).toMatchObject({ ok: false, reason: "cross_site" });
    expect(checkSameOrigin(new Headers({ host: good.host, origin: good.origin }))).toMatchObject({ ok: false, reason: "missing_csrf_header" });
    expect(checkSameOrigin(new Headers({ host: good.host, "x-requested-with": "bot-dashboard" }))).toMatchObject({ ok: false, reason: "missing_origin" });
    expect(checkSameOrigin(new Headers({ ...good, origin: "null" }))).toMatchObject({ ok: false });
  });
});

describe("sanitizeMessage", () => {
  it("removes credentials from text that could reach logs or the database", () => {
    const text = sanitizeMessage("failed with Bearer abc.def-123 and key sk-proj-ABCDEFGH12345678 and sb_secret_abcdef123456");
    expect(text).not.toContain("abc.def-123");
    expect(text).not.toContain("sk-proj-ABCDEFGH12345678");
    expect(text).not.toContain("sb_secret_abcdef123456");
    expect(sanitizeMessage("x".repeat(1000)).length).toBeLessThanOrEqual(301);
  });
});
