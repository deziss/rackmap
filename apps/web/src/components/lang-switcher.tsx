import { SUPPORTED_LOCALES, type SupportedLocale } from "@inv/shared";
import { useLang } from "@/i18n/LangProvider";
import { browserLocaleLabel } from "@/i18n/locale";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Languages, Check } from "lucide-react";

/**
 * Compact language menu for the sidebar footer (T4-i18n). Sits beside the
 * theme toggle: both are per-operator view preferences, neither changes data.
 * "Auto" clears the stored preference so the UI follows navigator.language
 * again — the same `null` PATCH /me/locale treats as "no choice".
 */
export function LangSwitcher() {
  const { locale, explicit, t, setLocale } = useLang();

  function pick(next: SupportedLocale | null) {
    setLocale(next);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          aria-label={t("nav.tooltip_language")}
          title={t("nav.tooltip_language")}
        >
          <Languages className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuRadioGroup value={locale}>
          {SUPPORTED_LOCALES.map((code) => (
            <DropdownMenuRadioItem key={code} value={code} onClick={() => pick(code)}>
              {t(`lang.${code}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => pick(null)} className="text-xs text-muted-foreground">
          {t("settings.locale_default", { vars: { locale: browserLocaleLabel() } })}
          {!explicit && <Check className="ml-auto h-3.5 w-3.5" />}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Full select for the settings/profile page, listing the same choices with
 *  the explicit "Auto" row separated and labelled. */
export function LangSelect() {
  // The provider is the source of truth: it already adopts the /me value and
  // updates the cached projection on change, so no extra fetch is needed here.
  const { locale, t, setLocale } = useLang();
  return (
    <select
      value={locale}
      onChange={(e) => setLocale(e.target.value as SupportedLocale)}
      className="h-9 w-full max-w-xs rounded-md border bg-background px-3 text-sm"
      aria-label={t("settings.locale_label")}
    >
      {SUPPORTED_LOCALES.map((code) => (
        <option key={code} value={code}>
          {t(`lang.${code}`)}
        </option>
      ))}
    </select>
  );
}
