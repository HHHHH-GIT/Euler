import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react";
import type { FilePreviewResult, GitStatusSummary, SubagentFileArtifact } from "@shared/ipc";
import { highlightCodeLine } from "@renderer/utils/markdown";
import { MarkdownView } from "../MessageBlocks";
import { useMediaActions } from "../MediaViewerContext";
import { SelectDropdown } from "../ui/Controls";

export interface DiffWorktreesPaneProps {
  activeWorkspace: string;
  activeSessionId?: string;
  refreshTick: number;
  focusedWorktreePath?: string | null;
  onClearFocusedWorktree?: () => void;
}

type ChangesViewMode = "artifacts" | "git";

function statusColor(status: string): string {
  if (status === "M" || status === "R" || status === "C") return "var(--status-warn)";
  if (status === "A" || status === "?" || status === "??") return "var(--status-ok)";
  if (status === "D") return "var(--status-err)";
  return "var(--text-muted)";
}

function fileTypeBadge(ext: string): { label: string; color: string } {
  const e = ext.toLowerCase();
  if (e === "ts") return { label: "TS", color: "#3178c6" };
  if (e === "tsx") return { label: "TSX", color: "#0ea5e9" };
  if (e === "js" || e === "mjs" || e === "cjs") return { label: "JS", color: "#ca8a04" };
  if (e === "jsx") return { label: "JSX", color: "#06b6d4" };
  if (e === "py") return { label: "PY", color: "#d97706" };
  if (e === "json") return { label: "JSON", color: "#16a34a" };
  if (e === "md" || e === "mdx") return { label: "MD", color: "#7c3aed" };
  if (e === "css" || e === "scss") return { label: "CSS", color: "#2563eb" };
  if (e === "html") return { label: "HTML", color: "#ea580c" };
  if (e === "rs") return { label: "RS", color: "#c2410c" };
  if (e === "go") return { label: "GO", color: "#0891b2" };
  if (e === "sh" || e === "ps1" || e === "bat" || e === "cmd") return { label: "SH", color: "#4b5563" };
  return { label: (e || "FILE").slice(0, 4).toUpperCase(), color: "var(--text-muted)" };
}

