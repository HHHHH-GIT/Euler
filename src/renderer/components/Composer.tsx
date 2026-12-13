import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  Terminal,
  ChevronDown,
  ArrowUp,
  Square,
  X,
  Paperclip,
  Image as ImageIcon,
  Shield,
  ShieldCheck,
  ShieldOff,
  Check,
  Search,
  SquareCode,
  ClipboardList,
} from "lucide-react";
import type {
  AttachmentItem,
  ContextWindowSnapshot,
  ExecutionPermissionMode,
  ModelItem,
  PermissionMode,
  QueuedMessagesSnapshot,
  SkillItem,
  SlashCommandItem,
  StreamingBehavior,
  ThinkingLevel,
} from "@shared/ipc";
import { formatFileSize, formatTokens } from "@renderer/utils/format";
import { ContextPopover } from "./ContextPopover";

export interface ComposerProps {
  value: string;
  onChange: (next: string) => void;
  attachments: AttachmentItem[];
  onPickAttachments: () => Promise<void>;
  onAttachPaths: (paths: string[]) => Promise<void>;
  onAddAttachments: (items: AttachmentItem[]) => void;
  onRemoveAttachment: (id: string) => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSend: (streamingBehavior?: StreamingBehavior) => Promise<void>;
  onAbort: () => Promise<void>;
  onTriggerQuickCommand: (commandText: string) => Promise<void>;
  isStreaming: boolean;
  defaultStreamingBehavior: StreamingBehavior;
  queuedMessages?: QueuedMessagesSnapshot;
  onClearQueue?: () => Promise<void>;
  models: ModelItem[];
  activeModel: { provider: string; id: string } | null;
  thinkingLevel: ThinkingLevel;
  onSelectModel: (provider: string, id: string) => Promise<void>;
  onSelectThinkingLevel: (level: ThinkingLevel) => Promise<void>;
  contextWindow: ContextWindowSnapshot;
  onRefreshContext: () => Promise<void>;
  onCompactNow: () => Promise<void>;
  permissionMode: PermissionMode;
  planReturnMode?: ExecutionPermissionMode;
  expertModeEnabled?: boolean;
  onSelectPermissionMode: (mode: PermissionMode) => Promise<void>;
  skills: SkillItem[];
  commands: SlashCommandItem[];
}

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

const PERMISSION_OPTIONS: Array<{
  id: PermissionMode;
  label: string;
  shortLabel: string;
  desc: string;
}> = [
  {
    id: "plan",
    label: "规划模式",
    shortLabel: "规划",
    desc: "仅查看和调研，先出方案再执行",
  },
  {
    id: "regular",
    label: "常规",
    shortLabel: "常规",
    desc: "常规修改自动通过，高风险命令需确认",
  },
  {
    id: "full",
    label: "完全权限",
    shortLabel: "完全权限",
    desc: "全部操作自动执行，无需逐条确认",
  },
];

const QUICK_COMMANDS: Array<{ label: string; command: string; hint: string }> = [
  { label: "进入规划模式", command: "/plan", hint: "/plan" },
  { label: "整理记忆", command: "/memory sync", hint: "/memory sync" },
  { label: "压缩上下文", command: "/compact", hint: "/compact" },
  { label: "刷新扩展与技能", command: "/reload", hint: "/reload" },
  { label: "环境自检", command: "/agent-doctor", hint: "/agent-doctor" },
  { label: "查看子代理", command: "/agents", hint: "/agents" },
  { label: "新建对话", command: "/new", hint: "/new" },
];

type AutocompleteState =
  | { kind: "skill"; query: string; startIdx: number }
  | { kind: "command"; query: string; startIdx: number }
  | null;

