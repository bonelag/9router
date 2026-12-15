"use client";

import { memo, useState, useEffect, useCallback, useRef } from "react";
import { usePathname } from "next/navigation";
import { useNotificationStore } from "@/store/notificationStore";
import Sidebar from "../Sidebar";
import Header from "../Header";

function getToastStyle(type) {
  if (type === "success") {
    return {
      wrapper: "border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-400",
      icon: "check_circle",
    };
  }
  if (type === "error") {
    return {
      wrapper: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
      icon: "error",
    };
  }
  if (type === "warning") {
    return {
      wrapper: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      icon: "warning",
    };
  }
  return {
    wrapper: "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400",
    icon: "info",
  };
}

const ToastRegion = memo(function ToastRegion() {
  const notifications = useNotificationStore((state) => state.notifications);
  const removeNotification = useNotificationStore((state) => state.removeNotification);

  if (notifications.length === 0) return null;

  return (
    <div className="lg-toast-region fixed z-[80] flex w-[min(92vw,380px)] flex-col gap-2">
      {notifications.map((n) => {
        const style = getToastStyle(n.type);
        return (
          <div
            key={n.id}
            className={`lg-toast lg-materialize rounded-[18px] border px-3.5 py-2.5 ${style.wrapper}`}
          >
            <div className="flex items-start gap-2">
              <span className="material-symbols-outlined text-[18px] leading-5">{style.icon}</span>
              <div className="min-w-0 flex-1">
                {n.title ? <p className="text-xs font-semibold mb-0.5">{n.title}</p> : null}
                <p className="text-xs whitespace-pre-wrap break-words">{n.message}</p>
              </div>
              {n.dismissible ? (
                <button
                  type="button"
                  onClick={() => removeNotification(n.id)}
                  className="text-current/70 hover:text-current"
                  aria-label="Dismiss notification"
                >
                  <span className="material-symbols-outlined text-[16px]">close</span>
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
});

export default function DashboardLayout({ children }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pathname = usePathname();
  const shellRef = useRef(null);
  const scrollRegionRef = useRef(null);
  const handleCloseSidebar = useCallback(() => setSidebarOpen(false), []);
  const handleOpenSidebar = useCallback(() => setSidebarOpen(true), []);

  useEffect(() => {
    if (scrollRegionRef.current) scrollRegionRef.current.scrollTop = 0;
    if (shellRef.current) {
      shellRef.current.scrollTop = 0;
      shellRef.current.scrollLeft = 0;
    }
    if (typeof window !== "undefined") {
      window.scrollTo(0, 0);
    }
  }, [pathname]);

  // Preload heavy usage charts in background when browser is idle
  useEffect(() => {
    const preload = () => {
      import("@/shared/components/UsageStats").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/UsageChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart").catch(() => {});
    };
    if (typeof window !== "undefined") {
      if ("requestIdleCallback" in window) {
        const id = window.requestIdleCallback(preload, { timeout: 4000 });
        return () => window.cancelIdleCallback(id);
      }
      const timer = setTimeout(preload, 2500);
      return () => clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    if (!sidebarOpen) return;
    document.documentElement.classList.add("lg-sidebar-open");
    const handleEscape = (event) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.documentElement.classList.remove("lg-sidebar-open");
      document.removeEventListener("keydown", handleEscape);
    };
  }, [sidebarOpen]);

  return (
    <div ref={shellRef} className="flex h-dvh w-full overflow-clip bg-bg lg-stage lg-app-shell lg-dashboard-shell">
      <div className="lg-ambient" aria-hidden="true">
        <span className="lg-blob lg-blob-1" />
        <span className="lg-blob lg-blob-2" />
        <span className="lg-blob lg-blob-3" />
      </div>
      <ToastRegion />
      {/* Mobile sidebar overlay + drawer (mounted only when open to avoid duplicate desktop/mobile Sidebar work) */}
      {sidebarOpen && (
        <>
          <div
            aria-hidden="true"
            className="fixed inset-0 z-40 lg-scrim lg:hidden fade-in"
            onClick={handleCloseSidebar}
          />
          <div className="lg-mobile-sidebar fixed inset-y-0 left-0 z-50 p-3 lg:hidden lg-materialize">
            <Sidebar onClose={handleCloseSidebar} />
          </div>
        </>
      )}

      {/* Sidebar - Desktop */}
      <div className="hidden lg:flex h-full min-h-0 p-3 pr-0">
        <Sidebar />
      </div>

      {/* Main content */}
      <main className="flex flex-col flex-1 h-full min-h-0 min-w-0 overflow-clip relative isolate p-3">
        <Header onMenuClick={handleOpenSidebar} />
        <div ref={scrollRegionRef} className={`lg-scroll-region flex-1 custom-scrollbar ${pathname === "/dashboard/basic-chat" ? "flex flex-col overflow-hidden px-2 pb-3 pt-3 lg:px-4 lg:pt-4" : "overflow-y-auto px-2 pb-8 pt-4 lg:px-4 lg:pt-5"}`}>
          <div className={`${pathname === "/dashboard/basic-chat" ? "max-w-7xl mx-auto flex-1 w-full h-full min-h-0 flex flex-col" : "max-w-7xl mx-auto"}`}>{children}</div>
        </div>
      </main>
    </div>
  );
}
