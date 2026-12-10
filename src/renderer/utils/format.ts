export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "--";
  if (n >= 1_048_576) {
    const val = n / 1_048_576;
    return `${val >= 10 ? val.toFixed(0) : val.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (n >= 1024) {
    const val = n / 1024;
    if (Math.abs(val - Math.round(val)) < 0.05) return `${Math.round(val)}K`;
    return `${val.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

export function formatExactTokens(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function formatCostUsd(cost: number | null | undefined): string {
  if (!cost || !Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}m ${rem}s`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  if (toolName === "read_skill" && typeof a.name === "string") {
    return typeof a.relativePath === "string" && a.relativePath.trim()
      ? `${a.name} · ${a.relativePath.trim()}`
      : a.name;
  }
  if (toolName === "ask_user_question") {
    const title = typeof a.title === "string" ? a.title.trim() : "";
    const list = Array.isArray(a.questions) ? a.questions : [];
    const firstQ =
      list[0] && typeof list[0] === "object" && typeof (list[0] as { question?: unknown }).question === "string"
        ? String((list[0] as { question: string }).question).trim()
        : "";
    const label = title || firstQ;
    if (label && list.length > 1) return `${label.slice(0, 56)}（共 ${list.length} 题）`;
    return label.slice(0, 72) || (list.length > 0 ? `共 ${list.length} 题` : "");
  }
  if (toolName === "present_plan") {
    const title = typeof a.title === "string" ? a.title.trim() : "";
    const fileName = typeof a.fileName === "string" ? a.fileName.trim() : "";
    return title && fileName ? `${title} · ${fileName}` : title || fileName;
  }
  if (toolName === "web_fetch" && typeof a.url === "string") {
    return a.url.trim().slice(0, 96);
  }
  if (toolName === "memory_search" && typeof a.query === "string") {
    return a.query.trim().slice(0, 72);
  }
  if ((toolName === "memory_read" || toolName === "memory_list") && typeof a.path === "string") {
    return a.path.trim() || "/";
  }
  if (toolName === "memory_note" && typeof a.title === "string") {
    return a.title.trim().slice(0, 64);
  }
  if (typeof a.command === "string") return a.command.replace(/\s+/g, " ").trim().slice(0, 96);
  if (typeof a.path === "string") return a.path;
  if (typeof a.file_path === "string") return a.file_path;
  if (typeof a.pattern === "string") return a.pattern;
  if (typeof a.query === "string") return a.query;
  if (Array.isArray(a.paths) && a.paths.length > 0) return a.paths.slice(0, 3).map(String).join(", ");
  if (toolName === "spawn_agent") {
    if (Array.isArray(a.tasks)) return `${a.tasks.length} parallel tasks`;
    const role = typeof a.role === "string" ? a.role : "agent";
    const task = typeof a.task === "string" ? a.task.replace(/\s+/g, " ").slice(0, 68) : "";
    return `${role}: ${task}`;
  }
  if (typeof a.agent === "string") return a.agent;
  const firstKey = Object.keys(a)[0];
  if (!firstKey) return "";
  const v = a[firstKey];
  if (typeof v === "string") return v.slice(0, 72);
  return "";
}
