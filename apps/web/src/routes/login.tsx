import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { signInWithPasskey, redeemOneTimeToken } from "@/lib/auth-admin-api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { Eye, EyeOff, Fingerprint, Loader2, LogIn, Sparkles } from "lucide-react";
import { RackMapLogo } from "@/components/rackmap-logo";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";

/** T4-AUTH: what the sign-in page may offer, from the unauthenticated config. */
interface PublicAuthConfig {
  allowSelfSignup?: boolean;
  passkeys?: boolean;
  sso?: { id: string; displayName: string }[];
}

/** Fragments never reach server logs, which is why SSO/passkey handoffs report
 *  through them (see sso.routes.ts). Map the codes to human sentences here —
 *  the raw values are fixed codes, never IdP text. */
const SSO_ERROR_TEXT: Record<string, string> = {
  "idp-refused": "Your identity provider refused the sign-in.",
  "missing-params": "The sign-in came back incomplete. Try again.",
  "unknown-or-expired-sso-attempt": "That sign-in attempt expired. Start again.",
};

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
  // offering a form that would only fail. T4-AUTH: the same config call also
  // carries the SSO buttons and the passkey flag.
  const [allowSelfSignup, setAllowSelfSignup] = useState(false);
  const [sso, setSso] = useState<{ id: string; displayName: string }[]>([]);
  const [passkeysEnabled, setPasskeysEnabled] = useState(false);
  const [hashNotice, setHashNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/public/config", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg: PublicAuthConfig | null) => {
        if (cancelled || !cfg) return;
        if (typeof cfg.allowSelfSignup === "boolean") {
          setAllowSelfSignup(cfg.allowSelfSignup);
          if (!cfg.allowSelfSignup) setMode("signin");
        }
        if (Array.isArray(cfg.sso)) setSso(cfg.sso);
        if (typeof cfg.passkeys === "boolean") setPasskeysEnabled(cfg.passkeys);
      })
      .catch(() => {
        /* keep registration hidden when the flag cannot be read */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // T4-AUTH handoff fragments: `#ott=` (SSO succeeded), `#ssoPending=1`
  // (JIT approval queue), `#ssoError=` (refusal). Redeem the OTP immediately,
  // then strip it so a refresh or a shared URL cannot replay a dead token.
  useEffect(() => {
    const hash = typeof window === "undefined" ? "" : window.location.hash;
    if (!hash) return;
    const params = new URLSearchParams(hash.replace(/^#/, ""));
    const ott = params.get("ott");
    const ssoError = params.get("ssoError");
    const pending = params.get("ssoPending");
    if (!ott && !ssoError && !pending) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (ssoError) setHashNotice(SSO_ERROR_TEXT[ssoError] ?? "Single sign-on failed. Try again or use another method.");
    else if (pending) setHashNotice("Your account is waiting for an administrator to approve it. You can sign in once it is approved.");
    else if (ott) {
      redeemOneTimeToken(ott)
        .then(() => void router.navigate({ to: "/" }))
        .catch(() => setHashNotice("That sign-in link expired. Start again."));
    }
  }, [router]);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);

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

  async function handlePasskeySignIn() {
    setPasskeyBusy(true);
    try {
      // Discoverable-credential mode: pass the typed email when present so an
      // account with many keys can narrow the prompt (the server filters by it).
      await signInWithPasskey(email.trim() || undefined);
      await router.navigate({ to: "/" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Passkey sign-in failed";
      if (!/cancel/i.test(msg)) toast.error(msg);
    } finally {
      setPasskeyBusy(false);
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

          {/* T4-AUTH: hash-delivered notices (SSO refusal / JIT approval queue) */}
          {hashNotice && (
            <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-600 dark:text-amber-400">
              {hashNotice}
            </div>
          )}

          {/* T4-AUTH: passwordless options. SSO buttons only render when an
              admin enabled a connection; passkeys are free on every plan. */}
          {!isRegister && (sso.length > 0 || passkeysEnabled) && (
            <div className="mt-5 space-y-2.5">
              {(sso.length > 0 || passkeysEnabled) && <div className="flex items-center gap-3 text-[11px] uppercase tracking-wide text-muted-foreground"><div className="h-px flex-1 bg-border" />or<div className="h-px flex-1 bg-border" /></div>}
              {sso.map((p) => (
                <Button
                  key={p.id}
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => {
                    const back = encodeURIComponent(window.location.pathname + window.location.search);
                    window.location.href = `/api/v1/public/sso/start/${encodeURIComponent(p.id)}?returnTo=${back}`;
                  }}
                >
                  <LogIn className="h-4 w-4 mr-2" />
                  Continue with {p.displayName}
                </Button>
              ))}
              {passkeysEnabled && (
                <Button type="button" variant="outline" className="w-full" disabled={passkeyBusy} onClick={() => void handlePasskeySignIn()}>
                  {passkeyBusy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Fingerprint className="h-4 w-4 mr-2" />}
                  Sign in with a passkey
                </Button>
              )}
            </div>
          )}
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
