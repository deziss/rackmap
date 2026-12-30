import { useEffect } from "react";
import { createFileRoute, Outlet, useMatchRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, FolderTree } from "lucide-react";
import { fetchMe, systemKeys } from "@/lib/queries";
import { filesKeys, fetchFileRoots } from "@/lib/files-api";
import { RootPicker } from "@/components/files/root-picker";
import { Browser } from "@/components/files/browser";
import { useT } from "@/i18n/LangProvider";
import { ShieldAlert } from "lucide-react";

/**
 * /files URL contract (fm-search/nav wave). Everything the pane shows is
 * encoded here so browser back/forward (buttons, mouse side-keys, Alt+←)
 * walks REAL directory/search history instead of leaving the page:
 *
 *   ?root=slug   which blessed root       (omitted = first enabled root)
 *   ?dir=a/b     directory inside it      (omitted = root)
 *   ?file=a/b/c  file open in the editor  (omitted = listing)
 *   ?q ?type ?ext ?mod ?size ?sort ?scope  the search filter (search-core.ts owns the codec)
 *
 * Validation is a strict allowlist: junk params are dropped, never rendered.
 */
import type { FilesSearch } from "@/components/files/search-core";

export type { FilesSearch };

/** Root-relative path grammar, mirroring the API's own refine rules. */
function cleanRelPath(v: unknown, max: number): string | undefined {
  if (typeof v !== "string" || v.length === 0 || v.length > max) return undefined;
  if (v.startsWith("/") || v.split("/").some((s) => s === "" || s === "." || s === "..")) return undefined;
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

export const Route = createFileRoute("/_auth/files")({
  validateSearch: (search: Record<string, unknown>): FilesSearch => {
    const out: FilesSearch = {};
    const root = search.root;
    if (typeof root === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(root)) out.root = root;
    const dir = cleanRelPath(search.dir, 1024);
    if (dir !== undefined) out.dir = dir;
    const file = cleanRelPath(search.file, 1024);
    if (file !== undefined) out.file = file;
    if (file !== undefined && typeof search.mime === "string" && /^[a-zA-Z0-9.+-]{1,63}\/[a-zA-Z0-9.+-]{1,100}$/.test(search.mime)) out.mime = search.mime;
    if (typeof search.q === "string" && search.q.length > 0 && search.q.length <= 200) out.q = search.q;
    const type = oneOf(search.type, ["files", "dirs"] as const);
    if (type) out.type = type;
    if (typeof search.ext === "string" && /^[a-z0-9][a-z0-9._+-]{0,99}$/i.test(search.ext)) out.ext = search.ext;
    const mod = oneOf(search.mod, ["24h", "7d", "30d"] as const);
    if (mod) out.mod = mod;
    const size = oneOf(search.size, ["lt1mb", "gt100mb"] as const);
    if (size) out.size = size;
    const sort = oneOf(search.sort, ["name", "size", "mtime"] as const);
    if (sort) out.sort = sort;
    if (search.scope === "sub") out.scope = "sub";
    return out;
  },
  component: FilesPage,
});

/**
 * Files (T5 core + nav/search wave): browse the admin-blessed roots. This
 * shell owns only the two decisions the panes cannot make themselves:
 *
 *  1. WHICH ROOT — ?root= wins; default is the first enabled+allowed root.
 *     The choice lives in the URL now, so back/forward and shared links
 *     restore it (a deleted/disabled root falls back like a stale ?dir=).
 *  2. WHETHER TO BE HERE AT ALL — /me features.filesEnabled mirrors the API
 *     env flag; when it is missing/false the page says so instead of rendering
 *     an empty browser over 404s. The sidebar hides the entry, but a typed URL
 *     must still answer honestly (a direct link outlives a config change).
 *
 * Permissions are NOT re-implemented here beyond hiding manage affordances:
 * every pane's queries hit real gated endpoints and surface real errors.
 */
function FilesPage() {
  const t = useT();
  const search = Route.useSearch();
  const navigate = useNavigate();
  // This route is a LAYOUT: /files renders its own browser, /files/jobs renders
  // JobsPanel through <Outlet/> below. The root picker is shared chrome and
  // stays; a child owns only the right pane (and its own header).
  const matchRoute = useMatchRoute();
  const childMatch = Boolean(matchRoute({ to: "/files/jobs" }));
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const roots = useQuery({ queryKey: filesKeys.roots(), queryFn: fetchFileRoots, staleTime: 15_000 });

  const usable = (roots.data?.roots ?? []).filter((r) => r.enabled);
  const active = usable.find((r) => r.slug === search.root) ?? usable[0] ?? null;

  // A search param can point at a root that was deleted/disabled since the
  // link was made. Drop it from the URL (replace: a broken pointer should not
  // become a history entry) so the default root renders cleanly.
  useEffect(() => {
    if (childMatch) return; // the child owns the URL while it is up
    if (search.root && !usable.some((r) => r.slug === search.root)) {
      void navigate({ to: "/files", search: (prev) => ({ ...prev, root: undefined }), replace: true });
    }
  }, [search.root, usable, navigate, childMatch]);

  const filesEnabled = me?.features?.filesEnabled === true;
  const canManage = !!me?.can?.["file.manage"];
  // T5-FM-EDIT: the browser decides view-vs-edit affordances; the server gate
  // is the same permission, so this only hides buttons that would 403.
  const canWrite = !!me?.can?.["file.write"];
  // T5-FM-TRANSFER: same philosophy — these only hide affordances the API
  // would gate again (transfer-commands is file.command + download/write
  // depending on direction; the dialog itself re-checks per tab).
  const canDownload = !!me?.can?.["file.download"];
  const canCommand = !!me?.can?.["file.command"];
  // Same philosophy: this only hides the "Backup these…" button that the API
  // would gate again with file.backup.
  const canBackup = !!me?.can?.["file.backup"];
  // Root, ownership and special flags in the permissions dialog.
  const canSudo = !!me?.can?.["server.sudo"];

  if (!filesEnabled) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="max-w-md text-center space-y-3">
          <ShieldAlert className="mx-auto h-8 w-8 text-amber-400" />
          <h1 className="text-lg font-semibold">{t("files.disabled.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("files.disabled.body")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="hidden md:flex h-full">
        <RootPicker
          selectedSlug={active?.slug ?? null}
          onSelect={(slug) => void navigate({ to: "/files", search: (prev) => ({ ...prev, root: slug, dir: undefined, file: undefined }) })}
          canManage={canManage}
          onSftpReady={(rootId) => {
            // Select the freshly provisioned root. The roots query was
            // invalidated by the dialog; refetch here so the id is resolvable
            // even when the pick happens on the dialog's first-ever load.
            void roots.refetch().then(({ data }) => {
              const hit = data?.roots.find((r) => r.id === rootId);
              if (hit) void navigate({ to: "/files", search: (prev) => ({ ...prev, root: hit.slug ?? undefined, dir: undefined, file: undefined }) });
            });
          }}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {childMatch ? (
          <>
            <div className="flex items-center gap-2 border-b border-white/10 px-6 py-3 bg-card/40">
              <CalendarClock className="h-5 w-5 text-primary" />
              <h1 className="text-lg font-bold tracking-tight">{t("nav.item_files_jobs")}</h1>
            </div>
            <Outlet />
          </>
        ) : (
          <>
        <div className="flex items-center gap-2 border-b border-white/10 px-6 py-3 bg-card/40">
          <FolderTree className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-bold tracking-tight">{t("files.page_title")}</h1>
          {active && <span className="text-sm text-muted-foreground truncate">· {active.name}</span>}
          {active?.capabilities.external.length ? (
            <span className="ml-auto text-xs text-muted-foreground" title={active.capabilities.external.map((e) => e.neededFor).join("\n")}>
              {t("files.root.requires_remote")}
            </span>
          ) : null}
        </div>
        {!active ? (
          <div className="flex flex-1 items-center justify-center p-10 text-sm text-muted-foreground">{t("files.roots.empty")}</div>
        ) : (
          <Browser
            key={active.slug}
            root={active}
            search={search}
            canWrite={canWrite}
            canDownload={canDownload}
            canCommand={canCommand}
            canBackup={canBackup}
            canSudo={canSudo}
            onSelectRoot={(slug) => void navigate({ to: "/files", search: (prev) => ({ ...prev, root: slug, dir: undefined, file: undefined }) })}
          />
        )}
          </>
        )}
      </div>
    </div>
  );
}
