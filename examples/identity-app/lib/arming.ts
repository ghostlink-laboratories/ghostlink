/** How long the Approve button stays inactive once the request can be seen (against click-through tricks). */
export const ARM_DELAY_MS = 1_000;

type Events = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * Tells `onChange` when Approve may be pressed: only after the request has
 * been on screen, in a focused window, for `delayMs` without a break. A page
 * that opens this window under the user's pointer, or covers it and lets go,
 * cannot turn a click meant for something else into consent. Returns a stop
 * function, which also turns Approve off again.
 */
export function armWhenSeen(
  page: { window: Events; document: Events & { visibilityState: string; hasFocus(): boolean } },
  onChange: (armed: boolean) => void,
  delayMs = ARM_DELAY_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    clearTimeout(timer);
    onChange(false);
    if (page.document.visibilityState === "visible" && page.document.hasFocus()) timer = setTimeout(() => onChange(true), delayMs);
  };
  look();
  page.window.addEventListener("focus", look);
  page.window.addEventListener("blur", look);
  page.document.addEventListener("visibilitychange", look);
  return () => {
    clearTimeout(timer);
    onChange(false);
    page.window.removeEventListener("focus", look);
    page.window.removeEventListener("blur", look);
    page.document.removeEventListener("visibilitychange", look);
  };
}
