// ─────────────────────────────────────────────────────────────────────────────
// RackMap — AGPL-3.0-only (core/open-source). See LICENSE at the repository root.
//
// EE hook registry (open core). The Enterprise-only sign-in enforcement hooks
// live in the separately-licensed `@inv/ee` package. The core must never
// statically import that package — a free/open-source install must physically
// contain no enterprise code — so `auth.ts` refers to these bindings instead
// of importing the hooks directly. `registerEnterprise()` (called at the end
// of `createApp()`, i.e. before the server ever serves or any test issues a
// request) swaps the no-op fallbacks for the real hooks. The auth hooks below
// resolve lazily per request, so bind order relative to better-auth's own
// module-side evaluation can never strand a stale no-op.
//
// Both defaults are fail-open no-ops: on an install without `@inv/ee` present
// every sign-in simply skips enterprise enforcement, which is the correct
// behaviour for a free install (no domain-enforcement or MFA-deadline policy
// can exist without the admin surfaces that write those policies).
// ─────────────────────────────────────────────────────────────────────────────

export interface SignInEnforcementHook {
  (ctx: any): Promise<void>;
}

const noop: SignInEnforcementHook = async () => {};

let signInEnforcementHook: SignInEnforcementHook = noop;
let signInEnforcementAfterHook: SignInEnforcementHook = noop;

/** Called by `registerEnterprise()` before the server starts serving. */
export function bindEnterpriseSignInEnforcement(hooks: {
  signIn: SignInEnforcementHook;
  signInAfter: SignInEnforcementHook;
}): void {
  signInEnforcementHook = hooks.signIn;
  signInEnforcementAfterHook = hooks.signInAfter;
}

/** Resolves the current (possibly no-op) before-hook. Used by `auth.ts`. */
export function resolveSignInEnforcement(): SignInEnforcementHook {
  return signInEnforcementHook;
}

/** Resolves the current (possibly no-op) after-hook. Used by `auth.ts`. */
export function resolveSignInEnforcementAfter(): SignInEnforcementHook {
  return signInEnforcementAfterHook;
}
