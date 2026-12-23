import React, { useEffect, useId } from "react";
import { EULER_ARCS } from "./EulerLogo";

// The five original half-turns in drawing order. Rear turns are painted first.
const pigment = [
  ["#35dec5", "#10afe1", "#296afa", "#3732a4"],
  ["#3732a4", "#192567", "#265acc", "#47c9fc"],
  ["#47c9fc", "#5787ff", "#8662f3", "#6826a7"],
  ["#6826a7", "#331b76", "#7241cb", "#b981fa"],
  ["#b981fa", "#dc6fc4", "#ff8276", "#ffbd68"],
];

// Offset the logo's samples along their normals to give the strip a tapered
// cross-section. Smooth the edges with quadratic midpoints at display scale.
function ribbon(arc: string, index: number) {
  const points = arc
    .slice(1)
    .split("L")
    .map((pair) => pair.split(",").map(Number));
  const last = points.length - 1;
  const edge = (side: number) =>
    points.map(([x, y], i) => {
      const [a, b] = points[Math.max(0, i - 1)],
        [c, d] = points[Math.min(last, i + 1)];
      const t = i / last;
      const tip = index === 0 ? Math.min(1, t * 2.4) : index === 4 ? Math.min(1, (1 - t) * 2.4) : 1;
      const width = (1.25 + (index % 2 ? 0.28 : 1.82) * Math.sin(Math.PI * t)) * (0.07 + 0.93 * tip);
      const length = Math.hypot(c - a, d - b);
      const k = (side * width) / length;
      const join = (i === 0 && index ? -0.28 : i === last && index < 4 ? 0.28 : 0) / length;
      return [x - (d - b) * k + (c - a) * join, y + (c - a) * k + (d - b) * join];
    });
  function smooth(p: number[][]) {
    const n = (v: number) => v.toFixed(3);
    let path = `${n(p[0][0])},${n(p[0][1])}`;
    for (let i = 1; i < last; i++) {
      const [x, y] = p[i];
      path += `Q${n(x)},${n(y)} ${n((x + p[i + 1][0]) / 2)},${n((y + p[i + 1][1]) / 2)}`;
    }
    return `${path}L${n(p[last][0])},${n(p[last][1])}`;
  }
  const strip = (u: number, v: number) => `M${smooth(edge(u))}L${smooth(edge(v).reverse())}Z`;
  return {
    body: strip(-1, 1),
    shade: strip(0.38, 1),
    facet: strip(-0.96, -0.42),
    rim: strip(-0.83, -0.72),
    thread: `M${smooth(edge(1.36))}`,
  };
}
const bands = EULER_ARCS.map(ribbon);

export function EulerCurve() {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="14 20 72 60" fill="none" aria-hidden="true">
      <defs>
        {EULER_ARCS.map((arc, i) => {
          const [x1, y1] = arc.slice(1).split("L")[0].split(",");
          const [x2, y2] = arc.split("L").at(-1)!.split(",");
          return (
            <React.Fragment key={i}>
              <linearGradient id={`${id}-ink-${i}`} gradientUnits="userSpaceOnUse" x1={x1} y1={y1} x2={x2} y2={y2}>
                {pigment[i].map((color, j) => (
                  <stop key={color} offset={j / 3} stopColor={color} />
                ))}
              </linearGradient>
              <mask id={`${id}-draw-${i}`} maskUnits="userSpaceOnUse" x="10" y="15" width="80" height="70">
                <path
                  className="ribbon-reveal"
                  d={arc}
                  stroke="white"
                  strokeWidth="11"
                  pathLength="1"
                  strokeDasharray="1.05 1.3"
                  strokeLinecap="round"
                  style={{ animationDelay: `${i * 91}ms` }}
                />
              </mask>
            </React.Fragment>
          );
        })}
      </defs>
      {[3, 1, 4, 2, 0].map((i) => {
        const band = bands[i];
        const ink = `url(#${id}-ink-${i})`;
        return (
          <g key={i} mask={`url(#${id}-draw-${i})`}>
            <path d={band.body} fill={ink} stroke={ink} strokeWidth=".12" />
            <path d={band.shade} fill="#161553" opacity=".2" />
            <path d={band.facet} fill="white" opacity=".23" />
            <path d={band.rim} fill="white" opacity=".68" />
            {i % 2 === 0 && <path d={band.thread} stroke={ink} strokeWidth=".19" opacity=".74" />}
          </g>
        );
      })}
    </svg>
  );
}

export function ExpertModeTransition({
  triggerKey,
  reducedMotion,
  onFinish,
}: {
  triggerKey: number;
  reducedMotion: boolean;
  onFinish: () => void;
}) {
  useEffect(() => {
    if (!triggerKey) return;
    if (reducedMotion || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onFinish();
      return;
    }
    const timer = setTimeout(onFinish, 1100);
    return () => clearTimeout(timer);
  }, [triggerKey, reducedMotion, onFinish]);
  if (!triggerKey || reducedMotion) return null;
  return (
    <div key={triggerKey} className="expert-curve" aria-hidden="true">
      <EulerCurve />
    </div>
  );
}
