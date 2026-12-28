const BOTTOM_MARGIN_RATIO = 0.1;
const REENGAGE_ABOVE_ANCHOR_PX = 80;
const REENGAGE_BELOW_VIEWPORT_PX = 32;

export function followAnchorY(viewportHeight: number): number {
  return viewportHeight - Math.round(viewportHeight * BOTTOM_MARGIN_RATIO);
}

/**
 * Computes the document scrollY that places `stepBottomViewportY` at the
 * follow anchor near the bottom of the viewport. Returns `0` when the step's
 * bottom is already above the anchor so short steps grow naturally.
 */
export function computeFollowScrollY(
  stepBottomViewportY: number,
  currentScrollY: number,
  viewportHeight: number,
): number {
  const stepBottomDocY = stepBottomViewportY + currentScrollY;
  return Math.max(0, Math.round(stepBottomDocY - followAnchorY(viewportHeight)));
}

/**
 * Returns true when the user scrolled downward and brought the active step's
 * bottom edge into the sticky bottom zone (without having scrolled past it).
 */
export function shouldReengageFollow(
  stepBottomViewportY: number,
  currentScrollY: number,
  viewportHeight: number,
  scrollDeltaY: number,
): boolean {
  if (scrollDeltaY <= 0) return false;
  const targetY = computeFollowScrollY(stepBottomViewportY, currentScrollY, viewportHeight);
  if (targetY <= 0) return false;
  const anchorY = followAnchorY(viewportHeight);
  return (
    stepBottomViewportY >= anchorY - REENGAGE_ABOVE_ANCHOR_PX
    && stepBottomViewportY <= viewportHeight + REENGAGE_BELOW_VIEWPORT_PX
  );
}

export function isUpwardScrollKey(event: Pick<KeyboardEvent, "key" | "shiftKey">): boolean {
  return (
    event.key === "ArrowUp"
    || event.key === "PageUp"
    || event.key === "Home"
    || (event.key === " " && event.shiftKey)
  );
}
