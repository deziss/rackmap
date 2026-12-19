import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { FolderTree } from "lucide-react";
import { fetchMe, systemKeys } from "@/lib/queries";
import { filesKeys, fetchFileRoots } from "@/lib/files-api";
import { RootPicker } from "@/components/files/root-picker";
import { Browser } from "@/components/files/browser";
import { useT } from "@/i18n/LangProvider";
import { ShieldAlert } from "lucide-react";

export const Route = createFileRoute("/_auth/files")({
  component: FilesPage,
});

/**
 * Files (T5 core): browse the admin-blessed roots. This shell owns only the
 * two decisions the panes cannot make themselves:
 *
 *  1. WHICH ROOT — first enabled+allowed root by default; the picker keeps the
 *     choice in state (not the URL yet: a ?root= param is fm-search's cue to
 *     deepen routing, and half a URL scheme is worse than none).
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
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const roots = useQuery({ queryKey: filesKeys.roots(), queryFn: fetchFileRoots, staleTime: 15_000 });

  const usable = (roots.data?.roots ?? []).filter((r) => r.enabled);
  const [slug, setSlug] = useState<string | null>(null);
  const active = usable.find((r) => r.slug === slug) ?? usable[0] ?? null;
  // A deleted/desabled root must not pin the page to nothing.
  useEffect(() => {
    if (slug && !usable.some((r) => r.slug === slug)) setSlug(null);
  }, [slug, usable]);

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
          onSelect={setSlug}
          canManage={canManage}
          onSftpReady={(rootId) => {
            // Select the freshly provisioned root. The roots query was
            // invalidated by the dialog; refetch here so the id is resolvable
            // even when the pick happens on the dialog's first-ever load.
            void roots.refetch().then(({ data }) => {
              const hit = data?.roots.find((r) => r.id === rootId);
              if (hit) setSlug(hit.slug);
            });
          }}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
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
          <Browser key={active.slug} root={active} canWrite={canWrite} canDownload={canDownload} canCommand={canCommand} onSelectRoot={setSlug} />
        )}
      </div>
    </div>
  );
}
