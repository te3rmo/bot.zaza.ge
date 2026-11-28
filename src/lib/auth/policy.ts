import { createHash, timingSafeEqual } from "node:crypto";

/** Pure authorization rules, kept free of framework code so they can be tested directly. */

export const CSRF_HEADER = "x-requested-with";
export const CSRF_HEADER_VALUE = "bot-dashboard";

export function isOwner(userId: string | null | undefined, ownerId: string): boolean {
  return typeof userId === "string" && userId.length > 0 && userId.toLowerCase() === ownerId.toLowerCase();
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time check of an `Authorization: Bearer <secret>` header. */
export function verifyBearer(header: string | null | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  const match = /^Bearer (.+)$/.exec(header);
  if (!match) return false;
  return timingSafeEqual(digest(match[1] as string), digest(secret));
}

export type OriginCheck = { ok: true } | { ok: false; reason: string };

/**
 * Cross-site request protection for cookie-authenticated mutations:
 *   1. a custom header that a cross-site HTML form cannot send,
 *   2. an Origin header that must match the host the request was sent to,
 *   3. Sec-Fetch-Site, when the browser provides it, must be same-origin.
 * Session cookies are additionally SameSite=Lax.
 */
export function checkSameOrigin(headers: Headers): OriginCheck {
  if (headers.get(CSRF_HEADER) !== CSRF_HEADER_VALUE) return { ok: false, reason: "missing_csrf_header" };

  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") return { ok: false, reason: "cross_site" };

  const origin = headers.get("origin");
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (!origin || !host) return { ok: false, reason: "missing_origin" };
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return { ok: false, reason: "invalid_origin" };
  }
  if (originHost.toLowerCase() !== host.toLowerCase()) return { ok: false, reason: "origin_mismatch" };
  return { ok: true };
}
