// ─────────────────────────────────────────────────────────────────────────────
// RackMap — AGPL-3.0-only (core/open-source). See LICENSE at the repository root.
//
// The ONE place the open core reaches toward the commercially-licensed `ee/`
// tree, by dynamic import only (docs/open-core.md, Appendix A). Free installs
// never get here at all: ENTERPRISE_ENABLED defaults to false and the loader
// short-circuits without touching the module system, so the process runs the
// complete AGPL product with zero enterprise code compiled in, shipped, or
// executed. Four independent things enforce that: `@inv/ee` appears in NO
// package.json of the core (not even as a devDependency); the import specifier
// is computed at runtime, so bundlers never pull ee code into a core artifact;
// the source-checkout fallback below imports a path only after proving the
// file exists; and a failed resolution is caught here, logged once, and
// skipped, so a host missing the package is a free host rather than a crash.
//
// ENTERPRISE_REQUIRE=true is for commercially-licensed deployments: a missing
// @inv/ee then aborts the boot loudly instead of silently downgrading.
//
// Timing contract: `app.use()` middleware registered after routes never fires,
// so `createApp()` calls `registerEnterprise` as its LAST registration step —
// mounts only. Middleware that guards core routes (the mspGuard family) is a
// core concern baked from the core tenant module and lives in app.ts.
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { env } from "../env.js";

export interface EnterpriseRegistration {
  registerEnterprise: (app: any) => void | Promise<void>;
}

let cached: EnterpriseRegistration | null | undefined;

/** Test-only: drop the memoised result so a case can re-run resolution under a
 *  different ENTERPRISE_* environment. Never called from product code. */
export function __resetEnterpriseLoaderForTests(): void {
  cached = undefined;
}

/**
 * Two ways the enterprise tree is found, in order:
 *
 *  1. `@inv/ee` as an installed package — the production path. An operator who
 *     buys a licence installs the package; a free install simply does not have
 *     it, and `import()` throws.
 *  2. The sibling `ee/src/index.ts` of a source checkout — the path a maintainer
 *     of the enterprise tree uses when running this repo with `tsx`, where no
 *     install step links `@inv/ee` (nothing in the core may depend on it). It
 *     is reached only if the file is physically present, so it can never make a
 *     free install load anything it does not already ship.
 */
async function importEnterprise(): Promise<EnterpriseRegistration> {
  const specifier = "@inv/" + "ee"; // computed on purpose: keep this unresolvable at build time
  try {
    // The computed specifier defeats static analysis; tsup records it as an
    // external, so the core bundle never inlines enterprise code.
    return (await import(/* @vite-ignore */ specifier)) as EnterpriseRegistration;
  } catch (err) {
    // A repository checkout has an `ee/` sibling to `apps/`; an installed free
    // product does not. Search a bounded number of parents so this works from
    // either layout (src/lib/… or dist/…) without assuming which one, and only
    // import a path that physically exists. Which distributions may share a
    // filesystem matters, because it is existence, not a licence check, that
    // answers here: ship a host both the bundled core and the ee/ tree and it
    // boots as an enterprise server regardless of the licence. Package the two
    // products separately and the fallback can never fire where it is not
    // wanted — the free image's own Dockerfile is written to guarantee that.
    let dir = new URL(".", import.meta.url);
    for (let depth = 0; depth < 5; depth++) {
      const candidate = new URL("ee/src/index.ts", dir);
      if (existsSync(fileURLToPath(candidate))) {
        return (await import(/* @vite-ignore */ fileURLToPath(candidate))) as EnterpriseRegistration;
      }
      const parent = new URL("../", dir);
      if (parent.href === dir.href) break;
      dir = parent;
    }
    throw err;
  }
}

/**
 * Resolves the Enterprise package once per process. Returns null on a free
 * install. Awaited inside `createApp()` before any request can be served.
 */
export async function loadEnterprise(): Promise<EnterpriseRegistration | null> {
  if (cached !== undefined) return cached;
  if (!env.ENTERPRISE_ENABLED) return (cached = null);
  try {
    const mod = await importEnterprise();
    if (typeof mod.registerEnterprise !== "function") {
      throw new Error("package does not export registerEnterprise()");
    }
    cached = mod;
    console.log("[ee] enterprise package loaded (ENTERPRISE_ENABLED=true)");
  } catch (err) {
    if (env.ENTERPRISE_REQUIRE) {
      throw new Error(
        `ENTERPRISE_REQUIRE=true but the enterprise package could not be loaded: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    cached = null;
    console.log(
      `[ee] enterprise disabled: @inv/ee not installed (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }
  return cached;
}
