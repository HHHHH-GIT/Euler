import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  File,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  ExternalLink,
  Image,
  Copy,
  Check,
  RefreshCw,
  Search,
  X,
  Eye,
  Pencil,
  Trash2,
  Plus,
  Maximize2,
  Minimize2,
} from "lucide-react";
import type { FilePreviewResult, FileTreeNode } from "@shared/ipc";
import { formatFileSize } from "@renderer/utils/format";
import { highlightCodeLine } from "@renderer/utils/markdown";
import { MarkdownView } from "../MessageBlocks";
import { useMediaActions } from "../MediaViewerContext";

export interface ExternalFilePreviewRequest {
  path: string;
  line?: number;
  endLine?: number;
  seq: number;
}

export interface FileExplorerPaneProps {
  activeWorkspace: string;
  refreshTick: number;
  externalPreviewRequest?: ExternalFilePreviewRequest | null;
  onInsertPathReference?: (relativePath: string) => void;
}

type CreateKind = "file" | "folder";

export function FileExplorerPane({
  activeWorkspace,
  refreshTick,
  externalPreviewRequest,
  onInsertPathReference,
}: FileExplorerPaneProps) {
  const { openImageLightbox } = useMediaActions();
  const [children, setChildren] = useState<Record<string, FileTreeNode[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [createKind, setCreateKind] = useState<CreateKind | null>(null);
  const [createName, setCreateName] = useState("");
  const [renaming, setRenaming] = useState<FileTreeNode | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [preview, setPreview] = useState<FilePreviewResult | null>(null);
  const [previewMode, setPreviewMode] = useState<"rendered" | "source">("rendered");
  const [previewMaximized, setPreviewMaximized] = useState(false);
  const [highlightLines, setHighlightLines] = useState<{ start: number; end: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const previewContainerRef = useRef<HTMLDivElement>(null);

  const loadDirectory = async (path: string, force = false) => {
    if (!force && children[path]) return;
    setLoading((current) => new Set(current).add(path));
    try {
      const entries = await window.piDesktop.readDirectory(path);
      setChildren((current) => ({ ...current, [path]: entries }));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
    }
  };

  useEffect(() => {
    setChildren({});
    setExpanded(new Set([activeWorkspace]));
    setPreview(null);
    setPreviewMaximized(false);
    void loadDirectory(activeWorkspace, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspace]);

  useEffect(() => {
    if (!previewMaximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewMaximized(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewMaximized]);

  useEffect(() => {
    if (refreshTick === 0) return;
    void loadDirectory(activeWorkspace, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshTick]);

  // Open file triggered externally (e.g. clicking a Markdown file hyperlink in conversation)
  useEffect(() => {
    if (!externalPreviewRequest?.path) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await window.piDesktop.readFilePreview(externalPreviewRequest.path);
        if (cancelled) return;
        setPreview(result);
        setPreviewMode(externalPreviewRequest.line ? "source" : "rendered");
        setHighlightLines(
          externalPreviewRequest.line
            ? {
                start: externalPreviewRequest.line,
                end: externalPreviewRequest.endLine ?? externalPreviewRequest.line,
              }
            : null,
        );
        setError("");
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [externalPreviewRequest?.seq]);

  // Smoothly scroll to requested target line once highlighted code renders
  useEffect(() => {
    if (!highlightLines || !previewContainerRef.current) return;
    const raf = requestAnimationFrame(() => {
      const target = previewContainerRef.current?.querySelector<HTMLElement>(
        `[data-line="${highlightLines.start}"]`,
      );
      target?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(raf);
  }, [preview?.path, previewMode, highlightLines]);

  const refresh = () => {
    setChildren({});
    void loadDirectory(activeWorkspace, true);
  };

  const createPath = async () => {
    const name = createName.trim();
    if (!name || !createKind) return;
    const result = await window.piDesktop.createPath(activeWorkspace, name, createKind === "folder");
    if (!result.ok) {
      setError(result.error || "创建失败");
      return;
    }
    setCreateKind(null);
    setCreateName("");
    setError("");
    await loadDirectory(activeWorkspace, true);
  };

  const renamePath = async () => {
    if (!renaming || !renameValue.trim()) return;
    const result = await window.piDesktop.renamePath(renaming.path, renameValue.trim());
    if (!result.ok) {
      setError(result.error || "重命名失败");
      return;
    }
    setRenaming(null);
    setRenameValue("");
    setChildren({});
    await loadDirectory(activeWorkspace, true);
  };

  const openPreview = async (node: FileTreeNode) => {
    if (node.isDirectory) return;
    try {
      setPreview(await window.piDesktop.readFilePreview(node.path));
      setPreviewMode("rendered");
      setHighlightLines(null);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const filterText = filter.trim().toLowerCase();
  const renderNodes = (path: string, depth: number): React.ReactNode => {
    const entries = children[path] || [];
    const filtered = filterText
      ? entries.filter(
          (item) =>
            item.name.toLowerCase().includes(filterText) ||
            item.relativePath.toLowerCase().includes(filterText),
        )
      : entries;
    return filtered.map((node) => {
      const isOpen = expanded.has(node.path);
      const statusColor =
        node.gitStatus === "M"
          ? "var(--status-warn)"
          : node.gitStatus === "A" || node.gitStatus === "?" || node.gitStatus === "??"
            ? "var(--status-ok)"
            : node.gitStatus === "D"
              ? "var(--status-err)"
              : "var(--text-faint)";
      return (
        <div key={node.path}>
          <div
            className="group flex h-8 items-center gap-1 px-2 hover:bg-[var(--bg-hover)]"
            style={{
              paddingLeft: 8 + depth * 14,
              transition: "background-color 150ms var(--ease-out)",
            }}
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px]"
              onClick={() => {
                if (node.isDirectory) {
                  const next = new Set(expanded);
                  if (next.has(node.path)) next.delete(node.path);
                  else {
                    next.add(node.path);
                    void loadDirectory(node.path);
                  }
                  setExpanded(next);
                } else {
                  void openPreview(node);
                }
              }}
            >
              {node.isDirectory ? (
                isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              {node.isDirectory ? (
                <Folder className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
              ) : (
                <File className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
              )}
              {renaming?.path === node.path ? (
                <input
                  autoFocus
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void renamePath();
                    if (event.key === "Escape") setRenaming(null);
                  }}
                  onBlur={() => void renamePath()}
                  className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1 text-[13px] text-[var(--text-primary)] outline-none"
                />
              ) : (
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{node.name}</span>
              )}
              {node.gitStatus && (
                <span className="font-mono-code text-[12.5px] font-semibold" style={{ color: statusColor }}>
                  {node.gitStatus}
                </span>
              )}
            </button>
            <div className="hidden shrink-0 items-center group-hover:flex">
              <button
                type="button"
                title="引用路径到输入框"
                onClick={() => onInsertPathReference?.(node.relativePath)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="在资源管理器中显示"
                onClick={() => void window.piDesktop.revealInExplorer(node.path)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <Eye className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="重命名"
                onClick={() => {
                  setRenaming(node);
                  setRenameValue(node.name);
                }}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="删除"
                onClick={async () => {
                  if (window.confirm(`确定要删除「${node.name}」吗？`)) {
                    const result = await window.piDesktop.deletePath(node.path);
                    if (!result.ok) setError(result.error || "删除失败");
                    else {
                      setChildren({});
                      await loadDirectory(activeWorkspace, true);
                    }
                  }
                }}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--status-err)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          {node.isDirectory &&
            isOpen &&
            (loading.has(node.path) ? (
              <div className="py-1 pl-12 text-[13px] text-[var(--text-muted)]">加载中…</div>
            ) : (
              renderNodes(node.path, depth + 1)
            ))}
        </div>
      );
    });
  };

  const highlightedLines = useMemo(() => {
    if (!preview || preview.isBinary || preview.isImage) return [];
    return preview.content.split("\n").map((line) => highlightCodeLine(line, preview.language));
  }, [preview]);

  const showExplorerChrome = !(preview && previewMaximized);

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
      {showExplorerChrome && (
        <>
          <div className="flex min-h-11 w-full shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-2">
        <div className="relative min-w-0 flex-1">
          <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="筛选文件…"
            className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pl-7 pr-2 text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            setCreateKind("file");
            setCreateName("");
          }}
          title="新建文件"
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded px-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <FilePlus2 className="h-3.5 w-3.5" />
          <span>文件</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setCreateKind("folder");
            setCreateName("");
          }}
          title="新建文件夹"
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded px-2 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          <span>目录</span>
        </button>
        <button
          type="button"
          onClick={refresh}
          title="刷新文件列表"
          className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>

      {createKind && (
        <form
          className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            void createPath();
          }}
        >
          <span className="shrink-0 text-[13px] text-[var(--text-secondary)]">
            {createKind === "file" ? "新建文件" : "新建目录"}
          </span>
          <input
            autoFocus
            value={createName}
            onChange={(event) => setCreateName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setCreateKind(null);
            }}
            placeholder="输入名称"
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 text-[13px] outline-none"
          />
          <button className="shrink-0 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[13px] text-white">
            创建
          </button>
          <button
            type="button"
            onClick={() => setCreateKind(null)}
            className="shrink-0 rounded p-1 text-[var(--text-muted)]"
          >
            <X className="h-4 w-4" />
          </button>
        </form>
      )}

      {error && (
        <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--status-err)]">
          {error}
        </div>
      )}

      <div className={`min-h-0 w-full ${preview ? "h-1/2" : "flex-1"} overflow-auto py-1`}>
        {loading.has(activeWorkspace) && !children[activeWorkspace] ? (
          <div className="px-3 py-3 text-[13px] text-[var(--text-muted)]">正在加载文件列表…</div>
        ) : (
          renderNodes(activeWorkspace, 0)
        )}
            {!loading.has(activeWorkspace) && !children[activeWorkspace]?.length && (
              <div className="px-3 py-4 text-[13px] text-[var(--text-muted)]">当前工作区暂无文件。</div>
            )}
          </div>
        </>
      )}

      {preview && (
        <section
          className={`flex min-h-0 w-full flex-1 flex-col ${
            previewMaximized ? "" : "border-t border-[var(--border-default)]"
          }`}
        >
          <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3">
            {preview.isImage ? (
              <Image className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
            ) : (
              <File className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
            )}
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={preview.path}>
              {preview.name}
            </span>
            <span className="shrink-0 tabular-nums text-[12.5px] text-[var(--text-muted)]">
              {formatFileSize(preview.size)}
            </span>
            <span className="shrink-0 font-mono-code text-[12.5px] text-[var(--text-muted)]">
              {preview.language || "text"}
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(preview.path);
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }}
              title="复制路径"
              className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              {copied ? <Check className="h-4 w-4 text-[var(--status-ok)]" /> : <Copy className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => void window.piDesktop.revealInExplorer(preview.path)}
              title="在资源管理器中打开"
              aria-label="在资源管理器中打开"
              className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={async () => {
                const res = await window.piDesktop.openPathWithDefaultApp(preview.path);
                if (!res.ok && res.error) setError(`无法使用默认应用打开：${res.error}`);
              }}
              title="使用默认应用打开"
              aria-label="使用默认应用打开"
              className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setPreviewMaximized((v) => !v)}
              title={previewMaximized ? "退出全屏预览" : "展开覆盖右侧面板"}
              aria-label={previewMaximized ? "退出全屏预览" : "展开覆盖右侧面板"}
              className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {previewMaximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setPreview(null);
                setPreviewMaximized(false);
                setHighlightLines(null);
              }}
              title="关闭预览"
              className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </header>

          {preview.language.toLowerCase() === "markdown" && !preview.isBinary && (
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] px-3">
              <button
                type="button"
                onClick={() => setPreviewMode("rendered")}
                className={`rounded px-2 py-1 text-[13px] ${
                  previewMode === "rendered"
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                预览
              </button>
              <button
                type="button"
                onClick={() => setPreviewMode("source")}
                className={`rounded px-2 py-1 text-[13px] ${
                  previewMode === "source"
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                源码
              </button>
            </div>
          )}

          <div ref={previewContainerRef} className="min-h-0 flex-1 overflow-auto bg-[var(--bg-surface)]">
            {preview.isImage && preview.dataUrl ? (
              <div className="flex h-full items-center justify-center bg-[var(--bg-subtle)] p-4">
                <img
                  src={preview.dataUrl}
                  alt={preview.name}
                  onClick={() =>
                    openImageLightbox({
                      dataUrl: preview.dataUrl!,
                      label: preview.name,
                      path: preview.path,
                    })
                  }
                  title="点击放大预览"
                  className="max-h-full max-w-full cursor-zoom-in rounded object-contain"
                />
              </div>
            ) : preview.isBinary || (preview.truncated && !preview.content) ? (
              <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                  <File className="h-5 w-5" />
                </div>
                <div className="text-[14px] font-medium text-[var(--text-primary)]">
                  暂不支持预览该文件
                </div>
                <div className="max-w-[320px] break-all rounded-md bg-[var(--bg-subtle)] px-2.5 py-1 font-mono-code text-[11.5px] text-[var(--text-faint)]">
                  {preview.path}
                </div>
              </div>
            ) : preview.language.toLowerCase() === "markdown" && previewMode === "rendered" ? (
              <div className="p-4">
                <MarkdownView content={preview.content} />
              </div>
            ) : (
              <pre className="m-0 min-w-full w-max py-3 pr-4 pl-0 font-mono-code text-[12.5px] leading-relaxed text-[var(--text-primary)]">
                {highlightedLines.map((htmlLine, index) => {
                  const lineNum = index + 1;
                  const isTargeted =
                    highlightLines !== null &&
                    lineNum >= highlightLines.start &&
                    lineNum <= highlightLines.end;
                  return (
                    <div
                      key={index}
                      data-line={lineNum}
                      className={`flex min-w-full ${isTargeted ? "bg-[var(--accent-soft)]" : ""}`}
                    >
                      <span
                        className={`sticky left-0 z-10 w-12 shrink-0 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-2 pr-3 text-right tabular-nums ${
                          isTargeted
                            ? "font-medium text-[var(--accent)]"
                            : "text-[var(--text-faint)]"
                        }`}
                        style={
                          isTargeted
                            ? { boxShadow: "inset 0 0 0 9999px var(--accent-soft)" }
                            : undefined
                        }
                      >
                        {lineNum}
                      </span>
                      <code
                        className="pl-3 pr-2"
                        dangerouslySetInnerHTML={{ __html: htmlLine || "&nbsp;" }}
                      />
                    </div>
                  );
                })}
              </pre>
            )}
            {preview.truncated && !preview.isBinary && preview.content && (
              <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-[13px] text-[var(--text-muted)]">
                文件内容超过 512 KB，仅展示前段预览。
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
