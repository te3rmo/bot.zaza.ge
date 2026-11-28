import { redirect } from "next/navigation";
import { LoginForm } from "@/components/LoginForm";
import { getOwnerSession } from "@/lib/auth/session";
import { isAuthConfigured } from "@/lib/config";

export const metadata = { title: "შესვლა · BTC Paper Trading" };
// Private, per-request page: never prerender or cache it.
export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const configured = isAuthConfigured();
  if (configured && (await getOwnerSession())) redirect("/");

  return (
    <div className="login panel">
      <div className="title" style={{ marginBottom: 12 }}>
        <h1>BTC ბოტი</h1>
        <span className="paper-badge">Paper Trading</span>
      </div>
      <p className="muted small">პირადი დაფა. რეგისტრაცია გამორთულია, შესვლა მხოლოდ მფლობელს შეუძლია.</p>
      {configured ? (
        <LoginForm />
      ) : (
        <div className="notice error">
          სერვერი ჯერ არ არის გამართული: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY და OWNER_USER_ID ცვლადები აკლია.
        </div>
      )}
    </div>
  );
}
