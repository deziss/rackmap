import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { Eye, EyeOff, Loader2, Sparkles } from "lucide-react";
import { RackMapLogo } from "@/components/rackmap-logo";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";

/**
 * Better Auth answers a request whose Origin is not trusted with 403 "Invalid origin" — two
 * words that read like a bug in the app rather than a line missing from .env. The operator is
 * usually the one hitting it, on their own install, at a hostname or LAN IP they never told
 * the server about, so name the origin and the variable that fixes it.
 */
function describeAuthError(
  error: { message?: string; code?: string; status?: number },
  fallback: string,
  t: Translate,
): string {
  if (error.code === "INVALID_ORIGIN" || error.status === 403) {
    const origin = typeof window === "undefined" ? "this address" : window.location.origin;
    return t("auth.msg_invalid_origin", { vars: { origin } });
  }
  return error.message ?? fallback;
}

export const Route = createFileRoute("/login")({
  component: LoginPage,
});

function LoginPage() {
  const router = useRouter();
  const t = useT();
  const [mode, setMode] = useState<"signin" | "register">("signin");
  // Self-registration is opt-in (ALLOW_SELF_SIGNUP). Ask the server before
  // offering a form that would only fail.
  const [allowSelfSignup, setAllowSelfSignup] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/public/config", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (!cancelled && cfg && typeof cfg.allowSelfSignup === "boolean") {
          setAllowSelfSignup(cfg.allowSelfSignup);
          if (!cfg.allowSelfSignup) setMode("signin");
        }
      })
      .catch(() => {
        /* keep registration hidden when the flag cannot be read */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const { error } = await authClient.signIn.email({ email, password });
      if (error) {
        toast.error(describeAuthError(error, t("auth.msg_signin_failed"), t));
        return;
      }
      await router.navigate({ to: "/" });
    } catch {
      toast.error(t("auth.msg_signin_failed"));
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const { error } = await authClient.signUp.email({ name, email, password });
      if (error) {
        toast.error(describeAuthError(error, t("auth.msg_register_failed"), t));
        return;
      }
      toast.success(t("auth.msg_register_ok"));
      await router.navigate({ to: "/" });
    } catch {
      toast.error(t("auth.msg_register_failed"));
    } finally {
      setLoading(false);
    }
  }

  const isRegister = mode === "register" && allowSelfSignup;

  return (
    <div className="mesh-bg relative flex min-h-screen items-center justify-center p-4 bg-background">
      <div className="w-full max-w-sm animate-fade-up">
        {/* Portal link pill */}
        <div className="flex justify-center mb-6">
          <Link
            to="/portal"
            className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3.5 py-1 text-xs font-medium text-primary hover:bg-primary/20 transition-all shadow-sm group"
          >
            <Sparkles className="h-3.5 w-3.5 text-primary group-hover:scale-110 transition-transform" />
            <span>{t("auth.pill_portal")}</span>
            <span className="text-primary/70">&rarr;</span>
          </Link>
        </div>

        {/* Logo */}
        <div className="flex flex-col items-center mb-8 gap-3">
          <RackMapLogo size={60} />
          <div className="text-center">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">RackMap</h1>
            <p className="text-sm text-muted-foreground mt-1">
              {isRegister ? t("auth.sub_register") : t("auth.sub_signin")}
            </p>
          </div>
        </div>

        {/* Glass card */}
        <div className="rounded-2xl border border-white/10 bg-card/80 backdrop-blur-xl shadow-2xl shadow-black/20 p-6">
          <form onSubmit={isRegister ? handleRegister : handleSignIn} className="space-y-5">
            {isRegister && (
              <div className="space-y-1.5">
                <Label htmlFor="name" className="text-sm font-medium">{t("auth.field_name")}</Label>
                <Input
                  id="name"
                  type="text"
                  autoComplete="name"
                  placeholder="Jane Smith"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={loading}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="email" className="text-sm font-medium">{t("auth.field_email")}</Label>
              <Input
                id="email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="password" className="text-sm font-medium">{t("auth.field_password")}</Label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={isRegister ? "new-password" : "current-password"}
                  placeholder="••••••••"
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={loading}
                  className="pr-9"
                />
                <button
                  type="button"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  onClick={() => setShowPassword((v) => !v)}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {isRegister ? t("auth.btn_register_loading") : t("auth.btn_signin_loading")}
                </>
              ) : (
                isRegister ? t("auth.btn_register") : t("auth.btn_signin")
              )}
            </Button>
          </form>
        </div>

        <p className="mt-4 text-center text-sm text-muted-foreground">
          {isRegister ? (
            <>
              {t("auth.link_have_account")}{" "}
              <button
                type="button"
                onClick={() => setMode("signin")}
                className="text-primary hover:underline font-medium"
              >
                {t("auth.btn_signin")}
              </button>
            </>
          ) : allowSelfSignup ? (
            <>
              {t("auth.link_no_account")}{" "}
              <button
                type="button"
                onClick={() => setMode("register")}
                className="text-primary hover:underline font-medium"
              >
                {t("auth.btn_switch_register")}
              </button>
            </>
          ) : (
            <>{t("auth.note_admin_created")}</>
          )}
        </p>

        <div className="mt-6 text-center">
          <Link
            to="/portal"
            className="text-xs text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1"
          >
            &larr; {t("auth.link_back_portal")}
          </Link>
        </div>
      </div>
    </div>
  );
}
