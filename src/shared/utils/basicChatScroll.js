export const AUTO_SCROLL_BOTTOM_THRESHOLD = 48;
export const SCROLL_UP_DELTA_THRESHOLD = 2;
export const OVERFLOW_THRESHOLD = 8;

/**
 * Normalize scroll container geometry into safe, non-negative metrics.
 */
export function getScrollMetrics({ scrollTop = 0, scrollHeight = 0, clientHeight = 0 } = {}) {
  const safeScrollTop = Math.max(0, Number(scrollTop) || 0);
  const safeScrollHeight = Math.max(0, Number(scrollHeight) || 0);
  const safeClientHeight = Math.max(0, Number(clientHeight) || 0);
  const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);
  const distanceFromBottom = Math.max(0, maxScrollTop - safeScrollTop);
  const hasOverflow = maxScrollTop > OVERFLOW_THRESHOLD;

  return {
    scrollTop: safeScrollTop,
    scrollHeight: safeScrollHeight,
    clientHeight: safeClientHeight,
    maxScrollTop,
    distanceFromBottom,
    hasOverflow,
  };
}

export function isNearBottom(metrics, threshold = AUTO_SCROLL_BOTTOM_THRESHOLD) {
  return getScrollMetrics(metrics).distanceFromBottom <= threshold;
}

/**
 * Compute next sticky auto-scroll state on a `scroll` event.
 *
 * Guarantees:
 * - Content growth (streaming tokens, image load) without upward scroll never detaches follow mode.
 * - Content shrink (e.g. Thinking block auto-collapsing at stream end) clamping scrollTop at bottom
 *   never detaches follow mode.
 * - Any deliberate upward scroll immediately pauses auto-scroll and interrupts smooth jump-to-bottom.
 * - Reaching within `bottomThreshold` of the bottom (without scrolling up) re-engages auto-scroll.
 */
export function resolveScrollEventState({
  metrics,
  prevScrollTop = 0,
  prevScrollHeight = 0,
  wasAutoScroll = true,
  isProgrammaticScroll = false,
  bottomThreshold = AUTO_SCROLL_BOTTOM_THRESHOLD,
}) {
  const m = getScrollMetrics(metrics);
  const nearBottom = m.distanceFromBottom <= bottomThreshold;

  if (!m.hasOverflow) {
    return {
      shouldAutoScroll: true,
      showJumpButton: false,
      isProgrammaticScroll: false,
      lastScrollTop: m.scrollTop,
      lastScrollHeight: m.scrollHeight,
    };
  }

  const scrollHeightShrank = m.scrollHeight < prevScrollHeight - 1;
  const scrolledUp =
    !scrollHeightShrank &&
    m.scrollTop < prevScrollTop - SCROLL_UP_DELTA_THRESHOLD &&
    m.distanceFromBottom > SCROLL_UP_DELTA_THRESHOLD;

  if (scrolledUp) {
    return {
      shouldAutoScroll: false,
      showJumpButton: m.distanceFromBottom > bottomThreshold,
      isProgrammaticScroll: false,
      lastScrollTop: m.scrollTop,
      lastScrollHeight: m.scrollHeight,
    };
  }

  if (isProgrammaticScroll) {
    return {
      shouldAutoScroll: true,
      showJumpButton: false,
      isProgrammaticScroll: !nearBottom,
      lastScrollTop: m.scrollTop,
      lastScrollHeight: m.scrollHeight,
    };
  }

  const scrolledDown = m.scrollTop > prevScrollTop + 0.5;
  const atExactBottom = m.distanceFromBottom <= SCROLL_UP_DELTA_THRESHOLD;

  if (nearBottom && (wasAutoScroll || scrolledDown || atExactBottom)) {
    return {
      shouldAutoScroll: true,
      showJumpButton: false,
      isProgrammaticScroll: false,
      lastScrollTop: m.scrollTop,
      lastScrollHeight: m.scrollHeight,
    };
  }

  // scrollTop did not decrease and we did not re-enter the bottom zone:
  // - If follow mode was active, content just grew before follow-scroll ran -> keep following.
  // - If follow mode was paused, stay paused and show the jump button once past threshold.
  return {
    shouldAutoScroll: wasAutoScroll,
    showJumpButton: !wasAutoScroll && m.distanceFromBottom > bottomThreshold,
    isProgrammaticScroll: false,
    lastScrollTop: m.scrollTop,
    lastScrollHeight: m.scrollHeight,
  };
}

/**
 * Compute follow/button state when container or content dimensions change (ResizeObserver / stream update).
 */
export function resolveLayoutResizeState({
  metrics,
  shouldAutoScroll = true,
  isProgrammaticScroll = false,
  bottomThreshold = AUTO_SCROLL_BOTTOM_THRESHOLD,
}) {
  const m = getScrollMetrics(metrics);

  if (!m.hasOverflow) {
    return {
      shouldAutoScroll: true,
      showJumpButton: false,
      needsFollowScroll: false,
    };
  }

  if (shouldAutoScroll) {
    return {
      shouldAutoScroll: true,
      showJumpButton: false,
      needsFollowScroll: !isProgrammaticScroll && m.distanceFromBottom > 1,
    };
  }

  return {
    shouldAutoScroll: false,
    showJumpButton: m.distanceFromBottom > bottomThreshold,
    needsFollowScroll: false,
  };
}
