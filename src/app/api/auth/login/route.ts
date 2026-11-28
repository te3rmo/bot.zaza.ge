import { z } from "zod";
import { checkSameOrigin, isOwner } from "@/lib/auth/policy";
import { createAuthClient, jsonError } from "@/lib/auth/session";
import { getOwnerId } from "@/lib/config";
import { errorResponse, json } from "@/lib/server/respond";

const bodySchema = z.object({ email: z.string().email().max(320), password: z.string().min(1).max(200) });

export async function POST(request: Request) {
  try {
    if (!checkSameOrigin(request.headers).ok) return jsonError(403, "CROSS_SITE_REQUEST", "მოთხოვნა უარყოფილია.");

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(400, "INVALID_INPUT", "შეიყვანე ელფოსტა და პაროლი.");

    const ownerId = getOwnerId();
    const supabase = await createAuthClient();
    const { data, error } = await supabase.auth.signInWithPassword(parsed.data);

    // One generic message for every failure, including "valid account but not the owner".
    if (error || !isOwner(data.user?.id, ownerId)) {
      if (!error) await supabase.auth.signOut();
      return jsonError(401, "INVALID_CREDENTIALS", "ელფოსტა ან პაროლი არასწორია.");
    }
    return json({ ok: true });
  } catch (error) {
    return errorResponse("auth/login", error, { exposeConfig: false });
  }
}
