/** Remember the card's position while its menu or dialog is mounted. A
 * background refresh can remove the original opener before focus returns. */
export function shelfFallback(opener: HTMLElement | null) {
  const card = opener?.closest("[data-library-motion-id]");
  const cover = card?.querySelector("[data-grid-cell]");
  if (!cover || !opener) return null;
  const index = Array.from(
    document.querySelectorAll("[data-grid-cell]")
  ).indexOf(cover);
  const url = location.href;
  return () => {
    if (
      opener.isConnected ||
      url !== location.href ||
      document.activeElement !== document.body ||
      document.querySelector(
        'dialog[open],[role="dialog"][data-state="open"],[role="alertdialog"],[role="menu"]'
      )
    )
      return;
    const covers = document.querySelectorAll<HTMLElement>("[data-grid-cell]");
    const target =
      covers[Math.min(index, covers.length - 1)] ??
      document.getElementById("main-content");
    target?.focus({ preventScroll: true });
  };
}
