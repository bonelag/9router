"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { cn } from "@/shared/utils/cn";

const INITIAL_METRICS = {
  scrollWidth: 0,
  hasOverflow: false,
  canScrollLeft: false,
  canScrollRight: false,
};

function computeMetrics(el) {
  if (!el) return INITIAL_METRICS;
  const scrollWidth = Math.ceil(el.scrollWidth);
  const clientWidth = Math.floor(el.clientWidth);
  const hasOverflow = scrollWidth - clientWidth > 2;
  const scrollLeft = el.scrollLeft || 0;
  return {
    scrollWidth,
    hasOverflow,
    canScrollLeft: hasOverflow && scrollLeft > 2,
    canScrollRight: hasOverflow && scrollLeft < scrollWidth - clientWidth - 2,
  };
}

export default function HorizontalScrollArea({
  children,
  className,
  contentClassName,
  railClassName,
  showFades = true,
}) {
  const contentRef = useRef(null);
  const railRef = useRef(null);
  const ignoringContentScrollRef = useRef(false);
  const ignoringRailScrollRef = useRef(false);
  const [metrics, setMetrics] = useState(INITIAL_METRICS);

  const updateMetricsFromContent = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    const next = computeMetrics(el);
    setMetrics((prev) => {
      if (
        prev.scrollWidth === next.scrollWidth &&
        prev.hasOverflow === next.hasOverflow &&
        prev.canScrollLeft === next.canScrollLeft &&
        prev.canScrollRight === next.canScrollRight
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return undefined;

    let rafId = requestAnimationFrame(updateMetricsFromContent);
    const scheduleMeasure = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateMetricsFromContent);
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleMeasure) : null;
    if (resizeObserver) {
      resizeObserver.observe(content);
      if (content.firstElementChild) {
        resizeObserver.observe(content.firstElementChild);
      }
    }

    const mutationObserver =
      typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleMeasure) : null;
    if (mutationObserver) {
      mutationObserver.observe(content, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"],
      });
    }

    window.addEventListener("resize", scheduleMeasure);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [updateMetricsFromContent]);

  useEffect(() => {
    const content = contentRef.current;
    const rail = railRef.current;
    if (!metrics.hasOverflow || !content || !rail) return;
    if (Math.abs(rail.scrollLeft - content.scrollLeft) >= 1) {
      ignoringRailScrollRef.current = true;
      rail.scrollLeft = content.scrollLeft;
      requestAnimationFrame(() => {
        ignoringRailScrollRef.current = false;
      });
    }
  }, [metrics.hasOverflow, metrics.scrollWidth]);

  const handleContentScroll = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;

    if (ignoringContentScrollRef.current) {
      ignoringContentScrollRef.current = false;
      return;
    }

    const rail = railRef.current;
    if (rail && Math.abs(rail.scrollLeft - content.scrollLeft) >= 1) {
      ignoringRailScrollRef.current = true;
      rail.scrollLeft = content.scrollLeft;
      requestAnimationFrame(() => {
        ignoringRailScrollRef.current = false;
      });
    }

    updateMetricsFromContent();
  }, [updateMetricsFromContent]);

  const handleRailScroll = useCallback(() => {
    const rail = railRef.current;
    const content = contentRef.current;
    if (!rail || !content) return;

    if (ignoringRailScrollRef.current) {
      ignoringRailScrollRef.current = false;
      return;
    }

    if (Math.abs(content.scrollLeft - rail.scrollLeft) >= 1) {
      ignoringContentScrollRef.current = true;
      content.scrollLeft = rail.scrollLeft;
      requestAnimationFrame(() => {
        ignoringContentScrollRef.current = false;
      });
    }

    updateMetricsFromContent();
  }, [updateMetricsFromContent]);

  return (
    <div className={cn("relative min-w-0", className)}>
      <div className="relative min-w-0">
        {showFades && metrics.hasOverflow && metrics.canScrollLeft ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5 bg-gradient-to-r from-[var(--lg-surface-tint)] to-transparent"
          />
        ) : null}
        {showFades && metrics.hasOverflow && metrics.canScrollRight ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-5 bg-gradient-to-l from-[var(--lg-surface-tint)] to-transparent"
          />
        ) : null}
        <div
          ref={contentRef}
          onScroll={handleContentScroll}
          className={cn("overflow-x-auto hscroll-hide-bar", contentClassName)}
        >
          {children}
        </div>
      </div>

      {metrics.hasOverflow ? (
        <div
          className={cn(
            "sticky bottom-0 z-20 border-t border-border-subtle bg-[var(--lg-surface-tint)] backdrop-blur-md",
            railClassName
          )}
        >
          <div
            ref={railRef}
            onScroll={handleRailScroll}
            className="hscroll-rail overflow-x-auto overflow-y-hidden"
            aria-label="Horizontal scroll"
          >
            <div style={{ width: metrics.scrollWidth, height: 1 }} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

HorizontalScrollArea.propTypes = {
  children: PropTypes.node.isRequired,
  className: PropTypes.string,
  contentClassName: PropTypes.string,
  railClassName: PropTypes.string,
  showFades: PropTypes.bool,
};
