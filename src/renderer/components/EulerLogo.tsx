import React, { useId, useState } from "react";

export interface EulerLogoProps {
  size?: number;
  className?: string;
}

// Mathematically projected 3D Euler formula helix: e^(i*theta) = cos(theta) + i*sin(theta)
// 2.5 turns along the real axis at 3/4 isometric perspective (yaw 0.76 rad, diagonal tilt -0.66 rad).
const ARC_3_BACK =
  "M63.56,59.93L62.67,60.39L61.65,60.65L60.53,60.69L59.33,60.52L58.07,60.13L56.78,59.54L55.49,58.74L54.2,57.75L52.96,56.58L51.78,55.25L50.68,53.77L49.68,52.17L48.8,50.45L48.07,48.65L47.48,46.78L47.07,44.88L46.83,42.96L46.78,41.05L46.92,39.17L47.25,37.36L47.78,35.62L48.5,34L49.41,32.51L50.5,31.17L51.76,29.99";

const ARC_1_BACK =
  "M48.81,72.19L47.94,72.62L46.94,72.84L45.83,72.83L44.63,72.61L43.38,72.16L42.09,71.51L40.78,70.64L39.49,69.58L38.23,68.34L37.03,66.93L35.91,65.38L34.89,63.69L33.99,61.9L33.23,60.02L32.62,58.08L32.18,56.11L31.92,54.12L31.85,52.15L31.98,50.21L32.3,48.34L32.82,46.56L33.54,44.9L34.46,43.37L35.55,42L36.83,40.81";

const ARC_4_FRONT =
  "M51.76,29.99L53.17,29L54.72,28.22L56.39,27.64L58.15,27.28L59.99,27.14L61.87,27.22L63.77,27.52L65.67,28.03L67.53,28.74L69.34,29.63L71.05,30.69L72.66,31.9L74.13,33.23L75.44,34.65L76.59,36.14L77.54,37.67L78.31,39.2L78.86,40.72L79.21,42.19L79.35,43.58L79.29,44.88L79.04,46.04L78.59,47.07L77.98,47.92L77.2,48.6";
const ARC_4_GAP =
  "M58.15,27.28L59.99,27.14L61.87,27.22L63.77,27.52L65.67,28.03L67.53,28.74L69.34,29.63L71.05,30.69L72.66,31.9L74.13,33.23L75.44,34.65L76.59,36.14L77.54,37.67L78.31,39.2L78.86,40.72L79.21,42.19L79.35,43.58L79.29,44.88L79.04,46.04L78.59,47.07L77.98,47.92L77.2,48.6";

const ARC_2_FRONT =
  "M36.83,40.81L38.26,39.8L39.84,39.01L41.54,38.43L43.34,38.08L45.22,37.96L47.15,38.06L49.11,38.39L51.07,38.93L53,39.68L54.87,40.61L56.66,41.72L58.33,42.97L59.87,44.34L61.26,45.81L62.47,47.34L63.5,48.91L64.32,50.48L64.94,52.03L65.35,53.52L65.54,54.93L65.53,56.24L65.31,57.41L64.9,58.43L64.31,59.27L63.56,59.93";
const ARC_2_GAP =
  "M43.34,38.08L45.22,37.96L47.15,38.06L49.11,38.39L51.07,38.93L53,39.68L54.87,40.61L56.66,41.72L58.33,42.97L59.87,44.34L61.26,45.81L62.47,47.34L63.5,48.91L64.32,50.48L64.94,52.03L65.35,53.52L65.54,54.93L65.53,56.24";

const ARC_0_FRONT =
  "M20.65,52.52L22.1,51.51L23.7,50.71L25.43,50.14L27.28,49.79L29.21,49.69L31.19,49.82L33.21,50.18L35.24,50.76L37.23,51.54L39.18,52.52L41.04,53.67L42.79,54.97L44.41,56.39L45.88,57.91L47.17,59.48L48.27,61.09L49.17,62.7L49.85,64.28L50.32,65.8L50.57,67.23L50.61,68.54L50.44,69.71L50.08,70.72L49.53,71.56L48.81,72.19";