function ColoredDiffPre({ diffText }: { diffText: string }) {
  const lines = useMemo(() => diffText.replace(/\n$/, "").split("\n"), [diffText]);
  return (
    <pre className="m-0 min-w-max py-2 font-mono-code text-[12px] leading-[1.65] text-[var(--text-secondary)]">
      {lines.map((line, index) => {
        const added = line.startsWith("+") && !line.startsWith("+++");
        const removed = line.startsWith("-") && !line.startsWith("---");
        const hunk = line.startsWith("@@");
        return (
          <div
            key={index}
            className="whitespace-pre px-3"
            style={{
              backgroundColor: added
                ? "color-mix(in srgb, var(--status-ok) 11%, transparent)"
                : removed
                  ? "color-mix(in srgb, var(--status-err) 11%, transparent)"
                  : hunk
                    ? "var(--bg-subtle)"
                    : undefined,
              color: added
                ? "var(--status-ok)"
                : removed
                  ? "var(--status-err)"
                  : hunk
                    ? "var(--text-muted)"
                    : undefined,
            }}
          >
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function DiffWorktreesPane({
  activeWorkspace,
  activeSessionId,
  refreshTick,
  focusedWorktreePath,
  onClearFocusedWorktree,
}: DiffWorktreesPaneProps) {
  const { openImageLightbox } = useMediaActions();
  const [viewMode, setViewMode] = useState<ChangesViewMode>("artifacts");
  const userPickedModeRef = useRef(false);

  // Main-agent session artifacts (works in both Git and non-Git workspaces)
  const [artifacts, setArtifacts] = useState<SubagentFileArtifact[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [selectedArtifact, setSelectedArtifact] = useState<SubagentFileArtifact | null>(null);
  const [artifactViewTab, setArtifactViewTab] = useState<"diff" | "source">("diff");
  const [artifactDiff, setArtifactDiff] = useState("");
  const [artifactPreview, setArtifactPreview] = useState<FilePreviewResult | null>(null);
  const [artifactPreviewLoading, setArtifactPreviewLoading] = useState(false);
  const [artifactMaximized, setArtifactMaximized] = useState(false);

  // Git repository changes & worktrees
  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [targetCwd, setTargetCwd] = useState(activeWorkspace);
  const [diff, setDiff] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setTargetCwd(focusedWorktreePath || activeWorkspace);
    if (focusedWorktreePath) {
      userPickedModeRef.current = true;
      setViewMode("git");
      onClearFocusedWorktree?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspace, focusedWorktreePath]);

  // Reset per-session preview selection when switching workspace or session
  useEffect(() => {
    userPickedModeRef.current = false;
    setSelectedArtifact(null);
    setArtifactMaximized(false);
  }, [activeWorkspace, activeSessionId]);

  const loadAll = async () => {
    setLoading(true);
    setArtifactsLoading(true);
    setError("");
    const gitTask = window.piDesktop
      .getGitStatus(targetCwd)
      .then(async (gitResult) => {
        setStatus(gitResult);
        if (gitResult.isRepo && gitResult.changes.length > 0) {
          const nextPath =
            selectedPath && gitResult.changes.some((c) => c.relativePath === selectedPath)
              ? selectedPath
              : undefined;
          setDiff(await window.piDesktop.getGitDiff(targetCwd, nextPath));
        } else {
          setSelectedPath(null);
          setDiff("");
        }
        return gitResult;
      })
      .catch((reason) => {
        setError(reason instanceof Error ? reason.message : String(reason));
        return null;
      })
      .finally(() => setLoading(false));

    const artTask = window.piDesktop
      .listMainArtifacts()
      .then((mainArts) => {
        setArtifacts(mainArts);
        return mainArts;
      })
      .catch(() => [] as SubagentFileArtifact[])
      .finally(() => setArtifactsLoading(false));

    const [gitResult, mainArts] = await Promise.all([gitTask, artTask]);
    if (!userPickedModeRef.current && gitResult) {
      if (!gitResult.isRepo || mainArts.length > 0) {
        setViewMode("artifacts");
      } else if (gitResult.changes.length > 0) {
        setViewMode("git");
      } else {
        setViewMode("artifacts");
      }
    }
  };

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetCwd, activeSessionId, refreshTick]);

  const showGitDiff = async (path?: string) => {
    setLoading(true);
    setError("");
    setSelectedPath(path || null);
    try {
      setDiff(await window.piDesktop.getGitDiff(targetCwd, path));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  };

  const openArtifactFile = async (item: SubagentFileArtifact) => {
    if (selectedArtifact?.path === item.path) {
      setSelectedArtifact(null);
      setArtifactMaximized(false);
      return;
    }
    setSelectedArtifact(item);
    setArtifactViewTab("diff");
    setArtifactPreviewLoading(true);
    setArtifactDiff("");
    setArtifactPreview(null);
    try {
      const [diffRes, previewRes] = await Promise.all([
        window.piDesktop.getMainArtifactDiff(item.path).catch(() => ""),
        item.status !== "deleted"
          ? window.piDesktop.readFilePreview(item.path).catch(() => null)
          : Promise.resolve(null),
      ]);
      setArtifactDiff(diffRes);
      setArtifactPreview(previewRes);
      if (!diffRes.trim() && previewRes) {
        setArtifactViewTab("source");
      }
    } finally {
      setArtifactPreviewLoading(false);
    }
  };

  const artifactTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of artifacts) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { count: artifacts.length, additions, deletions };
  }, [artifacts]);

  const highlightedSourceLines = useMemo(() => {
    if (!artifactPreview || artifactPreview.isBinary || artifactPreview.isImage) return [];
    return artifactPreview.content
      .split("\n")
      .map((line) => highlightCodeLine(line, artifactPreview.language));
  }, [artifactPreview]);

  const worktrees = status?.worktrees || [];
  const branchText = !status
    ? "检测中…"
    : status.isRepo
      ? status.branch || "HEAD"
      : "普通文件夹";

  const hideTopChrome = viewMode === "artifacts" && selectedArtifact && artifactMaximized;

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Shared Header: Artifacts / Git Changes Switcher + Branch/Worktree + Actions */}
      {!hideTopChrome && (
        <div className="flex min-h-11 w-full shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
          <div className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[12.5px]">
            <button
              type="button"
              onClick={() => {
                userPickedModeRef.current = true;
                setViewMode("artifacts");
              }}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
                viewMode === "artifacts"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>产物</span>
              {artifactTotals.count > 0 && (
                <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 text-[11px] tabular-nums text-[var(--text-secondary)]">
                  {artifactTotals.count}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                userPickedModeRef.current = true;
                setViewMode("git");
              }}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
                viewMode === "git"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>Git 变更</span>
              {status?.isRepo && status.changes.length > 0 && (
                <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 text-[11px] tabular-nums text-[var(--text-secondary)]">
                  {status.changes.length}
                </span>
              )}
            </button>
          </div>

          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate font-mono-code" title={status?.branch || branchText}>
              {branchText}
            </span>
          </div>

          {viewMode === "git" && worktrees.length > 1 && (
            <div className="w-[148px] shrink-0">
              <SelectDropdown
                size="sm"
                align="right"
                value={targetCwd}
                options={worktrees.map((worktree) => ({
                  value: worktree.path,
                  label: worktree.isMain ? "主工作区" : worktree.branch,
                  badge: worktree.isManagedSubagent ? "子代理" : undefined,
                  badgeTone: "neutral",
                }))}
                onChange={setTargetCwd}
                triggerClassName="h-7 bg-[var(--bg-canvas)] text-[12px]"
                menuClassName="w-[210px]"
              />
            </div>
          )}

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => void loadAll()}
              title="刷新产物与变更"
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void window.piDesktop.revealInExplorer(targetCwd)}
              title="在资源管理器中打开"
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Eye className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {error && <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--status-err)]">{error}</div>}

      {/* MODE 1: Main-Agent File Artifacts List (Git & non-Git unified!) */}
      {viewMode === "artifacts" ? (
        <div className="flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-hidden">
          {!(selectedArtifact && artifactMaximized) && (
            <div
              className={`min-h-0 w-full overflow-y-auto px-3 py-3 ${
                selectedArtifact ? "max-h-[46%] border-b border-[var(--border-default)]" : "flex-1"
              }`}
            >
              {artifactsLoading && artifacts.length === 0 ? (
                <div className="px-2 py-4 text-[13px] text-[var(--text-muted)]">正在扫描本会话文件产出…</div>
              ) : artifacts.length === 0 ? (
                <div className="flex h-full min-h-[220px] flex-col items-center justify-center gap-2 px-6 text-center">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    <FileCode2 className="h-5 w-5" />
                  </div>
                  <div className="text-[13.5px] font-medium text-[var(--text-secondary)]">暂无文件变更</div>
                </div>
              ) : (
                <div className="overflow-hidden rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2 text-[13px]">
                      <span className="font-semibold tabular-nums text-[var(--text-primary)]">
                        {artifactTotals.count} 个文件变更
                      </span>
                      <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-ok)]">
                        +{artifactTotals.additions}
                      </span>
                      <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-err)]">
                        -{artifactTotals.deletions}
                      </span>
                    </div>
                    {status?.isRepo && (
                      <button
                        type="button"
                        onClick={() => {
                          userPickedModeRef.current = true;
                          setViewMode("git");
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <GitCompareArrows className="h-3.5 w-3.5" />
                        全部差异
                      </button>
                    )}
                  </div>

                  <div className="divide-y divide-[var(--border-subtle)]">
                    {artifacts.map((item) => {
                      const badge = fileTypeBadge(item.extension);
                      const isSelected = selectedArtifact?.path === item.path;
                      const relDir = item.relativePath.includes("/")
                        ? item.relativePath.slice(0, item.relativePath.lastIndexOf("/"))
                        : ".";
                      return (
                        <div
                          key={item.path}
                          role="button"
                          tabIndex={0}
                          onClick={() => void openArtifactFile(item)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void openArtifactFile(item);
                            }
                          }}
                          className={`group flex cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-left ${
                            isSelected ? "bg-[var(--bg-active)]/70" : "hover:bg-[var(--bg-subtle)]"
                          }`}
                          style={{ transition: "background-color 140ms var(--ease-out)" }}
                        >
                          <span
                            className="inline-flex w-8 shrink-0 items-center justify-center rounded px-1 py-0.5 font-mono-code text-[10.5px] font-bold tracking-tight"
                            style={{
                              color: badge.color,
                              backgroundColor: `color-mix(in srgb, ${badge.color} 12%, transparent)`,
                            }}
                          >
                            {badge.label}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                                {item.fileName}
                              </span>
                              {item.status === "added" && (
                                <span className="shrink-0 rounded bg-[var(--status-ok-soft)] px-1.5 py-0 text-[10.5px] font-medium text-[var(--status-ok)]">
                                  新增
                                </span>
                              )}
                              {item.status === "deleted" && (
                                <span className="shrink-0 rounded bg-[var(--status-err-soft)] px-1.5 py-0 text-[10.5px] font-medium text-[var(--status-err)]">
                                  删除
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono-code text-[11.5px] text-[var(--text-faint)]" title={item.path}>
                              {relDir}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-ok)]">
                              +{item.additions}
                            </span>
                            <span className="font-mono-code text-[12.5px] font-medium tabular-nums text-[var(--status-err)]">
                              -{item.deletions}
                            </span>
                            <button
                              type="button"
                              title="在资源管理器中显示"
                              onClick={(e) => {
                                e.stopPropagation();
                                void window.piDesktop.revealInExplorer(item.path);
                              }}
                              className="hidden rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:inline-flex"
                            >
                              <FolderOpen className="h-3.5 w-3.5" />
                            </button>
                            <ChevronRight
                              className={`h-3.5 w-3.5 text-[var(--text-faint)] transition-transform ${
                                isSelected ? "rotate-90 text-[var(--text-primary)]" : ""
                              }`}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Selected Main-Agent Artifact Inline / Right-Pane-Fullscreen Preview */}
          {selectedArtifact && (
            <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
              <header className="flex min-h-10 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3">
                <span
                  className="min-w-0 flex-1 truncate font-mono-code text-[12.5px] font-medium text-[var(--text-primary)]"
                  title={selectedArtifact.path}
                >
                  {selectedArtifact.relativePath}
                </span>
                <div className="flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
                  <button
                    type="button"
                    onClick={() => setArtifactViewTab("diff")}
                    className={`rounded px-2 py-0.5 ${
                      artifactViewTab === "diff"
                        ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    变更
                  </button>
                  {selectedArtifact.status !== "deleted" && (
                    <button
                      type="button"
                      onClick={() => setArtifactViewTab("source")}
                      className={`rounded px-2 py-0.5 ${
                        artifactViewTab === "source"
                          ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      全文
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void window.piDesktop.revealInExplorer(selectedArtifact.path)}
                  title="在资源管理器中打开"
                  aria-label="在资源管理器中打开"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void window.piDesktop.openPathWithDefaultApp(selectedArtifact.path)}
                  title="使用默认应用打开"
                  aria-label="使用默认应用打开"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setArtifactMaximized((v) => !v)}
                  title={artifactMaximized ? "退出全屏预览" : "展开覆盖右侧面板"}
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {artifactMaximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedArtifact(null);
                    setArtifactMaximized(false);
                  }}
                  title="关闭预览"
                  className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </header>

              <div className="min-h-0 flex-1 overflow-auto">
                {artifactPreviewLoading ? (
                  <div className="p-4 text-[13px] text-[var(--text-muted)]">正在加载文件变更…</div>
                ) : artifactViewTab === "diff" ? (
                  artifactDiff.trim() ? (
                    <ColoredDiffPre diffText={artifactDiff} />
                  ) : (
                    <div className="p-4 text-[13px] text-[var(--text-muted)]">
                      暂无改动对比，可切换至「全文」查看。
                    </div>
                  )
                ) : artifactPreview ? (
                  artifactPreview.isImage && artifactPreview.dataUrl ? (
                    <div className="flex h-full items-center justify-center bg-[var(--bg-subtle)] p-4">
                      <img
                        src={artifactPreview.dataUrl}
                        alt={artifactPreview.name}
                        onClick={() =>
                          openImageLightbox({
                            dataUrl: artifactPreview.dataUrl!,
                            label: artifactPreview.name,
                            path: artifactPreview.path,
                          })
                        }
                        title="点击放大预览"
                        className="max-h-full max-w-full cursor-zoom-in rounded object-contain"
                      />
                    </div>
                  ) : artifactPreview.language.toLowerCase() === "markdown" ? (
                    <div className="p-4">
                      <MarkdownView content={artifactPreview.content} />
                    </div>
                  ) : artifactPreview.isBinary ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
                      <div className="text-[13.5px] font-medium text-[var(--text-secondary)]">暂不支持预览</div>
                    </div>
                  ) : (
                    <pre className="m-0 min-w-full w-max py-3 pr-4 pl-0 font-mono-code text-[12px] leading-relaxed text-[var(--text-primary)]">
                      {highlightedSourceLines.map((htmlLine, index) => (
                        <div key={index} className="flex min-w-full">
                          <span className="sticky left-0 z-10 w-10 shrink-0 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-1.5 pr-2.5 text-right tabular-nums text-[var(--text-faint)]">
                            {index + 1}
                          </span>
                          <code className="pl-2.5 pr-2" dangerouslySetInnerHTML={{ __html: htmlLine || "&nbsp;" }} />
                        </div>
                      ))}
                    </pre>
                  )
                ) : (
                  <div className="p-4 text-[13px] text-[var(--text-muted)]">无法读取该文件内容。</div>
                )}
              </div>
            </section>
          )}
        </div>
      ) : status && !status.isRepo ? (
        /* MODE 2 (non-Git fallback) */
        <div className="flex w-full flex-1 flex-col items-center justify-center gap-2.5 bg-[var(--bg-surface)] p-6 text-center">
          <GitBranch className="h-5 w-5 text-[var(--text-faint)]" />
          <div className="text-[14px] font-medium text-[var(--text-secondary)]">当前目录不是 Git 仓库</div>
          <button
            type="button"
            onClick={() => {
              userPickedModeRef.current = true;
              setViewMode("artifacts");
            }}
            className="mt-1 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            查看产物
          </button>
        </div>
      ) : (
        /* MODE 2: Git Repository Changes & Worktrees */
        <div className="flex min-h-0 min-w-0 w-full flex-1 bg-[var(--bg-surface)]">
          <aside className="flex w-[40%] min-w-[140px] max-w-[260px] flex-col border-r border-[var(--border-subtle)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <span className="text-[13px] font-medium text-[var(--text-secondary)]">变更文件</span>
              <span className="tabular-nums text-[12.5px] text-[var(--text-muted)]">
                {status?.changes.length ?? 0}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void showGitDiff()}
              className={`flex h-9 shrink-0 items-center px-3 text-left text-[13px] ${
                selectedPath === null
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              全部变更
            </button>
            <div className="min-h-0 flex-1 overflow-auto">
              {status?.changes.map((file) => (
                <button
                  type="button"
                  key={`${file.staged}:${file.relativePath}`}
                  onClick={() => void showGitDiff(file.relativePath)}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] ${
                    selectedPath === file.relativePath ? "bg-[var(--bg-active)]" : ""
                  }`}
                >
                  <span
                    className="w-5 shrink-0 text-center font-mono-code text-[12.5px] font-semibold"
                    style={{ color: statusColor(file.status) }}
                  >
                    {file.status}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate font-mono-code text-[12.5px] text-[var(--text-primary)]"
                    title={file.relativePath}
                  >
                    {file.relativePath}
                  </span>
                  {file.staged && (
                    <span className="shrink-0 text-[12px] text-[var(--text-muted)]">已暂存</span>
                  )}
                </button>
              ))}
              {status && status.changes.length === 0 && (
                <div className="px-3 py-4 text-[13px] text-[var(--text-muted)]">工作区干净，暂无变更。</div>
              )}
            </div>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            <header className="flex min-h-10 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3">
              <span className="min-w-0 flex-1 truncate font-mono-code text-[12.5px] text-[var(--text-secondary)]">
                {selectedPath || "全部变更"}
              </span>
              <button
                type="button"
                title="复制差异"
                onClick={() => {
                  void navigator.clipboard.writeText(diff);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
                disabled={!diff}
                className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                {copied ? <Check className="h-4 w-4 text-[var(--status-ok)]" /> : <Copy className="h-4 w-4" />}
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-code)]">
              {loading ? (
                <div className="p-3 text-[13px] text-[var(--text-muted)]">正在加载差异…</div>
              ) : diff ? (
                <ColoredDiffPre diffText={diff} />
              ) : (
                <div className="p-4 text-[13px] text-[var(--text-muted)]">点击左侧文件即可查看代码差异。</div>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
