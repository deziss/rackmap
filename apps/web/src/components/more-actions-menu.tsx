import * as React from "react";
import { MoreHorizontal } from "lucide-react";
import { useLang } from "@/i18n/LangProvider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface MoreActionsMenuProps {
  /** Accessible name for the trigger; defaults to "More actions". */
  label?: string;
  align?: "start" | "center" | "end";
  /** Extra classes on the ghost icon trigger (e.g. sizing to match a toolbar). */
  triggerClassName?: string;
  /** DropdownMenuLabel / Separator / Item children. */
  children: React.ReactNode;
}

/**
 * Kebab (⋯) overflow menu for low-frequency toolbar actions. Keeps page
 * toolbars to the primary actions (search, create, views) and tucks exports,
 * imports and bulk operations behind one trigger, like GitHub's page menus.
 * Items are ordinary DropdownMenuItem/Label/Separator children so callers
 * keep full control of gating (canEdit, licence, etc.).
 */
export function MoreActionsMenu({
  label,
  align = "end",
  triggerClassName,
  children,
}: MoreActionsMenuProps) {
  const { t } = useLang();
  const ariaLabel = label ?? t("common.more_actions");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={ariaLabel}
          title={ariaLabel}
          className={`h-8 w-8 text-muted-foreground hover:text-foreground ${triggerClassName ?? ""}`}
        >
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-52">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
