import { checkSameOrigin } from "@/lib/auth/policy";
import { createAuthClient, jsonError } from "@/lib/auth/session";
import { errorResponse, json } from "@/lib/server/respond";

export async function POST(request: Request) {
  try {
    if (!checkSameOrigin(request.headers).ok) return jsonError(403, "CROSS_SITE_REQUEST", "მოთხოვნა უარყოფილია.");
    const supabase = await createAuthClient();
    await supabase.auth.signOut();
    return json({ ok: true });
  } catch (error) {
    return errorResponse("auth/logout", error, { exposeConfig: false });
  }
}
