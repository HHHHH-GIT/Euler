import { ChevronRight } from "lucide-react";
import React, { useLayoutEffect, useRef, useState } from "react";

type Position = { top: number; follow: boolean; anchor?: string; offset?: number };
const positions = new Map<string, Position>();
export const ReadingSession = React.createContext("");
const prefix = "euler:panel:";
export function forgetPanels(sessionId: string) {
  for (const k of positions.keys()) if (k.startsWith(`${sessionId}:`)) positions.delete(k);
  for (const k of Object.keys(localStorage))
    if (k.startsWith(`${prefix}${sessionId}:`)) localStorage.removeItem(k);
}
export function usePanel<T>(key: string, initial: T) {
  const load = () => {
    try {
      return (JSON.parse(localStorage.getItem(prefix + key) ?? "null") as T) ?? initial;
    } catch {
      return initial;
    }
  };
  const [entry, set] = useState(() => ({ key, value: load() }));
  const value = entry.key === key ? entry.value : load();
  const store = (next: T) => {
    try {
      localStorage.setItem(prefix + key, JSON.stringify(next));
    } catch {
      /* transient state still works */
    }
    set({ key, value: next });
  };
  return [value, store] as const;
}
export function Fold({ id, title, children }: { id: string; title: React.ReactNode; children: React.ReactNode }) {
  const [open, set] = usePanel(id, false);
  const panel=React.useId();
  return (
    <section className="min-w-0" data-anchor={id}>
      <button type="button" aria-expanded={open} aria-controls={panel} className="fold-title" onClick={() => set(!open)}>
        <ChevronRight size={15} aria-hidden style={{transform:open?"rotate(90deg)":"none"}}/>
        <span className="truncate">{title}</span>
      </button>
      <div hidden={!open} id={panel} className="pl-3 min-w-0 break-words">{open && children}</div>
    </section>
  );
}

export function useReadingPosition(
  key: string,
  ref: React.RefObject<HTMLDivElement | null>,
  follow: React.MutableRefObject<boolean>,
) {
  const [away, setAway] = useState(false);
  const last = useRef(0);
  const jump = () => {
    const el = ref.current;
    if (!el) return;
    follow.current = true;
    el.scrollTop = el.scrollHeight;
    last.current = el.scrollTop;
    setAway(false);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!key || !el) return;
    let saved = positions.get(key);
    follow.current = saved?.follow ?? true;
    setAway(!follow.current);
    let user = false;
    let dragging = false;
    const down = (e: PointerEvent) => {
      dragging = e.target === el;
    };
    const up = () => {
      dragging = false;
    };
    const mark = () => {
      user = true;
    };
    const pause = () => {
      follow.current = false;
      setAway(true);
    };
    const wheel = (e: WheelEvent) => {
      mark();
      if (e.deltaY < 0) pause();
    };
    const scroll = () => {
      if ((user || dragging) && el.scrollTop < last.current) pause();
      else if (
        (user || dragging) &&
        el.scrollTop > last.current &&
        el.scrollHeight - el.scrollTop - el.clientHeight < 64
      )
        follow.current = true;
      last.current = el.scrollTop;
      setAway(!follow.current);
      const pos: Position = { top: el.scrollTop, follow: follow.current };
      if (!follow.current) {
        const top = el.getBoundingClientRect().top;
        const anchor = [...el.querySelectorAll<HTMLElement>("[data-turn-group-id],[data-anchor]")].find(
          (n) => n.getBoundingClientRect().bottom > top,
        );
        if (anchor) {
          pos.anchor = anchor.dataset.turnGroupId ?? anchor.dataset.anchor;
          pos.offset = anchor.getBoundingClientRect().top - top;
        }
      }
      saved=pos;
      positions.set(key, pos);
      user = false;
    };
    const restore = () => {
      if (user) return;
      if (follow.current) {
        el.scrollTop = el.scrollHeight;
      } else if (saved) {
        const node =
          saved.anchor &&
          el.querySelector<HTMLElement>(
            `[data-turn-group-id="${CSS.escape(saved.anchor)}"],[data-anchor="${CSS.escape(saved.anchor)}"]`,
          );
        el.scrollTop = node
          ? el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - (saved.offset ?? 0)
          : saved.top;
      }
      last.current = el.scrollTop;
    };
    restore();
    const frame = requestAnimationFrame(restore);
    const resize = new ResizeObserver(() => {
      if (follow.current) jump();
      else if (!user && !dragging) restore();
    });
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    el.addEventListener("scroll", scroll);
    el.addEventListener("wheel", wheel, { passive: true });
    el.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    el.addEventListener("touchmove", mark);
    el.addEventListener("keydown", mark);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      el.removeEventListener("scroll", scroll);
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("pointerup", up);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("touchmove", mark);
      el.removeEventListener("keydown", mark);
    };
  }, [key, ref, follow]);
  return { away, jump };
}