const ARC_0_GAP =
  "M20.65,52.52L22.1,51.51L23.7,50.71L25.43,50.14L27.28,49.79L29.21,49.69L31.19,49.82L33.21,50.18L35.24,50.76L37.23,51.54L39.18,52.52L41.04,53.67L42.79,54.97L44.41,56.39L45.88,57.91L47.17,59.48L48.27,61.09L49.17,62.7L49.85,64.28L50.32,65.8L50.57,67.23L50.61,68.54";

export const EulerLogo: React.FC<EulerLogoProps> = ({ size = 24, className = "" }) => {
  const uid = useId().replace(/:/g, "");
  // Boost stroke slightly at small icon sizes so the 3D helix reads clearly at 16–24px
  const strokeBoost = size <= 24 ? 1.18 : size <= 36 ? 1.08 : 1.0;
  const backW = +(4.2 * strokeBoost).toFixed(2);
  const frontW = +(4.75 * strokeBoost).toFixed(2);
  const gapW = +(frontW + 3.1 * strokeBoost).toFixed(2);
  const axisW = +(1.55 * strokeBoost).toFixed(2);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
      aria-label="Euler"
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="0" y1="0" x2="0" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#17181C" />
          <stop offset="100%" stopColor="#0D0E11" />
        </linearGradient>
        <linearGradient id={`${uid}-axis`} x1="26.65" y1="68.84" x2="71.34" y2="34.16" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0" />
          <stop offset="18%" stopColor="#FFFFFF" stopOpacity="0.26" />
          <stop offset="82%" stopColor="#FFFFFF" stopOpacity="0.26" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${uid}-b3`} x1="63.56" y1="59.93" x2="51.76" y2="29.99" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#949CA9" />
          <stop offset="50%" stopColor="#5F6775" />
          <stop offset="100%" stopColor="#949CA9" />
        </linearGradient>
        <linearGradient id={`${uid}-b1`} x1="48.81" y1="72.19" x2="36.83" y2="40.81" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ABB3C0" />
          <stop offset="50%" stopColor="#6D7685" />
          <stop offset="100%" stopColor="#B0B8C5" />
        </linearGradient>
        <linearGradient id={`${uid}-f4`} x1="51.76" y1="29.99" x2="77.2" y2="48.6" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9DA5B3" />
          <stop offset="52%" stopColor="#E6EAF0" />
          <stop offset="100%" stopColor="#CDD3DE" />
        </linearGradient>
        <linearGradient id={`${uid}-f2`} x1="36.83" y1="40.81" x2="63.56" y2="59.93" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#BAC2CF" />
          <stop offset="50%" stopColor="#FAFAFC" />
          <stop offset="100%" stopColor="#A6AEBC" />
        </linearGradient>
        <linearGradient id={`${uid}-f0`} x1="20.65" y1="52.52" x2="48.81" y2="72.19" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E4E8EF" />
          <stop offset="48%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#B8C0CD" />
        </linearGradient>
      </defs>

      {/* Matte obsidian architectural squircle */}
      <rect x="2" y="2" width="96" height="96" rx="22" fill={`url(#${uid}-bg)`} />
      <rect x="2.75" y="2.75" width="94.5" height="94.5" rx="21.25" stroke="#FFFFFF" strokeOpacity="0.12" strokeWidth="1.5" />

      {/* Back helix strands (deepest layer) */}
      <path d={ARC_3_BACK} stroke={`url(#${uid}-b3)`} strokeWidth={backW} strokeLinecap="round" strokeLinejoin="round" />
      <path d={ARC_1_BACK} stroke={`url(#${uid}-b1)`} strokeWidth={backW} strokeLinecap="round" strokeLinejoin="round" />

      {/* Central real-axis spine (in front of back arcs, behind front arcs) */}
      <line x1="26.65" y1="68.84" x2="71.34" y2="34.16" stroke={`url(#${uid}-axis)`} strokeWidth={axisW} strokeLinecap="round" />

      {/* Front-right coil with crisp knockout gap */}
      <path d={ARC_4_GAP} stroke="#111215" strokeWidth={gapW} strokeLinecap="butt" strokeLinejoin="round" />
      <path d={ARC_4_FRONT} stroke={`url(#${uid}-f4)`} strokeWidth={frontW} strokeLinecap="round" strokeLinejoin="round" />

      {/* Front-middle coil with crisp knockout gap */}
      <path d={ARC_2_GAP} stroke="#111215" strokeWidth={gapW} strokeLinecap="butt" strokeLinejoin="round" />
      <path d={ARC_2_FRONT} stroke={`url(#${uid}-f2)`} strokeWidth={frontW} strokeLinecap="round" strokeLinejoin="round" />

      {/* Front-left coil (closest to viewer) with crisp knockout gap */}
      <path d={ARC_0_GAP} stroke="#111215" strokeWidth={gapW} strokeLinecap="butt" strokeLinejoin="round" />
      <path d={ARC_0_FRONT} stroke={`url(#${uid}-f0)`} strokeWidth={frontW} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
};

type EulerToken = "e" | "i" | "pi" | "bin";

export interface EulerIdentityFormulaProps {
  piVersion?: string;
  align?: "center" | "left";
  compact?: boolean;
  className?: string;
}

/**
 * Quiet interactive typographic signature of Euler's identity: e^{iπ} + 1 = 0.
 * Hovering individual glyphs reveals the four-part engineering metaphor without visual noise.
 */
export const EulerIdentityFormula: React.FC<EulerIdentityFormulaProps> = ({
  piVersion,
  align = "center",
  compact = false,
  className = "",
}) => {
  const [hovered, setHovered] = useState<EulerToken | null>(null);

  const hints: Record<EulerToken, string> = {
    e: "e · Euler — 多智能体编程工作台",
    i: "i · for i — 持续迭代的智能体循环",
    pi: piVersion ? `π · Pi ${piVersion} 内核引擎` : "π · Pi 内核引擎",
    bin: "0 / 1 · 二进制 — 程序大厦的根基",
  };

  const glyphCls = (token: EulerToken) =>
    `cursor-default rounded px-[1.5px] transition-colors duration-150 ${
      hovered === token
        ? "text-[var(--text-primary)] bg-[var(--bg-hover)]"
        : "hover:text-[var(--text-primary)]"
    }`;

  return (
    <div
      className={`inline-flex flex-col ${align === "center" ? "items-center" : "items-start"} select-none ${className}`}
      onMouseLeave={() => setHovered(null)}
    >
      <div
        className={`font-serif tracking-[0.04em] text-[var(--text-muted)] ${
          compact ? "text-[12.5px]" : "text-[14px]"
        }`}
        aria-label="e^(iπ) + 1 = 0"
      >
        <span
          className={`italic ${glyphCls("e")}`}
          onMouseEnter={() => setHovered("e")}
        >
          e
        </span>
        <sup className="ml-[0.5px] text-[0.72em] leading-none">
          <span
            className={`italic ${glyphCls("i")}`}
            onMouseEnter={() => setHovered("i")}
          >
            i
          </span>
          <span
            className={`italic ${glyphCls("pi")}`}
            onMouseEnter={() => setHovered("pi")}
          >
            π
          </span>
        </sup>
        <span className="mx-1 text-[var(--text-faint)]">+</span>
        <span
          className={`tabular-nums ${glyphCls("bin")}`}
          onMouseEnter={() => setHovered("bin")}
        >
          1
        </span>
        <span className="mx-1 text-[var(--text-faint)]">=</span>
        <span
          className={`tabular-nums ${glyphCls("bin")}`}
          onMouseEnter={() => setHovered("bin")}
        >
          0
        </span>
      </div>
      {!compact && (
        <div
          className={`mt-1 h-[18px] text-[11.5px] text-[var(--text-muted)] transition-opacity duration-150 ${
            hovered ? "opacity-100" : "opacity-0"
          }`}
        >
          {hovered ? hints[hovered] : "\u00A0"}
        </div>
      )}
    </div>
  );
};

export const EULER_ARCS = [ARC_0_FRONT, ARC_1_BACK, ARC_2_FRONT, ARC_3_BACK, ARC_4_FRONT] as const;
