import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { CodexSubscription, CodexLimitWindow } from "@shared/ipc";

function intervalName({seconds, secondary}: CodexLimitWindow) {
  if (!seconds) return secondary ? "次要窗口" : "主要窗口";
  if (seconds === 604800) return "每周";
  if (seconds === 86400) return "每日";
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  return `${Math.ceil(seconds / 60)} 分钟`;
}

function Limit({item}: {item: CodexLimitWindow}) {
  const remaining = Math.max(0, 100 - item.used);
  const title = [item.group, intervalName(item)].filter(Boolean).join(" · ");
  const reset = item.resetAt && new Date(item.resetAt);
  return <div className="my-2">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <span className="break-all">{title}</span>
      <span className="tabular-nums">剩余 {Number(remaining.toFixed(2))}%</span>
    </div>
    <div role="meter" aria-label={title + "剩余额度"} aria-valuenow={remaining}
      aria-valuemin={0} aria-valuemax={100} className="my-1 h-1 overflow-hidden rounded-full bg-[var(--border-subtle)]">
      <div className="h-full rounded-full bg-[var(--accent)]" style={{width: remaining + "%"}} />
    </div>
    {reset ? <div className="text-[12px] text-[var(--text-muted)]" title={reset.toLocaleString()}>
      {reset.toLocaleString("zh-CN", {month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit"})} 重置
    </div> : null}
  </div>;
}

export function CodexSubscriptionPanel({provider, compact = false, supported = true}: {provider:string; compact?: boolean; supported?: boolean}) {
  const [info, setInfo] = useState<CodexSubscription>();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const loading = useRef(false);

  async function refresh(force = false) {
    if (loading.current) return;
    const id = ++generation.current;
    loading.current = true;
    setBusy(true);
    try {
      const next = await window.euler.getCodexSubscription(force,provider);
      if (generation.current === id) {
        setInfo(next);
        setError("");
      }
    } catch {
      if (generation.current === id) setError("无法读取订阅状态，请稍后刷新。");
    } finally {
      if (generation.current === id) {
        loading.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, provider === "openai" ? 5_000 : 65_000);
    return () => {
      generation.current++;
      loading.current = false;
      clearInterval(timer);
    };
  }, [provider]);

  async function toggle() {
    if (!info || saving || busy) return;
    setSaving(true);
    loading.current = true;
    try {
      const fast = await window.euler.setCodexFast(!info.fast,provider);
      setInfo({...info, fast});
      setError("");
    } catch {
      setError("Fast 设置未保存，请检查订阅登录状态。");
    } finally {
      loading.current = false;
      setSaving(false);
    }
  }

  if (info && !info.connected) return null;
  const usage = info?.usage;
  const plan = usage?.plan?.replace(/_/g," ").replace(/\b\w/g, c => c.toUpperCase());
  const main = usage?.windows.filter(w => !w.group) ?? [];
  const extra = usage?.windows.filter(w => w.group) ?? [];
  return <section aria-label="ChatGPT 订阅" className={`text-[13px] text-[var(--text-secondary)] ${compact ?
    "mb-2 border-b border-[var(--border-subtle)] px-1 pb-2" :
    "mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3"}`}>
    <div className="flex items-center gap-2">
      <strong className="mr-auto font-medium text-[var(--text-primary)]">ChatGPT {plan || "订阅"}</strong>
      {usage && <span className="text-[12px] text-[var(--text-muted)]">
        {new Date(usage.updatedAt).toLocaleTimeString("zh-CN", {hour:"2-digit",minute:"2-digit"})} 更新
      </span>}
      {provider === "openai-codex" && <button type="button" aria-label="刷新套餐用量" title="刷新套餐用量" disabled={busy || saving}
        className="rounded-md p-1 hover:bg-[var(--bg-hover)] disabled:opacity-50" onClick={() => void refresh(true)}>
        <RefreshCw size={14} />
      </button>}
    </div>
    {!info && busy && <p>正在获取套餐用量…</p>}
    {main.map((item,i) => <Limit key={i} item={item} />)}
    {extra.length > 0 && <details className="my-2">
      <summary className="cursor-pointer text-[var(--text-muted)]">其他额度 · {extra.length}</summary>
      {extra.map((item,i) => <Limit key={i} item={item} />)}
    </details>}
    {usage && !usage.windows.length && <div>当前套餐未提供用量窗口。</div>}
    {usage && (usage.unlimited || usage.creditBalance !== undefined) &&
      <div>额外点数 · {usage.unlimited ? "不限" : usage.creditBalance}</div>}
    {usage?.limited && <p role="status">已达到当前用量限制。</p>}
    {(error || info?.error) && <p className="my-1" role="status">{error || info?.error}{usage && !error && " 当前显示上次结果。"}</p>}
    {info && supported && <>
      <button type="button" role="switch" aria-checked={info.fast} aria-label="Fast 模式"
        className="mt-1 flex w-full items-center justify-between rounded-md py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
        disabled={busy || saving} onClick={() => void toggle()}>
        <span>Fast 模式</span>
        <span className="relative inline-block h-4 w-7 rounded-full" style={{background:info.fast ? "var(--accent)" : "var(--text-muted)"}}>
          <span className="absolute top-0.5 h-3 w-3 rounded-full bg-white" style={{left:info.fast ? 14 : 2}} />
        </span>
      </button>
      <p className="text-[12px] leading-relaxed text-[var(--text-muted)]">加速支持的订阅模型及子代理，可能消耗更多额度。</p>
    </>}
    {info && !supported && <p className="text-[var(--text-muted)]">当前模型暂不支持 Fast。</p>}
  </section>;
}
