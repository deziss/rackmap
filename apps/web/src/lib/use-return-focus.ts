import { useCallback, useState } from "react";

/**
 * `onCloseAutoFocus` for a dialog that is mounted on demand. Without a Radix
 * trigger the focus would fall back to the page body on close; this returns it to
 * whatever opened the dialog.
 */
export function useReturnFocus(): (e: Event) => void {
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  return useCallback(
    (e: Event) => {
      if (!opener?.isConnected) return;
      e.preventDefault();
      opener.focus();
    },
    [opener],
  );
}
