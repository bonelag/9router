"use client";

import { cn } from "@/shared/utils/cn";

const variants = {
  primary: "bg-[#e56a4a] hover:bg-[#c24a2f] text-white disabled:bg-surface-3 disabled:text-text-muted",
  secondary: "bg-white/50 hover:bg-white/65 dark:bg-white/10 dark:hover:bg-white/14 border border-border text-text-main disabled:opacity-50",
  outline: "bg-transparent border border-border text-text-main hover:bg-black/[0.03] dark:hover:bg-white/[0.05]",
  ghost: "text-text-muted hover:bg-black/[0.04] dark:hover:bg-white/[0.06] hover:text-text-main",
  danger: "bg-red-600 hover:bg-red-700 text-white disabled:bg-surface-3 disabled:text-text-muted",
  success: "bg-green-700 hover:bg-green-800 text-white disabled:bg-surface-3 disabled:text-text-muted",
};

const sizes = {
  xs: "h-6 px-2.5 text-[11px] rounded-full gap-1.5",
  sm: "h-7 px-3 text-xs rounded-full gap-1.5",
  md: "h-9 px-4 text-sm rounded-full gap-2",
  lg: "h-11 px-6 text-sm rounded-full gap-2",
};

const iconSizes = {
  xs: "text-[14px]",
  sm: "text-[16px]",
  md: "text-[18px]",
  lg: "text-[18px]",
};

export default function Button({
  children,
  variant = "primary",
  size = "md",
  type = "button",
  icon,
  iconRight,
  iconSize,
  iconClassName,
  disabled = false,
  loading = false,
  fullWidth = false,
  className,
  ...props
}) {
  const iconCls = cn(
    "material-symbols-outlined shrink-0",
    iconSize || iconSizes[size] || "text-[16px]",
    iconClassName
  );

  return (
    <button
      type={type}
      className={cn(
        "lg-btn inline-flex items-center justify-center gap-2 font-semibold cursor-pointer whitespace-nowrap",
        "transition-[background-color,border-color,color,opacity,transform] duration-100 ease-out",
        "active:scale-[0.97] disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100",
        variants[variant],
        sizes[size],
        fullWidth && "w-full",
        className
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? (
        <span aria-hidden="true" className={cn(iconCls, "animate-spin")}>progress_activity</span>
      ) : icon ? (
        <span aria-hidden="true" className={iconCls}>{icon}</span>
      ) : null}
      {children}
      {iconRight && !loading && (
        <span aria-hidden="true" className={iconCls}>{iconRight}</span>
      )}
    </button>
  );
}
