import React from "react";
import type { ThemeMode } from "@shared/ipc";

export interface AuroraBackdropProps {
  theme: ThemeMode;
  intensity?: "hero" | "ambient";
}

/**
 * Soft, flowing silk-ribbon aurora backdrop with heavy gaussian blur and frosted haze.
 * GPU-composited (`transform`-only keyframes) for 60fps calm motion on both Light & Dark themes.
 */
export function AuroraBackdrop({ theme, intensity = "hero" }: AuroraBackdropProps) {
  const isDark = theme === "dark";
  const hero = intensity === "hero";
  const opacityScale = hero ? (isDark ? 0.65 : 0.88) : isDark ? 0.34 : 0.48;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
      style={{
        background: isDark
          ? "radial-gradient(circle at 50% 0%, #151926 0%, #0f1116 62%, #0c0d11 100%)"
          : "radial-gradient(circle at 50% 0%, #f8fbff 0%, #ffffff 62%, #f8fafc 100%)",
      }}
    >
      {/* Flowing silk ribbon layer */}
      <div
        className="absolute inset-[-18%]"
        style={{
          opacity: opacityScale,
          filter: hero ? "blur(72px)" : "blur(88px)",
          transition: "opacity 500ms ease, filter 500ms ease",
        }}
      >
        {/* Ribbon 1 — sweeping top-left to center-right sky/cobalt silk band */}
        <svg
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
          className="pi-aurora-a absolute inset-0 h-full w-full"
        >
          <defs>
            <linearGradient id="pi-ribbon-grad-1" x1="0%" y1="15%" x2="100%" y2="85%">
              <stop offset="0%" stopColor={isDark ? "#1d4ed8" : "#60a5fa"} stopOpacity="0.15" />
              <stop offset="38%" stopColor={isDark ? "#2563eb" : "#38bdf8"} stopOpacity={isDark ? "0.55" : "0.62"} />
              <stop offset="72%" stopColor={isDark ? "#6366f1" : "#818cf8"} stopOpacity={isDark ? "0.48" : "0.52"} />
              <stop offset="100%" stopColor={isDark ? "#38bdf8" : "#bae6fd"} stopOpacity="0.12" />
            </linearGradient>
          </defs>
          <path
            d="M -120 260 C 220 90, 520 430, 880 230 C 1140 90, 1340 240, 1560 150 L 1560 410 C 1280 510, 1080 320, 820 460 C 480 640, 180 340, -120 510 Z"
            fill="url(#pi-ribbon-grad-1)"
          />
        </svg>

        {/* Ribbon 2 — soft lavender / rose-mist counter-flowing ribbon */}
        <svg
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
          className="pi-aurora-b absolute inset-0 h-full w-full"
        >
          <defs>
            <linearGradient id="pi-ribbon-grad-2" x1="100%" y1="10%" x2="0%" y2="90%">
              <stop offset="0%" stopColor={isDark ? "#7c3aed" : "#c084fc"} stopOpacity="0.14" />
              <stop offset="44%" stopColor={isDark ? "#8b5cf6" : "#a78bfa"} stopOpacity={isDark ? "0.42" : "0.48"} />
              <stop offset="76%" stopColor={isDark ? "#ec4899" : "#f9a8d4"} stopOpacity={isDark ? "0.26" : "0.34"} />
              <stop offset="100%" stopColor={isDark ? "#6366f1" : "#ddd6fe"} stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <path
            d="M -100 560 C 260 690, 620 340, 980 520 C 1220 640, 1390 480, 1560 560 L 1560 790 C 1320 710, 1120 860, 860 720 C 520 540, 220 850, -100 740 Z"
            fill="url(#pi-ribbon-grad-2)"
          />
        </svg>

        {/* Ribbon 3 — subtle mint/cyan luminous veil cutting diagonally across center */}
        <svg
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
          className="pi-aurora-c absolute inset-0 h-full w-full"
        >
          <defs>
            <linearGradient id="pi-ribbon-grad-3" x1="15%" y1="90%" x2="85%" y2="10%">
              <stop offset="0%" stopColor={isDark ? "#0d9488" : "#5eead4"} stopOpacity="0.1" />
              <stop offset="50%" stopColor={isDark ? "#0ea5e9" : "#67e8f9"} stopOpacity={isDark ? "0.36" : "0.44"} />
              <stop offset="100%" stopColor={isDark ? "#3b82f6" : "#93c5fd"} stopOpacity="0.1" />
            </linearGradient>
          </defs>
          <path
            d="M 80 760 C 420 520, 740 580, 1080 310 C 1250 175, 1410 150, 1540 120 L 1540 310 C 1370 340, 1210 380, 1020 510 C 690 735, 380 680, 80 880 Z"
            fill="url(#pi-ribbon-grad-3)"
          />
        </svg>
      </div>

      {/* Frosted soft veil to keep typography crisp and airy */}
      <div
        className="absolute inset-0"
        style={{
          background: isDark
            ? "linear-gradient(180deg, rgba(15,17,22,0.34) 0%, rgba(15,17,22,0.52) 100%)"
            : "linear-gradient(180deg, rgba(255,255,255,0.32) 0%, rgba(255,255,255,0.58) 100%)",
          backdropFilter: "blur(22px)",
          WebkitBackdropFilter: "blur(22px)",
        }}
      />
    </div>
  );
}
