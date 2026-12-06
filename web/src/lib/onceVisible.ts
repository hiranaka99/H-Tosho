/** About two seconds at 60 Hz: long enough for a tab switch or a lazy panel to render. */
const MAX_FRAMES = 120;

/**
 * Run `act` once, on the first animation frame where `find` returns an element
 * that is not inside a `hidden` ancestor (a hidden tab panel cannot take
 * focus). Gives up after about two seconds. Returns a function that cancels
 * the wait.
 */
export function onceVisible(
  find: () => HTMLElement | null,
  act: (element: HTMLElement) => void
): () => void {
  let frames = 0;
  let handle = 0;
  const check = () => {
    const element = find();
    if (element && !element.closest("[hidden]")) {
      act(element);
      return;
    }
    if (++frames < MAX_FRAMES) handle = requestAnimationFrame(check);
  };
  handle = requestAnimationFrame(check);
  return () => cancelAnimationFrame(handle);
}
