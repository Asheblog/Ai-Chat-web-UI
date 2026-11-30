import { useLayoutEffect, useRef } from "react";

const activePanels: HTMLElement[] = [];
const focusableSelector = [
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  "[tabindex]",
].join(",");

/** Only the top dialog handles modal keys. Restore focus after the underlying layer is usable. */
export function useModalInteraction(visible: boolean, onClose: () => void) {
  const panelRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<Element | null | undefined>(undefined);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!visible || !panel) return;

    // Strict Mode re-runs effects without closing the dialog. Preserve the real opener.
    if (returnFocusRef.current === undefined) returnFocusRef.current = document.activeElement;
    activePanels.push(panel);
    (panel.querySelector<HTMLElement>("[data-modal-initial-focus]") ?? panel).focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (activePanels.at(-1) !== panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const tabbable = Array.from(panel.querySelectorAll<HTMLElement>(focusableSelector)).filter(
        (element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length > 0,
      );
      const index = tabbable.indexOf(document.activeElement as HTMLElement);
      const target = event.shiftKey ? tabbable.at(-1) : tabbable[0];
      if (index < 0 || (event.shiftKey ? index === 0 : index === tabbable.length - 1)) {
        event.preventDefault();
        (target ?? panel).focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      activePanels.splice(activePanels.indexOf(panel), 1);
      queueMicrotask(() => {
        if (activePanels.includes(panel)) return;
        const previous = returnFocusRef.current;
        returnFocusRef.current = undefined;
        const top = activePanels.at(-1);
        if (previous instanceof HTMLElement && previous.isConnected && (!top || top.contains(previous))) {
          previous.focus();
        } else if (top && !top.contains(document.activeElement)) {
          top.focus();
        }
      });
    };
  }, [visible]);

  return panelRef;
}
