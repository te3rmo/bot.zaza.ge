import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/config";
import { DatabaseError, type Rpc } from "./rpc";

let cached: SupabaseClient | null = null;

function adminClient(): SupabaseClient {
  // Re-evaluated on every call so the preview-isolation guard cannot be bypassed by caching.
  const { url, secretKey } = getSupabaseAdminConfig();
  cached ??= createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store", signal: init?.signal ?? AbortSignal.timeout(10_000) }) },
  });
  return cached;
}

/** Service-role RPC port. Only ever constructed on the server. */
export function createSupabaseRpc(): Rpc {
  return {
    async call(fn, args) {
      const { data, error } = await adminClient().rpc(fn, args);
      if (error) {
        // Postgres/PostgREST codes are safe to keep; messages may echo parameters, so they are dropped.
        throw new DatabaseError(`Database call ${fn} failed${error.code ? ` (${error.code})` : ""}.`);
      }
      return data as unknown;
    },
  };
}
