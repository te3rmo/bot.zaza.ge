import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getOwnerId, getSupabaseAuthConfig } from "@/lib/config";
import { checkSameOrigin, isOwner } from "./policy";

/** Cookie-bound Supabase client (publishable key). Used only for Auth. */
export async function createAuthClient() {
  const cookieStore = await cookies();
  const { url, publishableKey } = getSupabaseAuthConfig();
  return createServerClient(url, publishableKey, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (toSet) => {
        try {
          for (const { name, value, options } of toSet) cookieStore.set(name, value, options);
        } catch {
          // Server Components cannot write cookies; the proxy refreshes the session instead.
        }
      },
    },
  });
}

/**
 * Returns the owner's user id only if the request carries a session that the
 * Supabase Auth server confirms AND that user is the configured owner.
 */
export async function getOwnerSession(): Promise<{ ownerId: string } | null> {
  const ownerId = getOwnerId();
  const supabase = await createAuthClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !isOwner(data.user?.id, ownerId)) return null;
  return { ownerId };
}

export function jsonError(status: number, code: string, message: string): NextResponse {
  return NextResponse.json({ ok: false, code, message }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Guard for browser mutations: same-origin + verified owner. */
export async function requireOwnerMutation(request: Request): Promise<{ ownerId: string } | NextResponse> {
  const origin = checkSameOrigin(request.headers);
  if (!origin.ok) return jsonError(403, "CROSS_SITE_REQUEST", "მოთხოვნა უარყოფილია.");
  const session = await getOwnerSession();
  if (!session) return jsonError(401, "UNAUTHORIZED", "საჭიროა ავტორიზაცია.");
  return session;
}