export function Composer(props: ComposerProps) {
  const {
    value,
    onChange,
    attachments,
    onPickAttachments,
    onAttachPaths,
    onAddAttachments,
    onRemoveAttachment,
    inputRef,
    onSend,
    onAbort,
    onTriggerQuickCommand,
    isStreaming,
    defaultStreamingBehavior,
    queuedMessages,
    onClearQueue,
    models,
    activeModel,
    thinkingLevel,
    onSelectModel,
    onSelectThinkingLevel,
    contextWindow,
    onRefreshContext,
    onCompactNow,
    permissionMode,
    planReturnMode = "regular",
    expertModeEnabled = false,
    onSelectPermissionMode,
    skills,
    commands,
  } = props;

  const localRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localRef;
  const [openMenu, setOpenMenu] = useState<"quick" | "model" | "permission" | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [showAllModels, setShowAllModels] = useState(false);
  const [selectedAcIdx, setSelectedAcIdx] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const [streamingBehavior, setStreamingBehavior] = useState<StreamingBehavior>(defaultStreamingBehavior);
  const toolbarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setStreamingBehavior(defaultStreamingBehavior);
  }, [defaultStreamingBehavior]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [value]);

  // Close menus on outside click
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [openMenu]);

  // Detect `$xxx` skill/plugin trigger or `/xxx` command trigger at caret
  const autocomplete = useMemo<AutocompleteState>(() => {
    const before = value.slice(0, cursorPos);
    const skillMatch = before.match(/(?:^|\s)\$([a-zA-Z0-9_-]*)$/);
    if (skillMatch) {
      const startIdx = before.length - skillMatch[1].length - 1;
      return { kind: "skill", query: skillMatch[1].toLowerCase(), startIdx };
    }
    const cmdMatch = before.match(/^\/([a-zA-Z0-9_:-]*)$/);
    if (cmdMatch) {
      return { kind: "command", query: cmdMatch[1].toLowerCase(), startIdx: 0 };
    }
    return null;
  }, [value, cursorPos]);

  const acItems = useMemo(() => {
    if (!autocomplete) return [];
    if (autocomplete.kind === "skill") {
      return skills
        .filter(
          (s) =>
            !autocomplete.query ||
            s.name.toLowerCase().includes(autocomplete.query) ||
            s.description.toLowerCase().includes(autocomplete.query),
        )
        .slice(0, 10)
        .map((s) => ({
          id: `skill:${s.name}`,
          insertText: `$${s.name} `,
          primary: `$${s.name}`,
          secondary: s.description || s.source,
          tag: s.source,
        }));
    }
    return commands
      .filter(
        (c) =>
          !autocomplete.query ||
          c.name.toLowerCase().includes(autocomplete.query) ||
          c.description.toLowerCase().includes(autocomplete.query),
      )
      .slice(0, 12)
      .map((c) => ({
        id: `cmd:${c.name}`,
        insertText: `/${c.name} `,
        primary: `/${c.name}`,
        secondary: c.description,
        tag: c.source === "builtin" ? "内置" : c.source === "extension" ? "扩展" : c.source === "prompt" ? "模板" : "技能",
      }));
  }, [autocomplete, skills, commands]);

  useEffect(() => {
    setSelectedAcIdx(0);
  }, [autocomplete?.kind, autocomplete?.query]);

  const applyAutocomplete = (insertText: string) => {
    if (!autocomplete) return;
    const before = value.slice(0, autocomplete.startIdx);
    const after = value.slice(cursorPos);
    const next = `${before}${insertText}${after}`;
    onChange(next);
    const nextPos = before.length + insertText.length;
    setCursorPos(nextPos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const currentModelObj = useMemo(
    () => models.find((m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id) ?? null,
    [models, activeModel],
  );

  const groupedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const list = models.filter((m) => {
      if (!showAllModels && !m.available) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q)
      );
    });
    const map = new Map<string, ModelItem[]>();
    for (const m of list) {
      const arr = map.get(m.provider) ?? [];
      arr.push(m);
      map.set(m.provider, arr);
    }
    return [...map.entries()];
  }, [models, modelSearch, showAllModels]);

  const visiblePermissionOptions = useMemo(
    () =>
      expertModeEnabled
        ? PERMISSION_OPTIONS.filter((p) => p.id !== "plan")
        : PERMISSION_OPTIONS,
    [expertModeEnabled],
  );
  const effectiveDisplayPerm: PermissionMode =
    expertModeEnabled && permissionMode === "plan" ? planReturnMode : permissionMode;
  const activePerm =
    visiblePermissionOptions.find((p) => p.id === effectiveDisplayPerm) ??
    visiblePermissionOptions[0] ??
    PERMISSION_OPTIONS[1];
  const visibleQuickCommands = useMemo(
    () =>
      expertModeEnabled
        ? QUICK_COMMANDS.filter((c) => c.command !== "/plan")
        : QUICK_COMMANDS,
    [expertModeEnabled],
  );
  const canSend = value.trim().length > 0 || attachments.length > 0;
  const queuedSteering = queuedMessages?.steering ?? [];
  const queuedFollowUp = queuedMessages?.followUp ?? [];
  const totalQueued = queuedSteering.length + queuedFollowUp.length;

  const detectedSkills = useMemo(() => {
    if (!value || skills.length === 0) return [];
    const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
    const found: SkillItem[] = [];
    const seen = new Set<string>();
    for (const m of value.matchAll(/(?<![\w\\$])\$([\w-]+)/g)) {
      const s = byLower.get(m[1].toLowerCase());
      if (s && !seen.has(s.name)) {
        seen.add(s.name);
        found.push(s);
      }
    }
    return found;
  }, [value, skills]);

  const removeSkillReference = (skillName: string) => {
    const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const next = value
      .replace(new RegExp(`(?<![\\w\\\\$])\\$${escaped}(?![\\w-])\\s?`, "gi"), "")
      .replace(/\s{2,}/g, " ");
    onChange(next);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const dt = e.clipboardData;
    if (!dt) return;

    const localPaths: string[] = [];
    const imageBlobs: File[] = [];

    for (const file of Array.from(dt.files || [])) {
      const resolvedPath =
        window.eulerDrop?.getPathForFile(file) ||
        (file as File & { path?: string }).path ||
        "";
      if (resolvedPath) {
        localPaths.push(resolvedPath);
      } else if (file.type.startsWith("image/")) {
        imageBlobs.push(file);
      }
    }

    if (imageBlobs.length === 0) {
      for (const item of Array.from(dt.items || [])) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            const resolvedPath =
              window.eulerDrop?.getPathForFile(blob) ||
              (blob as File & { path?: string }).path ||
              "";
            if (resolvedPath) localPaths.push(resolvedPath);
            else imageBlobs.push(blob);
          }
        }
      }
    }

    if (localPaths.length > 0 || imageBlobs.length > 0) {
      e.preventDefault();
      if (localPaths.length > 0) {
        void onAttachPaths([...new Set(localPaths)]);
      }
      if (imageBlobs.length > 0) {
        void Promise.all(
          imageBlobs.map(
            (blob, index) =>
              new Promise<AttachmentItem | null>((resolveBlob) => {
                const reader = new FileReader();
                reader.onload = () => {
                  const dataUrl = typeof reader.result === "string" ? reader.result : "";
                  if (!dataUrl) {
                    resolveBlob(null);
                    return;
                  }
                  const mime = blob.type || "image/png";
                  const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1] || "png";
                  const now = new Date();
                  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
                    .map((n) => String(n).padStart(2, "0"))
                    .join("");
                  resolveBlob({
                    id: `paste-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
                    name: blob.name && blob.name !== "image.png" ? blob.name : `粘贴图片-${stamp}.${ext}`,
                    path: "",
                    mimeType: mime,
                    size: blob.size,
                    isImage: true,
                    dataUrl,
                  });
                };
                reader.onerror = () => resolveBlob(null);
                reader.readAsDataURL(blob);
              }),
          ),
        ).then((items) => {
          const valid = items.filter((item): item is AttachmentItem => Boolean(item));
          if (valid.length > 0) onAddAttachments(valid);
        });
      }
      return;
    }

    // Windows Explorer Ctrl+C on files often leaves clipboardData.files & text/plain empty in Chromium;
    // read CF_HDROP / FileNameW / native clipboard image via Electron main process.
    const plainText = dt.getData("text/plain");
    if (!plainText) {
      void window.euler.readClipboardAttachments().then((items) => {
        if (items.length > 0) onAddAttachments(items);
      });
    }
  };

  const permIcon =
    effectiveDisplayPerm === "plan" ? (
      <Shield className="h-3.5 w-3.5 text-[var(--accent)]" />
    ) : effectiveDisplayPerm === "full" ? (
      <ShieldOff className="h-3.5 w-3.5 text-[var(--status-warn)]" />
    ) : (
      <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-ok)]" />
    );

  return (
    <div className="w-full max-w-[840px] mx-auto px-4 pb-4 pt-1">
      <div className="relative">
        {/* Queued in-flight messages banner (Steer / Follow-Up waiting to be consumed) */}
        {totalQueued > 0 && (
          <div className="mb-2 flex items-start justify-between gap-2 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-[12.5px]">
            <div className="min-w-0 flex-1 space-y-1">
              {queuedSteering.map((msg, i) => (
                <div key={`steer-${i}`} className="flex items-center gap-2 min-w-0">
                  <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                    待引导
                  </span>
                  <span className="truncate text-[var(--text-primary)]">{msg}</span>
                </div>
              ))}
              {queuedFollowUp.map((msg, i) => (
                <div key={`follow-${i}`} className="flex items-center gap-2 min-w-0">
                  <span className="shrink-0 rounded bg-[var(--bg-active)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    排队中
                  </span>
                  <span className="truncate text-[var(--text-primary)]">{msg}</span>
                </div>
              ))}
            </div>
            {onClearQueue && (
              <button
                type="button"
                onClick={() => void onClearQueue()}
                className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                清空队列
              </button>
            )}
          </div>
        )}

        {/* Autocomplete Floating Menu ($skill / /command) */}
        {autocomplete && acItems.length > 0 && (
          <div
            className="absolute bottom-full left-0 mb-2 z-50 w-full max-w-[460px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] py-1.5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="px-3 py-1 text-[12px] font-medium text-[var(--text-muted)] border-b border-[var(--border-subtle)]">
              {autocomplete.kind === "skill" ? "技能与插件 ($)" : "内置与扩展命令 (/)"}
            </div>
            <div className="max-h-60 overflow-y-auto py-1">
              {acItems.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAutocomplete(item.insertText);
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left text-[13px] ${
                    idx === selectedAcIdx ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono-code font-medium text-[var(--text-primary)]">
                      {item.primary}
                    </span>
                    {item.secondary && (
                      <span className="ml-2 text-[var(--text-muted)] truncate inline-block max-w-[260px] align-bottom">
                        {item.secondary}
                      </span>
                    )}
                  </div>
                  <span className="text-[12px] text-[var(--text-faint)] shrink-0">{item.tag}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Composer Card (supports Drag & Drop file/image upload + Expert Mode flowing aurora rim) */}
        <div
          data-testid="composer-shell"
          data-expert-mode={expertModeEnabled ? "true" : "false"}
          className={expertModeEnabled && !isDragOver ? "euler-expert-composer" : ""}
        >
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDragOver) setIsDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setIsDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragOver(false);
            const files = Array.from(e.dataTransfer.files || []);
            const paths = files
              .map((f) => window.eulerDrop?.getPathForFile(f) || (f as File & { path?: string }).path || "")
              .filter(Boolean);
            if (paths.length > 0) {
              void onAttachPaths(paths);
            }
          }}
          className={`relative rounded-[14px] bg-[var(--bg-surface)] ${
            isDragOver
              ? "border border-[var(--accent)] bg-[var(--accent-soft)]"
              : expertModeEnabled
                ? "border border-transparent"
                : "border border-[var(--border-default)] focus-within:border-[var(--border-strong)]"
          }`}
          style={{
            boxShadow: expertModeEnabled ? undefined : "var(--shadow-composer)",
            transition: "border-color 160ms var(--ease-out), background-color 160ms var(--ease-out)",
          }}
        >
          {isDragOver && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[14px] bg-[var(--accent-soft)] text-[13.5px] font-medium text-[var(--accent)]">
              松开即可添加文件或图片附件
            </div>
          )}
          {!expertModeEnabled && permissionMode === "plan" && (
            <div
              data-testid="plan-mode-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-t-[13px] border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] px-3.5 py-1.5 text-[12px] text-[var(--accent)]"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <ClipboardList className="h-3.5 w-3.5 shrink-0" />
                <span className="font-medium">规划模式</span>
                <span className="text-[var(--text-secondary)] truncate">
                  · 只读调研，确认后恢复「{planReturnMode === "full" ? "完全权限" : "常规"}」
                </span>
              </div>
              <button
                type="button"
                onClick={() => void onSelectPermissionMode(planReturnMode)}
                className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)]/12"
              >
                退出
              </button>
            </div>
          )}
          {/* Attachment & Referenced Skill chips */}
          {(attachments.length > 0 || detectedSkills.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-3.5 pt-3">
              {detectedSkills.map((skill) => (
                <div
                  key={`skill-ref-${skill.name}`}
                  title={`已引用技能 · ${skill.filePath}（发送后将按需渐进式加载）`}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[12.5px] font-medium text-[var(--accent)]"
                >
                  <SquareCode className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                  <span>{skill.name}</span>
                  <button
                    type="button"
                    onClick={() => removeSkillReference(skill.name)}
                    className="rounded p-0.5 text-[var(--accent)]/75 hover:bg-[var(--accent)]/15 hover:text-[var(--accent)]"
                    aria-label={`移除技能 ${skill.name}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="inline-flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[12.5px] text-[var(--text-primary)]"
                >
                  {att.isImage && att.dataUrl ? (
                    <img src={att.dataUrl} alt={att.name} className="h-5 w-5 rounded object-cover" />
                  ) : att.isImage ? (
                    <ImageIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  ) : (
                    <Paperclip className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  )}
                  <span className="max-w-[160px] truncate">{att.name}</span>
                  <span className="tabular-nums text-[var(--text-faint)]">{formatFileSize(att.size)}</span>
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.id)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    aria-label="移除附件"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Textarea */}
          <textarea
            ref={textareaRef}
            value={value}
            onPaste={handlePaste}
            onChange={(e) => {
              onChange(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyUp={(e) => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (autocomplete && acItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSelectedAcIdx((i) => (i + 1) % acItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSelectedAcIdx((i) => (i - 1 + acItems.length) % acItems.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  applyAutocomplete(acItems[selectedAcIdx].insertText);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setCursorPos(0);
                  return;
                }
              }
              if (e.key === "Escape" && !openMenu && isStreaming) {
                e.preventDefault();
                void onAbort();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (canSend) void onSend(isStreaming ? streamingBehavior : undefined);
              }
            }}
            placeholder={
              isStreaming
                ? streamingBehavior === "steer"
                  ? "输入内容直接引导…"
                  : "输入内容加入排队…"
                : expertModeEnabled
                  ? "描述复杂任务或问题，将自动规划并多路径并行交付…（$ 技能，/ 命令）"
                  : "输入消息…（$ 技能，/ 命令）"
            }
            rows={1}
            className="w-full resize-none border-0 bg-transparent px-4 pt-3.5 pb-2 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
          />

          {/* Bottom Toolbar — STRICT Left-to-Right Order:
              1) + Upload
              2) Quick Commands dropdown
              3) Model Selector
              4) Context Window circular ring
              5) Permission Mode (Plan / 常规 / 完全权限)
              6) Send / Stop button */}
          <div
            ref={toolbarRef}
            className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1"
          >
            {/* Left cluster: 1) + Upload, 2) Quick Commands, 3) Model Selector */}
            <div className="flex items-center gap-1 min-w-0">
              {/* 1. + Upload button */}
              <button
                type="button"
                onClick={() => void onPickAttachments()}
                title="上传文件或图片"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
              >
                <Plus className="h-4 w-4" />
              </button>

              {/* 2. Quick Commands Dropdown */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setOpenMenu(openMenu === "quick" ? null : "quick")}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
                >
                  <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>快捷命令</span>
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--text-faint)]" />
                </button>
                {openMenu === "quick" && (
                  <div
                    className="absolute bottom-10 left-0 z-50 w-[264px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] py-1.5"
                    style={{ boxShadow: "var(--shadow-popover)" }}
                  >
                    <div className="px-3 py-1 text-[12px] font-medium text-[var(--text-muted)]">
                      常用命令
                    </div>
                    {visibleQuickCommands.map((item) => (
                      <button
                        key={item.command}
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          void onTriggerQuickCommand(item.command);
                        }}
                        className="w-full flex items-center justify-between px-3 py-1.5 text-left text-[13px] hover:bg-[var(--bg-hover)]"
                      >
                        <span className="text-[var(--text-primary)]">{item.label}</span>
                        <span className="font-mono-code text-[12px] text-[var(--text-muted)]">
                          {item.hint}
                        </span>
                      </button>
                    ))}
                    {skills.length > 0 && (
                      <>
                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                        <div className="px-3 py-1 text-[12px] font-medium text-[var(--text-muted)]">
                          已加载技能 ($)
                        </div>
                        <div className="max-h-40 overflow-y-auto">
                          {skills.slice(0, 8).map((s) => (
                            <button
                              key={s.name}
                              type="button"
                              onClick={() => {
                                setOpenMenu(null);
                                const prefix = value.trim() ? `${value} ` : "";
                                onChange(`${prefix}$${s.name} `);
                                textareaRef.current?.focus();
                              }}
                              className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-[var(--bg-hover)]"
                            >
                              <span className="font-mono-code text-[var(--text-primary)] truncate">
                                ${s.name}
                              </span>
                              <span className="text-[12px] text-[var(--text-faint)] shrink-0">
                                插入
                              </span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* 3. Model Selector */}
              <div className="relative min-w-0">
                <button
                  type="button"
                  onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                  className="inline-flex h-8 max-w-[240px] items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  style={{ transition: "background-color 150ms var(--ease-out)" }}
                >
                  <span className="truncate font-medium">
                    {currentModelObj?.name || activeModel?.id || "选择模型"}
                  </span>
                  {currentModelObj?.reasoning && thinkingLevel !== "off" && (
                    <span className="text-[12px] text-[var(--text-muted)] shrink-0">
                      {THINKING_LABELS[thinkingLevel] ?? thinkingLevel}
                    </span>
                  )}
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
                </button>

                {openMenu === "model" && (
                  <div
                    className="absolute bottom-10 left-0 z-50 w-[340px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-2.5"
                    style={{ boxShadow: "var(--shadow-popover)" }}
                  >
                    <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5 mb-2">
                      <Search className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="搜索模型…"
                        className="w-full bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
                      />
                    </div>

                    {/* Thinking Effort selector for reasoning models */}
                    {currentModelObj?.reasoning && currentModelObj.thinkingLevels.length > 0 && (
                      <div className="mb-2 pb-2 border-b border-[var(--border-subtle)]">
                        <div className="text-[12px] text-[var(--text-muted)] mb-1.5 px-1">
                          推理深度
                        </div>
                        <div className="flex flex-wrap gap-1 px-1">
                          {currentModelObj.thinkingLevels.map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() => void onSelectThinkingLevel(lvl)}
                              className={`rounded-md px-2 py-0.5 text-[12px] ${
                                thinkingLevel === lvl
                                  ? "bg-[var(--accent)] text-[var(--accent-ink)] font-medium"
                                  : "bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                              }`}
                            >
                              {THINKING_LABELS[lvl] ?? lvl}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="max-h-64 overflow-y-auto space-y-2">
                      {groupedModels.length === 0 ? (
                        <div className="py-4 text-center text-[13px] text-[var(--text-muted)]">
                          未找到匹配模型
                        </div>
                      ) : (
                        groupedModels.map(([provider, list]) => (
                          <div key={provider}>
                            <div className="px-2 py-1 text-[12px] font-medium text-[var(--text-muted)]">
                              {provider}
                            </div>
                            {list.map((m) => {
                              const isSelected =
                                activeModel?.provider === m.provider && activeModel?.id === m.id;
                              return (
                                <button
                                  key={`${m.provider}/${m.id}`}
                                  type="button"
                                  onClick={() => {
                                    setOpenMenu(null);
                                    void onSelectModel(m.provider, m.id);
                                  }}
                                  className={`w-full flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] ${
                                    isSelected ? "bg-[var(--bg-active)]" : "hover:bg-[var(--bg-hover)]"
                                  }`}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-medium text-[var(--text-primary)]">
                                      {m.name}
                                    </div>
                                    <div className="truncate font-mono-code text-[12px] text-[var(--text-muted)]">
                                      {m.id} · {formatTokens(m.contextWindow)}
                                    </div>
                                  </div>
                                  {isSelected && <Check className="h-4 w-4 shrink-0 text-[var(--accent)]" />}
                                </button>
                              );
                            })}
                          </div>
                        ))
                      )}
                    </div>

                    <div className="mt-2 pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between px-1">
                      <span className="text-[12px] text-[var(--text-muted)]">
                        {showAllModels ? "全部模型" : "已配置模型"}
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAllModels((v) => !v)}
                        className="text-[12px] font-medium text-[var(--accent)] hover:underline"
                      >
                        {showAllModels ? "仅看已配置" : "显示全部"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Right cluster: 4) Context Window ring, 5) Permission Mode, 6) Send/Stop */}
            <div className="flex items-center gap-1.5 shrink-0">
              {/* 4. Context Window Real-time Circular Ring + Popover */}
              <ContextPopover
                snapshot={contextWindow}
                activeModelLabel={
                  currentModelObj
                    ? `${currentModelObj.name} (${currentModelObj.provider})`
                    : activeModel
                      ? `${activeModel.provider}/${activeModel.id}`
                      : ""
                }
                onRefresh={onRefreshContext}
                onCompactNow={onCompactNow}
                disabled={isStreaming}
              />

              {/* 5. Permission Mode (Plan / 常规 / 完全权限) */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="composer-permission-trigger"
                  onClick={() => setOpenMenu(openMenu === "permission" ? null : "permission")}
                  title={
                    expertModeEnabled
                      ? "规划阶段自动只读，确认方案后按此权限执行"
                      : undefined
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
                >
                  {permIcon}
                  <span className="font-medium">{activePerm.shortLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--text-faint)]" />
                </button>

                {openMenu === "permission" && (
                  <div
                    data-testid="composer-permission-menu"
                    className="absolute bottom-10 right-0 z-50 w-[280px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-1.5"
                    style={{ boxShadow: "var(--shadow-popover)" }}
                  >
                    {visiblePermissionOptions.map((opt) => {
                      const active = opt.id === effectiveDisplayPerm;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setOpenMenu(null);
                            void onSelectPermissionMode(opt.id);
                          }}
                          className={`w-full rounded-lg px-2.5 py-2 text-left ${
                            active ? "bg-[var(--bg-active)]" : "hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <div className="flex items-center justify-between text-[13px] font-medium text-[var(--text-primary)]">
                            <span>{opt.label}</span>
                            {active && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
                          </div>
                          <div className="mt-0.5 text-[12px] text-[var(--text-muted)] leading-snug">
                            {opt.desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 6. Send / Steer-FollowUp / Stop controls */}
              {isStreaming ? (
                <div className="flex items-center gap-1.5">
                  <div
                    className="inline-flex h-8 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5 text-[12px]"
                    role="group"
                    aria-label="运行中消息投递模式"
                  >
                    <button
                      type="button"
                      onClick={() => setStreamingBehavior("steer")}
                      title="引导模式：在当前步骤完成后立即注入指令纠偏"
                      className={`rounded-md px-2 py-1 leading-none ${
                        streamingBehavior === "steer"
                          ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      引导
                    </button>
                    <button
                      type="button"
                      onClick={() => setStreamingBehavior("followUp")}
                      title="排队模式：等待当前任务全部完成后自动执行"
                      className={`rounded-md px-2 py-1 leading-none ${
                        streamingBehavior === "followUp"
                          ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      排队
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={!canSend}
                    onClick={() => void onSend(streamingBehavior)}
                    title={streamingBehavior === "steer" ? "发送引导指令 (Enter)" : "加入排队队列 (Enter)"}
                    className={`flex h-8 w-8 items-center justify-center rounded-full ${
                      canSend
                        ? "bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                        : "bg-[var(--bg-subtle)] text-[var(--text-faint)] cursor-not-allowed"
                    }`}
                    style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void onAbort()}
                    title="停止生成 (Esc)"
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--bg-canvas)] hover:opacity-90"
                    style={{ transition: "opacity 150ms var(--ease-out)" }}
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void onSend()}
                  title="发送 (Enter)"
                  className={`flex h-8 w-8 items-center justify-center rounded-full ${
                    canSend
                      ? "bg-[var(--accent)] text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                      : "bg-[var(--bg-subtle)] text-[var(--text-faint)] cursor-not-allowed"
                  }`}
                  style={{ transition: "background-color 150ms var(--ease-out), color 150ms var(--ease-out)" }}
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
