import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";

export function ToggleSwitch({
  checked,
  disabled,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40 ${
        disabled ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
      } ${
        checked
          ? "border-[var(--accent)] bg-[var(--accent)]"
          : "border-[var(--border-default)] bg-[var(--bg-hover)]"
      }`}
      style={{ transitionDuration: "180ms", transitionTimingFunction: "var(--ease-out)" }}
    >
      <span
        className={`pointer-events-none inline-block h-[16px] w-[16px] rounded-full bg-white shadow-sm transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
        style={{ transitionDuration: "180ms", transitionTimingFunction: "var(--ease-out)" }}
      />
    </button>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  badgeTone?: "neutral" | "accent" | "ok" | "warn" | "err";
  icon?: React.ReactNode;
  dotClass?: string;
  keywords?: string;
}

function badgeClass(tone: SelectOption["badgeTone"] = "neutral"): string {
  switch (tone) {
    case "accent":
      return "bg-[var(--accent-soft)] text-[var(--accent)]";
    case "ok":
      return "bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "warn":
      return "bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "err":
      return "bg-[var(--status-err-soft)] text-[var(--status-err)]";
    default:
      return "bg-[var(--bg-subtle)] text-[var(--text-muted)]";
  }
}

export function SelectDropdown({
  value,
  options,
  onChange,
  placeholder = "请选择",
  disabled,
  size = "md",
  searchable = false,
  searchPlaceholder = "搜索…",
  align = "left",
  triggerClassName = "",
  menuClassName = "",
  testId,
  showDescriptionInTrigger = false,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  searchable?: boolean;
  searchPlaceholder?: string;
  align?: "left" | "right";
  triggerClassName?: string;
  menuClassName?: string;
  testId?: string;
  showDescriptionInTrigger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (searchable) {
      requestAnimationFrame(() => searchRef.current?.focus());
    }
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, searchable]);

  const selected = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => {
      const hay = `${o.label} ${o.description ?? ""} ${o.badge ?? ""} ${o.keywords ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [options, query]);

  const isCompact = size === "sm";

  return (
    <div ref={containerRef} className="relative min-w-0">
      <button
        type="button"
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`w-full flex items-center justify-between gap-2 border text-left transition-colors ${
          isCompact
            ? "h-8 rounded-[8px] px-2.5 text-[12.5px]"
            : showDescriptionInTrigger
              ? "rounded-[9px] px-3 py-2 text-[13px]"
              : "h-9 rounded-[9px] px-3 text-[13px]"
        } ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"} ${
          open
            ? "border-[var(--accent)] bg-[var(--bg-canvas)] ring-2 ring-[var(--accent)]/15"
            : "border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]/55"
        } ${triggerClassName}`}
        style={{ transitionDuration: "140ms", transitionTimingFunction: "var(--ease-out)" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {selected?.dotClass && (
            <span className={`h-2 w-2 shrink-0 rounded-full ${selected.dotClass}`} />
          )}
          {selected?.icon && <span className="shrink-0 flex items-center">{selected.icon}</span>}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`truncate font-medium ${
                  selected ? "text-[var(--text-primary)]" : "text-[var(--text-faint)]"
                }`}
              >
                {selected ? selected.label : placeholder}
              </span>
              {selected?.badge && !showDescriptionInTrigger && (
                <span
                  className={`shrink-0 rounded px-1.5 py-[1px] text-[10.5px] font-medium ${badgeClass(selected.badgeTone)}`}
                >
                  {selected.badge}
                </span>
              )}
            </div>
            {showDescriptionInTrigger && selected?.description && (
              <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                {selected.description}
              </div>
            )}
          </div>
        </div>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? "rotate-180" : ""
          }`}
          style={{ transitionDuration: "160ms" }}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute top-full z-40 mt-1.5 min-w-full rounded-[11px] border border-[var(--border-default)] bg-[var(--bg-popover)] p-1.5 ${
            align === "right" ? "right-0" : "left-0"
          } ${menuClassName}`}
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          {searchable && (
            <div className="mb-1.5 flex items-center gap-2 rounded-[7px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                className="w-full min-w-0 bg-transparent text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
              />
            </div>
          )}

          <div className="max-h-64 overflow-y-auto space-y-0.5">
            {filtered.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-[12.5px] text-[var(--text-muted)]">
                无匹配项
              </div>
            ) : (
              filtered.map((opt) => {
                const active = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2.5 rounded-[7px] px-2.5 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {opt.dotClass && (
                        <span className={`h-2 w-2 shrink-0 rounded-full ${opt.dotClass}`} />
                      )}
                      {opt.icon && <span className="shrink-0 flex items-center">{opt.icon}</span>}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate text-[13px] font-medium">{opt.label}</span>
                          {opt.badge && (
                            <span
                              className={`shrink-0 rounded px-1.5 py-[0.5px] text-[10.5px] font-medium ${badgeClass(opt.badgeTone)}`}
                            >
                              {opt.badge}
                            </span>
                          )}
                        </div>
                        {opt.description && (
                          <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                            {opt.description}
                          </div>
                        )}
                      </div>
                    </div>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function NumberField({
  value,
  onChange,
  onCommit,
  min,
  max,
  step,
  unit,
  disabled,
  className = "",
  ariaLabel,
}: {
  value: number;
  onChange?: (next: number) => void;
  onCommit?: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const clamp = (n: number) => {
    let out = n;
    if (min !== undefined) out = Math.max(min, out);
    if (max !== undefined) out = Math.min(max, out);
    return out;
  };

  const commit = () => {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = clamp(Math.round(parsed));
    setDraft(String(clamped));
    if (onCommit && clamped !== value) onCommit(clamped);
    else if (onChange && clamped !== value) onChange(clamped);
  };

  return (
    <div
      className={`flex h-9 items-center rounded-[9px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent)]/15 transition-colors ${
        disabled ? "opacity-50" : ""
      } ${className}`}
    >
      <input
        type="number"
        aria-label={ariaLabel}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          if (onChange && !onCommit) {
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed)) {
              onChange(clamp(parsed));
            }
          }
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        className="w-full min-w-0 bg-transparent text-[13px] font-medium tabular-nums text-[var(--text-primary)] focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      {unit && (
        <span className="ml-2 shrink-0 select-none text-[12px] text-[var(--text-muted)]">
          {unit}
        </span>
      )}
    </div>
  );
}
