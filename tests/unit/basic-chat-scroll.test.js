import { describe, expect, it } from "vitest";
import {
  AUTO_SCROLL_BOTTOM_THRESHOLD,
  getScrollMetrics,
  isNearBottom,
  resolveLayoutResizeState,
  resolveScrollEventState,
} from "@/shared/utils/basicChatScroll";

describe("basicChatScroll helpers", () => {
  it("computes scroll metrics and overflow flags accurately", () => {
    const fitting = getScrollMetrics({ scrollTop: 0, scrollHeight: 500, clientHeight: 500 });
    expect(fitting.hasOverflow).toBe(false);
    expect(fitting.distanceFromBottom).toBe(0);
    expect(isNearBottom(fitting)).toBe(true);

    const scrolled = getScrollMetrics({ scrollTop: 300, scrollHeight: 1500, clientHeight: 600 });
    expect(scrolled.hasOverflow).toBe(true);
    expect(scrolled.maxScrollTop).toBe(900);
    expect(scrolled.distanceFromBottom).toBe(600);
    expect(isNearBottom(scrolled)).toBe(false);
  });

  it("keeps auto-scroll engaged when streaming content grows before follow-scroll runs", () => {
    const next = resolveScrollEventState({
      metrics: { scrollTop: 900, scrollHeight: 1900, clientHeight: 600 },
      prevScrollTop: 900,
      prevScrollHeight: 1500,
      wasAutoScroll: true,
    });
    expect(next.shouldAutoScroll).toBe(true);
    expect(next.showJumpButton).toBe(false);
  });

  it("pauses auto-scroll and shows jump button when user scrolls up away from bottom", () => {
    const next = resolveScrollEventState({
      metrics: { scrollTop: 700, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: 900,
      prevScrollHeight: 1500,
      wasAutoScroll: true,
    });
    expect(next.shouldAutoScroll).toBe(false);
    expect(next.showJumpButton).toBe(true);
  });

  it("pauses auto-scroll on small upward scroll and reveals jump button as AI streams more text", () => {
    // Gentle 20px upward trackpad nudge (still within 48px threshold)
    const nudged = resolveScrollEventState({
      metrics: { scrollTop: 880, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: 900,
      prevScrollHeight: 1500,
      wasAutoScroll: true,
    });
    expect(nudged.shouldAutoScroll).toBe(false);
    expect(nudged.showJumpButton).toBe(false);

    // Redundant scroll event at the same scrollTop must not falsely re-attach
    const redundant = resolveScrollEventState({
      metrics: { scrollTop: 880, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: nudged.lastScrollTop,
      prevScrollHeight: nudged.lastScrollHeight,
      wasAutoScroll: nudged.shouldAutoScroll,
    });
    expect(redundant.shouldAutoScroll).toBe(false);
    expect(redundant.showJumpButton).toBe(false);

    // Streaming adds 120px of content -> distanceFromBottom exceeds threshold -> jump button appears without yanking user
    const grown = resolveLayoutResizeState({
      metrics: { scrollTop: 880, scrollHeight: 1620, clientHeight: 600 },
      shouldAutoScroll: redundant.shouldAutoScroll,
    });
    expect(grown.shouldAutoScroll).toBe(false);
    expect(grown.showJumpButton).toBe(true);
    expect(grown.needsFollowScroll).toBe(false);
  });

  it("re-enables auto-scroll and hides jump button when user scrolls back down to bottom", () => {
    const halfway = resolveScrollEventState({
      metrics: { scrollTop: 780, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: 600,
      prevScrollHeight: 1500,
      wasAutoScroll: false,
    });
    expect(halfway.shouldAutoScroll).toBe(false);
    expect(halfway.showJumpButton).toBe(true);

    const arrived = resolveScrollEventState({
      metrics: {
        scrollTop: 900 - (AUTO_SCROLL_BOTTOM_THRESHOLD - 10),
        scrollHeight: 1500,
        clientHeight: 600,
      },
      prevScrollTop: halfway.lastScrollTop,
      prevScrollHeight: halfway.lastScrollHeight,
      wasAutoScroll: halfway.shouldAutoScroll,
    });
    expect(arrived.shouldAutoScroll).toBe(true);
    expect(arrived.showJumpButton).toBe(false);
  });

  it("keeps auto-scroll active when Thinking section collapses and browser clamps scrollTop", () => {
    // Before collapse: scrollTop=900, scrollHeight=1500, clientHeight=600 (at bottom)
    // After collapse: scrollHeight=1100, browser clamps scrollTop to 500 (still at bottom)
    const next = resolveScrollEventState({
      metrics: { scrollTop: 500, scrollHeight: 1100, clientHeight: 600 },
      prevScrollTop: 900,
      prevScrollHeight: 1500,
      wasAutoScroll: true,
    });
    expect(next.shouldAutoScroll).toBe(true);
    expect(next.showJumpButton).toBe(false);
  });

  it("interrupts programmatic smooth jump-to-bottom if user scrolls up mid-animation", () => {
    const movingDown = resolveScrollEventState({
      metrics: { scrollTop: 650, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: 400,
      prevScrollHeight: 1500,
      wasAutoScroll: true,
      isProgrammaticScroll: true,
    });
    expect(movingDown.shouldAutoScroll).toBe(true);
    expect(movingDown.isProgrammaticScroll).toBe(true);
    expect(movingDown.showJumpButton).toBe(false);

    const interrupted = resolveScrollEventState({
      metrics: { scrollTop: 550, scrollHeight: 1500, clientHeight: 600 },
      prevScrollTop: movingDown.lastScrollTop,
      prevScrollHeight: movingDown.lastScrollHeight,
      wasAutoScroll: movingDown.shouldAutoScroll,
      isProgrammaticScroll: movingDown.isProgrammaticScroll,
    });
    expect(interrupted.shouldAutoScroll).toBe(false);
    expect(interrupted.isProgrammaticScroll).toBe(false);
    expect(interrupted.showJumpButton).toBe(true);
  });

  it("requests follow scroll on layout growth when auto-scroll is active", () => {
    const next = resolveLayoutResizeState({
      metrics: { scrollTop: 900, scrollHeight: 1650, clientHeight: 600 },
      shouldAutoScroll: true,
      isProgrammaticScroll: false,
    });
    expect(next.shouldAutoScroll).toBe(true);
    expect(next.showJumpButton).toBe(false);
    expect(next.needsFollowScroll).toBe(true);
  });

  it("hides jump button and keeps auto-scroll active when content no longer overflows", () => {
    const next = resolveLayoutResizeState({
      metrics: { scrollTop: 0, scrollHeight: 500, clientHeight: 600 },
      shouldAutoScroll: false,
    });
    expect(next.shouldAutoScroll).toBe(true);
    expect(next.showJumpButton).toBe(false);
    expect(next.needsFollowScroll).toBe(false);
  });
});
