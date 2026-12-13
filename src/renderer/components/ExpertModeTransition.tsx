import React, { useEffect, useId, useState } from "react";
import type { ThemeMode } from "@shared/ipc";
import { EulerLogo } from "./EulerLogo";

export interface ExpertModeTransitionProps {
  /** Monotonically incremented each time Expert Mode is toggled ON. 0 = do not play. */
  triggerKey: number;
  theme: ThemeMode;
  reducedMotion?: boolean;
}

/**
 * Brief (~860ms) non-blocking GPU-composited Aurora Helix entrance animation
 * played when entering Euler Expert Mode. Palette is drawn directly from
 * AuroraBackdrop so Light and Dark themes remain calm and cohesive.
 */
export const ExpertModeTransition: React.FC<ExpertModeTransitionProps> = ({
  triggerKey,
  theme,
  reducedMotion = false,
}) => {
  const [activeKey, setActiveKey] = useState<number>(0);
  const uid = useId().replace(/:/g, "");

  useEffect(() => {
    if (triggerKey <= 0) return;
    setActiveKey(triggerKey);
    const duration = reducedMotion ? 320 : 880;
    const timer = window.setTimeout(() => {
      setActiveKey(0);
    }, duration);
    return () => window.clearTimeout(timer);
  }, [triggerKey, reducedMotion]);

  if (activeKey === 0) return null;

  const isDark = theme === "dark";

  if (reducedMotion) {
    return (
      <div
        key={`expert-reduced-${activeKey}`}
        data-testid="expert-mode-transition"
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[70] flex items-start justify-center"
      >
        <div
          className="h-[3px] w-full"
          style={{
            background: isDark
              ? "linear-gradient(90deg, transparent, #38bdf8, #818cf8, #a78bfa, transparent)"
              : "linear-gradient(90deg, transparent, #38bdf8, #6366f1, #8b5cf6, transparent)",
            opacity: 0.85,
          }}
        />
      </div>
    );
  }

  return (
    <div
      key={`expert-enter-${activeKey}`}
      data-testid="expert-mode-transition"
      aria-hidden="true"
      className="euler-expert-veil pointer-events-none fixed inset-0 z-[70] flex items-center justify-center overflow-hidden select-none"
      style={{
        background: isDark
          ? "radial-gradient(circle at 50% 48%, rgba(30, 58, 138, 0.22) 0%, rgba(15, 17, 22, 0.28) 55%, rgba(15, 17, 22, 0.06) 100%)"
          : "radial-gradient(circle at 50% 48%, rgba(191, 219, 254, 0.34) 0%, rgba(255, 255, 255, 0.24) 55%, rgba(255, 255, 255, 0.04) 100%)",
      }}
    >
      {/* Sweeping silk aurora ribbon matching Welcome AuroraBackdrop hues */}
      <svg
        viewBox="0 0 1440 900"
        preserveAspectRatio="none"
        className="euler-expert-ribbon-sweep absolute inset-[-12%] h-[124%] w-[124%]"
        style={{ filter: "blur(56px)" }}
      >
        <defs>
          <linearGradient id={`${uid}-sweep-1`} x1="0%" y1="30%" x2="100%" y2="70%">
            <stop offset="0%" stopColor={isDark ? "#1d4ed8" : "#60a5fa"} stopOpacity="0.06" />
            <stop offset="36%" stopColor={isDark ? "#2563eb" : "#38bdf8"} stopOpacity={isDark ? "0.56" : "0.62"} />
            <stop offset="68%" stopColor={isDark ? "#6366f1" : "#818cf8"} stopOpacity={isDark ? "0.52" : "0.52"} />
            <stop offset="100%" stopColor={isDark ? "#0ea5e9" : "#67e8f9"} stopOpacity="0.08" />
          </linearGradient>
          <linearGradient id={`${uid}-sweep-2`} x1="100%" y1="20%" x2="0%" y2="80%">
            <stop offset="0%" stopColor={isDark ? "#7c3aed" : "#a78bfa"} stopOpacity="0.05" />
            <stop offset="48%" stopColor={isDark ? "#8b5cf6" : "#c084fc"} stopOpacity={isDark ? "0.42" : "0.44"} />
            <stop offset="100%" stopColor={isDark ? "#38bdf8" : "#67e8f9"} stopOpacity="0.06" />
          </linearGradient>
        </defs>
        <path
          d="M -120 420 C 240 240, 560 560, 920 340 C 1180 180, 1380 280, 1580 200 L 1580 430 C 1300 540, 1080 390, 820 530 C 480 710, 180 440, -120 620 Z"
          fill={`url(#${uid}-sweep-1)`}
        />
        <path
          d="M -100 590 C 280 680, 620 380, 980 510 C 1220 600, 1410 460, 1580 510 L 1580 690 C 1320 640, 1120 770, 840 650 C 500 510, 220 770, -100 710 Z"
          fill={`url(#${uid}-sweep-2)`}
        />
      </svg>

      {/* Expanding precision Euler orbital helix ring */}
      <svg
        width="320"
        height="320"
        viewBox="0 0 320 320"
        fill="none"
        className="euler-expert-ring-expand absolute"
      >
        <defs>
          <linearGradient id={`${uid}-ring`} x1="20" y1="20" x2="300" y2="300" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={isDark ? "#38bdf8" : "#2563eb"} stopOpacity="0.1" />
            <stop offset="42%" stopColor={isDark ? "#60a5fa" : "#38bdf8"} stopOpacity="0.85" />
            <stop offset="72%" stopColor={isDark ? "#818cf8" : "#6366f1"} stopOpacity="0.78" />
            <stop offset="100%" stopColor={isDark ? "#a78bfa" : "#8b5cf6"} stopOpacity="0.08" />
          </linearGradient>
        </defs>
        <circle
          cx="160"
          cy="160"
          r="98"
          stroke={`url(#${uid}-ring)`}
          strokeWidth="1.5"
          strokeDasharray="6 6"
          opacity="0.75"
        />
        <ellipse
          cx="160"
          cy="160"
          rx="124"
          ry="56"
          transform="rotate(-24 160 160)"
          stroke={`url(#${uid}-ring)`}
          strokeWidth="1.75"
          opacity="0.85"
        />
        <ellipse
          cx="160"
          cy="160"
          rx="124"
          ry="56"
          transform="rotate(34 160 160)"
          stroke={`url(#${uid}-ring)`}
          strokeWidth="1.25"
          opacity="0.55"
        />
      </svg>

      {/* Center calm glass emblem */}
      <div
        className="euler-expert-badge-pop relative flex items-center gap-3 rounded-2xl border px-5 py-3"
        style={{
          background: isDark ? "rgba(24, 26, 31, 0.84)" : "rgba(255, 255, 255, 0.88)",
          borderColor: isDark ? "rgba(129, 140, 248, 0.34)" : "rgba(59, 130, 246, 0.24)",
          backdropFilter: "blur(18px)",
          WebkitBackdropFilter: "blur(18px)",
          boxShadow: isDark
            ? "0 18px 46px -12px rgba(0, 0, 0, 0.65), 0 0 28px -6px rgba(56, 189, 248, 0.24)"
            : "0 18px 42px -12px rgba(37, 99, 235, 0.18), 0 0 24px -6px rgba(129, 140, 248, 0.2)",
        }}
      >
        <EulerLogo size={28} />
        <div className="flex flex-col">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              Expert Mode
            </span>
            <span
              className="rounded-full px-1.5 py-[1px] text-[10.5px] font-medium"
              style={{
                background: isDark ? "rgba(56, 189, 248, 0.16)" : "rgba(37, 99, 235, 0.1)",
                color: isDark ? "#7dd3fc" : "#2563eb",
              }}
            >
              DAG 并行编排
            </span>
          </div>
          <span className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
            先调研规划 · 后并行验收 · 一次交付
          </span>
        </div>
      </div>
    </div>
  );
};
