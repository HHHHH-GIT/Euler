import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanelRight,
  PanelLeft,
  GitBranch,
  Cpu,
  AlertCircle,
  X,
  Undo2,
  Trash2,
  Sparkles,
} from "lucide-react";
import type {
  AppBootstrapState,
  AttachmentItem,
  ChatContentBlock,
  ChatMessage,
  ExpertModeConfig,
  ExpertRunState,
  ExpertTier,
  HostPushEvent,
  MemoryPipelineStatus,
  PermissionApprovalRequest,
  PermissionDecision,
  PermissionMode,
  PlanProposal,
  SessionSummary,
  StreamingBehavior,
  SubagentPreviewState,
  SubagentWireEvent,
  ThemeMode,
  ThinkingLevel,
  TurnRevertPreview,
  UserQuestionRequest,
  UserQuestionSubmission,
} from "@shared/ipc";
import { Sidebar, type SettingsTabId } from "./components/Sidebar";
import { EulerIdentityFormula, EulerLogo } from "./components/EulerLogo";
import { Composer } from "./components/Composer";
import { PermissionApprovalCard } from "./components/MessageBlocks";
import { TurnNavigatorRail, type TurnNavItem } from "./components/TurnNavigatorRail";
import {
  VirtualizedChatStream,
  type VirtualizedChatStreamHandle,
} from "./components/VirtualizedChatStream";
import { PlanApprovalCard, UserQuestionCard } from "./components/InteractiveCards";
import { ExpertDagCard } from "./components/ExpertDagCard";
import { ExpertModeTransition } from "./components/ExpertModeTransition";
import { SettingsPage } from "./components/SettingsPage";
import { OnboardingWizard } from "./components/onboarding/OnboardingWizard";
import { WindowControls } from "./components/WindowControls";
import { RightWorkbench, type WorkbenchTab } from "./components/workbench/RightWorkbench";
import type { ExternalFilePreviewRequest } from "./components/workbench/FileExplorerPane";
import {
  ImageLightboxModal,
  MediaActionsContext,
  type LightboxImage,
} from "./components/MediaViewerContext";

function applySubagentEvent(
  prev: Record<string, SubagentPreviewState>,
  event: SubagentWireEvent,
): Record<string, SubagentPreviewState> {
  if (event.type === "snapshot") {
    const next: Record<string, SubagentPreviewState> = {};
    for (const a of event.agents) next[a.record.id] = a;
    return next;
  }

  if (event.type === "agent_spawned") {
    return {
      ...prev,
      [event.agentId]: {
        record: event.record,
        blocks: prev[event.agentId]?.blocks ?? [],
        lastActivity: `已启动 ${event.record.role} (${event.record.runner})`,
      },
    };
  }

  const current = prev[event.agentId];
  if (!current) return prev;

  if (event.type === "status") {
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        record: { ...current.record, ...event.patch },
        lastActivity: event.lastActivity ?? current.lastActivity,
      },
    };
  }

  if (event.type === "turn_start") {
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        record: { ...current.record, turns: event.turn },
        lastActivity: `第 ${event.turn} 轮思考中…`,
      },
    };
  }

  if (event.type === "user_message") {
    const now = event.timestamp || Date.now();
    const blocks: ChatContentBlock[] = current.blocks.map((b) =>
      b.kind === "thinking" && b.isStreaming ? { ...b, isStreaming: false, endedAt: b.endedAt ?? now } : b,
    );
    if (!blocks.some((b) => b.kind === "user_message" && b.id === event.itemId)) {
      blocks.push({
        kind: "user_message",
        id: event.itemId,
        text: event.text,
        sender: event.sender,
        delivery: event.delivery,
        attachments: event.attachments,
        timestamp: now,
      });
    }
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        blocks,
        lastActivity: event.text.replace(/\s+/g, " ").trim().slice(0, 90) || "已发送消息",
      },
    };
  }

  if (event.type === "thinking_delta") {
    const blocks = [...current.blocks];
    const idx = blocks.findIndex((b) => b.kind === "thinking" && b.id === event.itemId);
    if (idx >= 0) {
      const existing = blocks[idx];
      if (existing.kind === "thinking") {
        blocks[idx] = { ...existing, text: existing.text + event.delta, isStreaming: true };
      }
    } else {
      blocks.push({
        kind: "thinking",
        id: event.itemId,
        text: event.delta,
        isStreaming: true,
        startedAt: Date.now(),
      });
    }
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        blocks,
        lastActivity: "正在推理…",
      },
    };
  }

  if (event.type === "text_delta") {
    const now = Date.now();
    const blocks: ChatContentBlock[] = current.blocks.map((b) =>
      b.kind === "thinking" && b.isStreaming ? { ...b, isStreaming: false, endedAt: b.endedAt ?? now } : b,
    );
    const idx = blocks.findIndex((b) => b.kind === "text" && b.id === event.itemId);
    if (idx >= 0) {
      const existing = blocks[idx];
      if (existing.kind === "text") {
        blocks[idx] = { ...existing, text: existing.text + event.delta };
      }
    } else {
      blocks.push({ kind: "text", id: event.itemId, text: event.delta });
    }
    const tail = event.delta.replace(/\s+/g, " ").trim();
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        blocks,
        lastActivity: tail ? tail.slice(0, 90) : current.lastActivity,
      },
    };
  }

  if (event.type === "tool_start") {
    const now = Date.now();
    const blocks: ChatContentBlock[] = current.blocks.map((b) =>
      b.kind === "thinking" && b.isStreaming ? { ...b, isStreaming: false, endedAt: b.endedAt ?? now } : b,
    );
    const idx = blocks.findIndex((b) => b.kind === "tool" && b.callId === event.callId);
    if (idx >= 0) {
      const existing = blocks[idx];
      if (existing.kind === "tool") {
        blocks[idx] = { ...existing, toolName: event.toolName, args: event.args };
      }
    } else {
      blocks.push({
        kind: "tool",
        callId: event.callId,
        toolName: event.toolName,
        args: event.args,
        output: "",
        isError: false,
        status: "running",
        startedAt: Date.now(),
      });
    }
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        blocks,
        lastActivity: `正在执行 ${event.toolName}…`,
      },
    };
  }

  if (event.type === "tool_output_delta") {
    const blocks = [...current.blocks];
    const idx = blocks.findIndex((b) => b.kind === "tool" && b.callId === event.callId);
    if (idx >= 0 && blocks[idx].kind === "tool") {
      const existing = blocks[idx];
      blocks[idx] = { ...existing, output: existing.output + event.delta };
    }
    return { ...prev, [event.agentId]: { ...current, blocks } };
  }

  if (event.type === "tool_end") {
    const blocks = [...current.blocks];
    const idx = blocks.findIndex((b) => b.kind === "tool" && b.callId === event.callId);
    if (idx >= 0 && blocks[idx].kind === "tool") {
      const existing = blocks[idx];
      blocks[idx] = {
        ...existing,
        output: event.result || existing.output,
        isError: event.isError,
        status: event.isError ? "error" : "done",
        endedAt: Date.now(),
        ...(event.images?.length ? { images: event.images } : {}),
      };
    } else {
      blocks.push({
        kind: "tool",
        callId: event.callId,
        toolName: event.toolName,
        args: {},
        output: event.result,
        ...(event.images?.length ? { images: event.images } : {}),
        isError: event.isError,
        status: event.isError ? "error" : "done",
        startedAt: Date.now(),
        endedAt: Date.now(),
      });
    }
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        blocks,
        lastActivity: `${event.isError ? "执行失败" : "已完成"} ${event.toolName}`,
      },
    };
  }

  if (event.type === "usage") {
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        record: { ...current.record, usage: event.usage },
      },
    };
  }

  if (event.type === "supervisor_note") {
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        record: {
          ...current.record,
          supervisorNotes: [...current.record.supervisorNotes, event.note],
        },
        lastActivity: `[${event.note.kind}] ${event.note.message}`,
      },
    };
  }

  if (event.type === "error") {
    return {
      ...prev,
      [event.agentId]: {
        ...current,
        record: { ...current.record, lastError: event.error },
        lastActivity: event.error,
      },
    };
  }

  if (event.type === "run_end") {
    const settledBlocks: ChatContentBlock[] = current.blocks.map((b) =>
      b.kind === "thinking" && b.isStreaming
        ? { ...b, isStreaming: false, endedAt: b.endedAt ?? Date.now() }
        : b,
    );
    return {
      ...prev,
      [event.agentId]: {
        record: event.record,
        blocks: settledBlocks,
        lastActivity: event.record.lastError || event.record.lastSummary || event.record.status,
      },
    };
  }

  return prev;
}

const OPTIMISTIC_USER_PREFIX = "optimistic-user-";

export function App() {
  const [state, setState] = useState<AppBootstrapState | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [subagentsById, setSubagentsById] = useState<Record<string, SubagentPreviewState>>({});
  const [pendingApprovals, setPendingApprovals] = useState<PermissionApprovalRequest[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<UserQuestionRequest[]>([]);
  const [pendingPlan, setPendingPlan] = useState<PlanProposal | null>(null);
  const [executingPlan, setExecutingPlan] = useState(false);
  const [expertRuns, setExpertRuns] = useState<ExpertRunState[]>([]);
  const [expertEntranceTick, setExpertEntranceTick] = useState(0);
  const prevExpertEnabledRef = useRef<boolean | null>(null);
  const [memoryStatus, setMemoryStatus] = useState<MemoryPipelineStatus | null>(null);

  // UI Chrome state
  const [activeView, setActiveView] = useState<"chat" | "settings">("chat");
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("models");
  const [onboardingStep, setOnboardingStep] = useState<1 | 2 | 3 | null>(null);
  const onboardingCheckedRef = useRef(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [rightOpen, setRightOpen] = useState(true);
  const [leftWidth, setLeftWidth] = useState(284);
  const [rightWidth, setRightWidth] = useState(440);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("files");
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [isMaximized, setIsMaximized] = useState(false);

  // Revert confirmation modal state
  const [revertTarget, setRevertTarget] = useState<{ entryId: string; preview: string } | null>(null);
  const [revertPreview, setRevertPreview] = useState<TurnRevertPreview | null>(null);
  const [revertPreviewLoading, setRevertPreviewLoading] = useState(false);
  const [reverting, setReverting] = useState(false);

  useEffect(() => {
    if (!revertTarget) {
      setRevertPreview(null);
      setRevertPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setRevertPreview(null);
    setRevertPreviewLoading(true);
    void window.euler
      .previewRevertToTurn(revertTarget.entryId)
      .then((p) => {
        if (!cancelled) setRevertPreview(p);
      })
      .catch(() => {
        if (!cancelled) {
          setRevertPreview({ hasCheckpoint: false, toRestore: [], toDelete: [], skippedLarge: [], truncated: false });
        }
      })
      .finally(() => {
        if (!cancelled) setRevertPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [revertTarget]);

  // Delete session confirmation modal state
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  // External file link preview & image lightbox state
  const [filePreviewRequest, setFilePreviewRequest] = useState<ExternalFilePreviewRequest | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

  useEffect(() => {
    if (!deleteTarget && !revertTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (deleteTarget && !deleting) setDeleteTarget(null);
        if (revertTarget && !reverting) setRevertTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteTarget, deleting, revertTarget, reverting]);

  // Composer state
  const [promptText, setPromptText] = useState("");
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [pendingDispatchSessionId, setPendingDispatchSessionId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ level: "info" | "warning" | "error"; message: string } | null>(null);

  const chatScrollRef = useRef<HTMLDivElement>(null);
  const chatStreamRef = useRef<VirtualizedChatStreamHandle>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottomRef = useRef(true);
  const switchReqIdRef = useRef(0);
  const [switchingSessionFile, setSwitchingSessionFile] = useState<string | null>(null);
  const [turnNavState, setTurnNavState] = useState<{ turns: TurnNavItem[]; activeIndex: number }>({
    turns: [],
    activeIndex: 0,
  });

  const handleTurnNavChange = useCallback((turns: TurnNavItem[], activeIndex: number) => {
    setTurnNavState((prev) =>
      prev.turns === turns && prev.activeIndex === activeIndex
        ? prev
        : { turns, activeIndex },
    );
  }, []);

  const handleJumpToTurn = useCallback((groupIndex: number) => {
    chatStreamRef.current?.scrollToTurn(groupIndex);
  }, []);

  const handleRevealSessionFile = useCallback((filePath: string) => {
    void window.euler.revealInExplorer(filePath);
  }, []);

  const handleRequestRevert = useCallback((target: { entryId: string; preview: string }) => {
    setRevertTarget(target);
  }, []);

  const handleOpenLightbox = useCallback((image: LightboxImage) => {
    setLightboxImage(image);
  }, []);

  const showToast = useCallback((level: "info" | "warning" | "error", message: string) => {
    setToast({ level, message });
    setTimeout(() => {
      setToast((curr) => (curr?.message === message ? null : curr));
    }, 4200);
  }, []);

  const hydrateBootstrap = useCallback((boot: AppBootstrapState) => {
    setPendingDispatchSessionId(null);
    setSwitchingSessionFile(null);
    setExecutingPlan(false);
    setState(boot);
    const map: Record<string, SubagentPreviewState> = {};
    for (const a of boot.subagents || []) map[a.record.id] = a;
    setSubagentsById(map);
    setPendingApprovals(boot.pendingApprovals || []);
    setPendingQuestions(boot.pendingQuestions || []);
    setPendingPlan(boot.pendingPlan ?? null);
    setExpertRuns(boot.expertRuns || []);
    if (prevExpertEnabledRef.current === null) {
      prevExpertEnabledRef.current = Boolean(boot.expertMode?.enabled);
    }
    document.documentElement.dataset.theme = boot.theme || "light";
    document.documentElement.dataset.reducedMotion = boot.expertMode?.reducedMotion ? "true" : "false";
  }, []);

  // Initial bootstrap + IPC push stream
  useEffect(() => {
    let mounted = true;
    void window.euler.windowIsMaximized().then((max) => {
      if (mounted) setIsMaximized(max);
    });
    window.euler
      .bootstrap()
      .then((boot) => {
        if (mounted) {
          hydrateBootstrap(boot);
          if (!onboardingCheckedRef.current) {
            onboardingCheckedRef.current = true;
            if (boot.onboardingCompleted === false) {
              setOnboardingStep(1);
            }
          }
        }
      })
      .catch((err) => {
        if (mounted) setBootError(err instanceof Error ? err.message : String(err));
      });

    const unsub = window.euler.onHostEvent((ev: HostPushEvent) => {
      if (!mounted) return;
      switch (ev.type) {
        case "session_state":
          setState((prev) => (prev ? { ...prev, ...ev.state } : prev));
          if (ev.state.theme) {
            document.documentElement.dataset.theme = ev.state.theme;
          }
          if (ev.state.pendingApprovals !== undefined) {
            setPendingApprovals(ev.state.pendingApprovals);
          }
          if (ev.state.pendingQuestions !== undefined) {
            setPendingQuestions(ev.state.pendingQuestions);
          }
          if (ev.state.pendingPlan !== undefined) {
            setPendingPlan(ev.state.pendingPlan);
          }
          if (ev.state.expertMode !== undefined) {
            document.documentElement.dataset.reducedMotion = ev.state.expertMode.reducedMotion ? "true" : "false";
            const wasEnabled = prevExpertEnabledRef.current;
            const nowEnabled = Boolean(ev.state.expertMode.enabled);
            prevExpertEnabledRef.current = nowEnabled;
            if (wasEnabled === false && nowEnabled) {
              setExpertEntranceTick((t) => t + 1);
            }
          }
          if (ev.state.expertRuns !== undefined) {
            setExpertRuns(ev.state.expertRuns);
          }
          break;
        case "expert_mode_changed": {
          document.documentElement.dataset.reducedMotion = ev.config.reducedMotion ? "true" : "false";
          const wasEnabled = prevExpertEnabledRef.current;
          const nowEnabled = Boolean(ev.config.enabled);
          prevExpertEnabledRef.current = nowEnabled;
          if (wasEnabled === false && nowEnabled) {
            setExpertEntranceTick((t) => t + 1);
          }
          setState((prev) => (prev ? { ...prev, expertMode: ev.config } : prev));
          break;
        }
        case "expert_run_updated":
          if (ev.run.status === "pending_approval") stickToBottomRef.current = true;
          setExpertRuns((prev) => {
            const idx = prev.findIndex((r) => r.runId === ev.run.runId);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = ev.run;
              return next;
            }
            return [...prev, ev.run];
          });
          setRefreshTick((t) => t + 1);
          break;
        case "expert_runs_replace":
          setExpertRuns(ev.runs);
          break;
        case "sessions_status":
          setState((prev) => (prev ? { ...prev, sessions: ev.sessions } : prev));
          break;
        case "queue_updated":
          setState((prev) => (prev ? { ...prev, queuedMessages: ev.queuedMessages } : prev));
          break;
        case "messages_replace":
          setPendingDispatchSessionId(null);
          setState((prev) => (prev ? { ...prev, messages: ev.messages } : prev));
          setRefreshTick((t) => t + 1);
          break;
        case "chat_delta":
          setState((prev) => {
            if (!prev) return prev;
            const msgs = [...prev.messages];
            let idx = msgs.findIndex((m) => m.id === ev.messageId);
            if (idx < 0) {
              msgs.push({
                id: ev.messageId,
                role: "assistant",
                timestamp: Date.now(),
                blocks: [],
                isStreaming: true,
              });
              idx = msgs.length - 1;
            }
            const now = Date.now();
            const blocks = (msgs[idx].blocks ?? []).map((b) =>
              ev.blockKind === "text" && b.kind === "thinking" && b.isStreaming
                ? { ...b, isStreaming: false, endedAt: b.endedAt ?? now }
                : b,
            );
            const msg = { ...msgs[idx], blocks, isStreaming: true };
            const bIdx = msg.blocks.findIndex(
              (b) => b.kind === ev.blockKind && b.id === ev.blockId,
            );
            if (bIdx >= 0) {
              const blk = msg.blocks[bIdx];
              if (blk.kind === "thinking") {
                msg.blocks[bIdx] = { ...blk, text: blk.text + ev.delta, isStreaming: true };
              } else if (blk.kind === "text") {
                msg.blocks[bIdx] = { ...blk, text: blk.text + ev.delta };
              }
            } else if (ev.blockKind === "thinking") {
              msg.blocks.push({
                kind: "thinking",
                id: ev.blockId,
                text: ev.delta,
                isStreaming: true,
                startedAt: now,
              });
            } else {
              msg.blocks.push({ kind: "text", id: ev.blockId, text: ev.delta });
            }
            msgs[idx] = msg;
            return { ...prev, messages: msgs };
          });
          break;
        case "chat_thinking_end":
          setState((prev) => {
            if (!prev) return prev;
            const msgs = prev.messages.map((m) => {
              if (m.id !== ev.messageId || !m.blocks) return m;
              return {
                ...m,
                blocks: m.blocks.map((b) =>
                  b.kind === "thinking" && b.id === ev.blockId
                    ? { ...b, isStreaming: false, endedAt: ev.endedAt }
                    : b,
                ),
              };
            });
            return { ...prev, messages: msgs };
          });
          break;
        case "chat_tool_start":
          setState((prev) => {
            if (!prev) return prev;
            const msgs = [...prev.messages];
            let idx = msgs.findIndex((m) => m.id === ev.messageId);
            if (idx < 0) {
              msgs.push({
                id: ev.messageId,
                role: "assistant",
                timestamp: Date.now(),
                blocks: [],
                isStreaming: true,
              });
              idx = msgs.length - 1;
            }
            const now = Date.now();
            const blocks = (msgs[idx].blocks ?? []).map((b) =>
              b.kind === "thinking" && b.isStreaming
                ? { ...b, isStreaming: false, endedAt: b.endedAt ?? now }
                : b,
            );
            const msg = { ...msgs[idx], blocks };
            const bIdx = msg.blocks.findIndex((b) => b.kind === "tool" && b.callId === ev.callId);
            if (bIdx >= 0 && msg.blocks[bIdx].kind === "tool") {
              msg.blocks[bIdx] = { ...msg.blocks[bIdx], toolName: ev.toolName, args: ev.args };
            } else {
              msg.blocks.push({
                kind: "tool",
                callId: ev.callId,
                toolName: ev.toolName,
                args: ev.args,
                output: "",
                isError: false,
                status: "running",
                startedAt: now,
              });
            }
            msgs[idx] = msg;
            return { ...prev, messages: msgs };
          });
          break;
        case "chat_tool_update":
          setState((prev) => {
            if (!prev) return prev;
            const msgs = prev.messages.map((m) => {
              if (m.id !== ev.messageId || !m.blocks) return m;
              return {
                ...m,
                blocks: m.blocks.map((b) =>
                  b.kind === "tool" && b.callId === ev.callId ? { ...b, output: ev.output } : b,
                ),
              };
            });
            return { ...prev, messages: msgs };
          });
          break;
        case "chat_tool_end":
          setState((prev) => {
            if (!prev) return prev;
            const msgs = prev.messages.map((m) => {
              if (m.id !== ev.messageId || !m.blocks) return m;
              return {
                ...m,
                blocks: m.blocks.map((b) =>
                  b.kind === "tool" && b.callId === ev.callId
                    ? {
                        ...b,
                        output: ev.output,
                        isError: ev.isError,
                        status: ev.isError ? ("error" as const) : ("done" as const),
                        endedAt: Date.now(),
                        subagentIds: ev.subagentIds ?? b.subagentIds,
                        images: ev.images ?? b.images,
                      }
                    : b,
                ),
              };
            });
            return { ...prev, messages: msgs };
          });
          setRefreshTick((t) => t + 1);
          break;
        case "chat_message_end":
          setPendingDispatchSessionId(null);
          setState((prev) => {
            if (!prev) return prev;
            const msgs = [...prev.messages];
            const idx = msgs.findIndex((m) => m.id === ev.message.id);
            if (idx >= 0) {
              msgs[idx] = ev.message;
            } else if (ev.message.role === "user") {
              const optIdx = msgs.findIndex((m) => m.id.startsWith(OPTIMISTIC_USER_PREFIX));
              if (optIdx >= 0) {
                msgs[optIdx] = ev.message;
              } else {
                msgs.push(ev.message);
              }
            } else {
              msgs.push(ev.message);
            }
            return { ...prev, messages: msgs };
          });
          setRefreshTick((t) => t + 1);
          break;
        case "streaming_changed":
          if (ev.isStreaming) setPendingDispatchSessionId(null);
          setState((prev) => (prev ? { ...prev, isStreaming: ev.isStreaming } : prev));
          if (!ev.isStreaming) setRefreshTick((t) => t + 1);
          break;
        case "context_updated":
          setState((prev) => (prev ? { ...prev, contextWindow: ev.contextWindow } : prev));
          break;
        case "approval_requested":
          setPendingApprovals((prev) => [...prev, ev.request]);
          break;
        case "approval_resolved":
          setPendingApprovals((prev) => prev.filter((r) => r.requestId !== ev.requestId));
          break;
        case "question_requested":
          stickToBottomRef.current = true;
          setPendingQuestions((prev) =>
            prev.some((q) => q.requestId === ev.request.requestId) ? prev : [...prev, ev.request],
          );
          break;
        case "question_resolved":
          setPendingQuestions((prev) => prev.filter((q) => q.requestId !== ev.requestId));
          break;
        case "plan_updated":
          if (ev.plan) stickToBottomRef.current = true;
          setPendingPlan(ev.plan);
          if (ev.planReturnMode) {
            setState((prev) => (prev ? { ...prev, planReturnMode: ev.planReturnMode! } : prev));
          }
          break;
        case "memory_status_updated":
          setMemoryStatus(ev.status);
          break;
        case "subagent_event":
          setSubagentsById((prev) => applySubagentEvent(prev, ev.event));
          if (ev.event.type === "agent_spawned") {
            const spawnedId = ev.event.agentId;
            setSelectedSubagentId((curr) => curr ?? spawnedId);
          }
          break;
        case "window_state":
          setIsMaximized(ev.isMaximized);
          break;
        case "toast":
          showToast(ev.level, ev.message);
          break;
      }
    });

    return () => {
      mounted = false;
      unsub();
    };
  }, [hydrateBootstrap, showToast]);

  // Auto-scroll chat canvas when pinned
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [state?.messages, pendingApprovals, pendingQuestions, pendingPlan, expertRuns, pendingDispatchSessionId]);

  // Pane drag resize handlers (bounded dynamically to window width so center pane never collapses)
  const startResize = (side: "left" | "right", startX: number) => {
    const startVal = side === "left" ? leftWidth : rightWidth;
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - startX;
      if (side === "left") {
        setLeftWidth(Math.max(268, Math.min(380, startVal + dx)));
      } else {
        const effectiveLeft = sidebarCollapsed ? 56 : leftWidth;
        const maxRight = Math.max(360, Math.min(760, window.innerWidth - effectiveLeft - 440));
        setRightWidth(Math.max(320, Math.min(maxRight, startVal - dx)));
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const subagentList = useMemo(
    () =>
      Object.values(subagentsById).sort(
        (a, b) => b.record.createdAt - a.record.createdAt,
      ),
    [subagentsById],
  );
  const runningSubagentsCount = useMemo(
    () =>
      subagentList.filter(
        (s) => s.record.status === "running" || s.record.status === "queued",
      ).length,
    [subagentList],
  );

  const openSubagentPreview = useCallback((agentId: string) => {
    setSelectedSubagentId(agentId);
    setWorkbenchTab("subagents");
    setRightOpen(true);
    setActiveView("chat");
  }, []);

  const handleOpenFileLink = useCallback(
    async (href: string, baseCwd?: string) => {
      try {
        const res = await window.euler.resolveFileLink(href, baseCwd ?? state?.activeWorkspace);
        if (!res.ok || !res.path) {
          showToast("warning", res.error || `无法定位文件：${href}`);
          return;
        }
        if (res.isDirectory) {
          await window.euler.revealInExplorer(res.path);
          showToast("info", `已在资源管理器中打开目录：${res.path}`);
          return;
        }
        setWorkbenchTab("files");
        setRightOpen(true);
        setActiveView("chat");
        setFilePreviewRequest({
          path: res.path,
          line: res.line,
          endLine: res.endLine,
          seq: Date.now() + Math.random(),
        });
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : "打开文件链接失败。");
      }
    },
    [state?.activeWorkspace, showToast],
  );

  const mediaActions = useMemo(
    () => ({
      openFileLink: (href: string, baseCwd?: string) => {
        void handleOpenFileLink(href, baseCwd);
      },
      openImageLightbox: (image: LightboxImage) => {
        setLightboxImage(image);
      },
    }),
    [handleOpenFileLink],
  );

  const handleStopSubagent = useCallback(
    async (agentId: string, cleanupWorktree = false) => {
      const res = await window.euler.stopSubagent(agentId, cleanupWorktree);
      if (!res.ok) showToast("error", res.error || "停止子代理失败。");
      else if (res.notes?.length) showToast("info", res.notes.join("\n"));
    },
    [showToast],
  );

  const handleStopSubagentKeepWorktree = useCallback(
    (agentId: string) => {
      void handleStopSubagent(agentId, false);
    },
    [handleStopSubagent],
  );

  const handleSendToSubagent = useCallback(
    async (
      agentId: string,
      message: string,
      delivery: "steer" | "followUp",
      attached?: AttachmentItem[],
    ) => {
      const res = await window.euler.sendToSubagent(agentId, message, delivery, attached);
      if (!res.ok) showToast("error", res.error || "向子代理发送消息失败。");
    },
    [showToast],
  );

  const handleConfirmRevert = async () => {
    if (!revertTarget) return;
    setReverting(true);
    try {
      const res = await window.euler.revertToTurn(revertTarget.entryId);
      setRevertTarget(null);
      if (!res.ok) {
        showToast("error", res.error || "撤回对话失败。");
        return;
      }
      if (res.state) {
        hydrateBootstrap(res.state);
      }
      setPromptText(res.restoredText ?? "");
      setAttachments(res.restoredAttachments ?? []);
      setRefreshTick((t) => t + 1);
      requestAnimationFrame(() => composerInputRef.current?.focus());

      const fb = res.fileRollback;
      if (fb?.hasCheckpoint) {
        const total = fb.restoredFiles + fb.deletedFiles;
        showToast(
          "info",
          total > 0
            ? `已撤回本轮对话，并同步回退 ${total} 处文件变更。`
            : "已撤回本轮对话，消息已放回输入框。",
        );
      } else {
        showToast("info", "已撤回本轮对话（该历史消息无文件快照，仅回退对话）。");
      }
    } finally {
      setReverting(false);
    }
  };

  const handleConfirmDeleteSession = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const boot = await window.euler.deleteSession(deleteTarget.filePath);
      setDeleteTarget(null);
      hydrateBootstrap(boot);
      showToast("info", "会话已删除。");
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "删除会话失败。");
    } finally {
      setDeleting(false);
    }
  };

  const handleSend = async (streamingBehavior?: StreamingBehavior) => {
    const text = promptText.trim();
    if (!text && attachments.length === 0) return;

    const isPlanWithTask = /^\/plan\s+\S/i.test(text);
    if (text.startsWith("/") && !text.startsWith("/skill:") && !isPlanWithTask && attachments.length === 0) {
      setPromptText("");
      const res = await window.euler.runSlashCommand(text);
      if (!res.ok && res.error) {
        showToast("error", res.error);
      } else if (res.output) {
        showToast("info", res.output);
      }
      return;
    }

    const toSendAttachments = attachments;
    const activeSid = state?.activeSessionId ?? null;
    const shouldOptimistic =
      Boolean(activeSid) &&
      !state?.isStreaming &&
      (!text.startsWith("/") || text.startsWith("/skill:") || isPlanWithTask);

    const previewText = (() => {
      const slashSkill = /^\/skill:([\w-]+)(?=\s|$)/.exec(text);
      if (!slashSkill) return text;
      const canonical = state?.skills.find(
        (s) => s.name.toLowerCase() === slashSkill[1].toLowerCase(),
      )?.name;
      if (!canonical) return text;
      const rest = text.slice(slashSkill[0].length).trimStart();
      return rest ? `$${canonical} ${rest}` : `$${canonical}`;
    })();

    const optimisticId = shouldOptimistic
      ? `${OPTIMISTIC_USER_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      : null;

    setPromptText("");
    setAttachments([]);
    stickToBottomRef.current = true;

    if (optimisticId && activeSid) {
      const optimisticMessage: ChatMessage = {
        id: optimisticId,
        role: "user",
        timestamp: Date.now(),
        text: previewText,
        attachments: toSendAttachments.length > 0 ? toSendAttachments : undefined,
      };
      setPendingDispatchSessionId(activeSid);
      setState((prev) =>
        prev && prev.activeSessionId === activeSid
          ? { ...prev, messages: [...prev.messages, optimisticMessage] }
          : prev,
      );
    }

    const rollbackOptimistic = (restoreDraft: boolean) => {
      if (optimisticId) {
        setState((prev) =>
          prev ? { ...prev, messages: prev.messages.filter((m) => m.id !== optimisticId) } : prev,
        );
      }
      setPendingDispatchSessionId((curr) => (curr === activeSid ? null : curr));
      if (restoreDraft) {
        setPromptText((curr) => (curr ? curr : text));
        setAttachments((curr) => (curr.length > 0 ? curr : toSendAttachments));
      }
    };

    try {
      const res = await window.euler.sendPrompt({
        text,
        attachments: toSendAttachments,
        streamingBehavior,
      });
      if (!res.ok) {
        rollbackOptimistic(true);
        if (res.error) showToast("error", res.error);
      } else if (res.queued === "steer") {
        rollbackOptimistic(false);
        showToast("info", "已发送引导指令，将在当前步骤完成后立即生效。");
      } else if (res.queued === "followUp") {
        rollbackOptimistic(false);
        showToast("info", "已加入排队队列，将在本轮任务完成后自动执行。");
      } else if (res.handled) {
        rollbackOptimistic(false);
      }
    } catch (err) {
      rollbackOptimistic(true);
      showToast("error", err instanceof Error ? err.message : "发送消息失败。");
    }
  };

  const handleResolveApproval = async (requestId: string, decision: PermissionDecision) => {
    setPendingApprovals((prev) => prev.filter((r) => r.requestId !== requestId));
    await window.euler.resolveApproval(requestId, decision);
  };

  const handleResolveQuestion = async (requestId: string, submission: UserQuestionSubmission) => {
    setPendingQuestions((prev) => prev.filter((q) => q.requestId !== requestId));
    await window.euler.resolveQuestion(requestId, submission);
  };

  const handleExecutePlan = async (planId: string) => {
    if (executingPlan) return;
    setExecutingPlan(true);
    try {
      const res = await window.euler.executePlan(planId);
      if (!res.ok) {
        showToast("error", res.error || "启动计划执行失败。");
      } else {
        setPendingPlan(null);
        const modeLabel = res.permissionMode === "full" ? "完全权限" : "常规";
        showToast("info", `已切换至「${modeLabel}」模式并开始按计划执行。`);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "启动计划执行失败。");
    } finally {
      setExecutingPlan(false);
    }
  };

  const handleDismissPlan = async (planId: string, exitPlanMode: boolean) => {
    await window.euler.dismissPlan(planId, exitPlanMode);
    setPendingPlan(null);
    if (exitPlanMode) {
      showToast("info", "已退出 Plan 规划模式并恢复原权限设置。");
    }
  };

  const handleToggleExpertMode = useCallback(
    async (enabled: boolean) => {
      try {
        const wasEnabled = prevExpertEnabledRef.current;
        prevExpertEnabledRef.current = enabled;
        if (!wasEnabled && enabled) {
          setExpertEntranceTick((t) => t + 1);
        }
        setState((prev) =>
          prev
            ? {
                ...prev,
                expertMode: { ...prev.expertMode, enabled },
              }
            : prev,
        );
        const next = await window.euler.setExpertModeEnabled(enabled);
        document.documentElement.dataset.reducedMotion = next.reducedMotion ? "true" : "false";
        setState((prev) => (prev ? { ...prev, expertMode: next } : prev));
      } catch (err) {
        showToast("error", err instanceof Error ? err.message : "切换专家模式失败。");
      }
    },
    [showToast],
  );

  const handleExecuteExpertRun = useCallback(
    async (runId: string) => {
      const res = await window.euler.executeExpertRun(runId);
      if (!res.ok) showToast("error", res.error || "启动专家编排失败。");
    },
    [showToast],
  );

  const handleCancelExpertRun = useCallback(
    async (runId: string) => {
      const res = await window.euler.cancelExpertRun(runId);
      if (!res.ok) showToast("error", res.error || "中止专家编排失败。");
      else showToast("info", "已中止专家编排。");
    },
    [showToast],
  );

  const handleDismissExpertRun = useCallback(async (runId: string) => {
    await window.euler.dismissExpertRun(runId);
    setExpertRuns((prev) => prev.filter((r) => r.runId !== runId));
  }, []);

  const handleToggleExpertPathTier = useCallback(
    async (runId: string, pathId: string, tier: ExpertTier) => {
      const res = await window.euler.updateExpertPlanPathTier(runId, pathId, tier);
      if (!res.ok) {
        showToast("error", res.error || "切换路径模型失败。");
      } else if (res.run) {
        setExpertRuns((prev) => prev.map((r) => (r.runId === res.run!.runId ? res.run! : r)));
      }
    },
    [showToast],
  );

  const handleRetryExpertTask = useCallback(
    async (runId: string, taskId: string, escalateToExpert = false) => {
      const res = await window.euler.retryExpertTask(runId, taskId, escalateToExpert);
      if (!res.ok) showToast("error", res.error || "重试节点失败。");
      else showToast("info", escalateToExpert ? "已升配专家模型重试该节点。" : "已开始重试该节点。");
    },
    [showToast],
  );

  const windowControls = (
    <WindowControls
      isMaximized={isMaximized}
      onMinimize={() => void window.euler.windowMinimize()}
      onToggleMaximize={() =>
        void window.euler.windowToggleMaximize().then((max) => setIsMaximized(max))
      }
      onClose={() => void window.euler.windowClose()}
    />
  );

  // Segment assistant workflow + final report turns by `isFinalReport` so async subagent mailbox
  // follow-ups form separate, complete report segments without swallowing earlier final reports.
  const timelineItems = useMemo(() => {
    const msgs = state?.messages ?? [];
    const items: Array<
      | { kind: "single"; message: ChatMessage }
      | { kind: "assistant_turn"; id: string; messages: ChatMessage[] }
    > = [];
    let openTurn: { kind: "assistant_turn"; id: string; messages: ChatMessage[] } | null = null;

    for (const msg of msgs) {
      const isTurnPart =
        msg.role === "assistant" || (msg.role === "system" && Boolean(msg.subagentMailbox));
      if (isTurnPart) {
        if (!openTurn) {
          openTurn = { kind: "assistant_turn", id: msg.id, messages: [msg] };
          items.push(openTurn);
        } else {
          openTurn.messages.push(msg);
        }
        if (msg.role === "assistant" && msg.isFinalReport && !msg.isStreaming) {
          openTurn = null;
        }
      } else {
        openTurn = null;
        items.push({ kind: "single", message: msg });
      }
    }
    return items;
  }, [state?.messages]);

  if (bootError) {
    return (
      <div className="flex h-full w-full flex-col bg-[var(--bg-canvas)]">
        <div className="pi-drag-region flex h-[44px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] pl-4 pr-0">
          <div className="flex items-center gap-2">
            <EulerLogo size={20} />
            <span className="text-[14px] font-semibold text-[var(--text-primary)]">Euler</span>
          </div>
          {windowControls}
        </div>
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="max-w-md rounded-[12px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
            <div className="flex items-center gap-2 text-[var(--status-err)] font-semibold mb-2">
              <AlertCircle className="h-5 w-5" />
              Euler 初始化失败
            </div>
            <p className="m-0 text-[13px] text-[var(--text-secondary)] font-mono-code whitespace-pre-wrap">
              {bootError}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="flex h-full w-full flex-col bg-[var(--bg-canvas)]">
        <div className="pi-drag-region flex h-[44px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] pl-4 pr-0">
          <div className="flex items-center gap-2">
            <EulerLogo size={20} />
            <span className="text-[14px] font-semibold text-[var(--text-primary)]">Euler</span>
          </div>
          {windowControls}
        </div>
        <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--text-muted)]">
          正在启动 Euler 运行时…
        </div>
      </div>
    );
  }

  if (onboardingStep !== null) {
    return (
      <OnboardingWizard
        theme={state.theme}
        piVersion={state.piVersion}
        initialStep={onboardingStep}
        models={state.models}
        activeModel={state.activeModel}
        defaultContextWindow={state.contextWindow.contextWindow || 524288}
        onRefreshBootstrap={async () => {
          const boot = await window.euler.bootstrap();
          hydrateBootstrap(boot);
        }}
        onSelectDefaultModel={async (provider, id) => {
          const res = await window.euler.setModel(provider, id);
          setState((prev) =>
            prev
              ? { ...prev, activeModel: res.activeModel, contextWindow: res.contextWindow }
              : prev,
          );
          await window.euler.updateSettings({ defaultProvider: provider, defaultModel: id });
        }}
        onFinish={async () => {
          await window.euler.completeOnboarding();
          const boot = await window.euler.bootstrap();
          hydrateBootstrap(boot);
          setOnboardingStep(null);
          setActiveView("chat");
        }}
        windowControls={windowControls}
      />
    );
  }

  const activeWsObj = state.workspaces.find(
    (w) => w.path.toLowerCase() === state.activeWorkspace.toLowerCase(),
  );
  const projectName = activeWsObj?.name || state.activeWorkspace;
  const activeSessionObj = state.sessions.find((s) => s.filePath === state.activeSessionFile);
  const sessionTitle = activeSessionObj?.name || activeSessionObj?.firstMessage || "新会话";
  const expertModeConfig: ExpertModeConfig = state.expertMode ?? {
    enabled: false,
    lightRoute: null,
    expertRoute: null,
    maxRejections: 2,
    autoEscalateSuffix: true,
    maxConcurrentPaths: 3,
    gitWorktreeIsolation: true,
    autoCleanupWorktrees: true,
    verificationMode: "command_and_review",
    reducedMotion: false,
  };
  const expertModeEnabled = Boolean(expertModeConfig.enabled);

  return (
    <MediaActionsContext.Provider value={mediaActions}>
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* LEFT SIDEBAR (Expanded OR 56px Enterprise Mini Icon Rail) */}
      <div
        style={{
          width: sidebarCollapsed ? 56 : leftWidth,
          transition: "width 180ms var(--ease-out)",
        }}
        className="shrink-0 h-full overflow-hidden"
      >
        <Sidebar
          workspaces={state.workspaces}
          activeWorkspace={state.activeWorkspace}
          sessions={state.sessions}
          activeSessionFile={switchingSessionFile ?? state.activeSessionFile}
          switchingSessionFile={switchingSessionFile}
          activeView={activeView}
          theme={state.theme}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          expertModeEnabled={expertModeEnabled}
          onToggleExpertMode={handleToggleExpertMode}
          onAddWorkspace={async () => {
                const res = await window.euler.addWorkspace();
                if (res) {
                  const boot = await window.euler.selectWorkspace(res.activeWorkspace);
                  hydrateBootstrap(boot);
                  setActiveView("chat");
                }
              }}
              onSelectWorkspace={async (ws) => {
                setActiveView("chat");
                const reqId = ++switchReqIdRef.current;
                try {
                  const boot = await window.euler.selectWorkspace(ws);
                  if (reqId === switchReqIdRef.current) {
                    hydrateBootstrap(boot);
                  }
                } catch (err) {
                  if (reqId === switchReqIdRef.current) {
                    showToast("error", err instanceof Error ? err.message : "切换项目失败。");
                  }
                }
              }}
              onRemoveWorkspace={async (ws) => {
                const next = await window.euler.removeWorkspace(ws);
                setState((prev) => (prev ? { ...prev, workspaces: next } : prev));
              }}
              onNewSession={async (ws) => {
                setActiveView("chat");
                setSwitchingSessionFile(null);
                const reqId = ++switchReqIdRef.current;
                try {
                  const boot = await window.euler.newSession(ws);
                  if (reqId === switchReqIdRef.current) {
                    hydrateBootstrap(boot);
                  }
                } catch (err) {
                  if (reqId === switchReqIdRef.current) {
                    showToast("error", err instanceof Error ? err.message : "新建会话失败。");
                  }
                }
              }}
              onSelectSession={async (file) => {
                setActiveView("chat");
                if (file === state.activeSessionFile && !switchingSessionFile) return;
                setSwitchingSessionFile(file);
                const reqId = ++switchReqIdRef.current;
                try {
                  const boot = await window.euler.switchSession(file);
                  if (reqId === switchReqIdRef.current) {
                    hydrateBootstrap(boot);
                  }
                } catch (err) {
                  if (reqId === switchReqIdRef.current) {
                    setSwitchingSessionFile(null);
                    showToast("error", err instanceof Error ? err.message : "切换会话失败。");
                  }
                }
              }}
              onRenameSession={async (file, name) => {
                const next = await window.euler.renameSession(file, name);
                setState((prev) => (prev ? { ...prev, sessions: next } : prev));
              }}
              onRequestDeleteSession={(session) => setDeleteTarget(session)}
              onTogglePinSession={async (sessionId) => {
                const next = await window.euler.togglePinSession(sessionId);
                setState((prev) => (prev ? { ...prev, sessions: next } : prev));
              }}
              onReorderSessions={async (workspacePath, orderedIds) => {
                const next = await window.euler.reorderSessions(workspacePath, orderedIds);
                setState((prev) => (prev ? { ...prev, sessions: next } : prev));
              }}
              onForkSession={async (file) => {
                try {
                  const boot = await window.euler.forkSessionFile(file);
                  hydrateBootstrap(boot);
                  setActiveView("chat");
                  showToast("info", "已创建分支副本会话。");
                } catch (err) {
                  showToast("error", err instanceof Error ? err.message : "创建分支副本失败。");
                }
              }}
              onMoveSessionToWorkspace={async (file, targetWorkspacePath, insertBeforeSessionId) => {
                try {
                  const boot = await window.euler.moveSessionToWorkspace(
                    file,
                    targetWorkspacePath,
                    insertBeforeSessionId,
                  );
                  hydrateBootstrap(boot);
                  showToast("info", "已将会话移动到目标项目。");
                } catch (err) {
                  showToast("error", err instanceof Error ? err.message : "移动会话失败。");
                }
              }}
              onOpenSettings={(tab = "models") => {
                setSettingsTab(tab);
                setActiveView("settings");
              }}
          onToggleTheme={async () => {
            const nextTheme: ThemeMode = state.theme === "light" ? "dark" : "light";
            document.documentElement.dataset.theme = nextTheme;
            setState((prev) => (prev ? { ...prev, theme: nextTheme } : prev));
            await window.euler.updateSettings({ theme: nextTheme });
          }}
        />
      </div>
      {!sidebarCollapsed && (
        <div
          onMouseDown={(e) => startResize("left", e.clientX)}
          className="w-1 shrink-0 cursor-col-resize hover:bg-[var(--accent)] opacity-0 hover:opacity-40"
          style={{ transition: "opacity 150ms var(--ease-out)" }}
        />
      )}

      {/* MAIN AREA: either Settings full view OR Center Chat + Right Workbench */}
      {activeView === "settings" ? (
        <div className="min-w-0 flex-1 h-full overflow-hidden">
          <SettingsPage
            initialTab={settingsTab}
            models={state.models}
            skills={state.skills}
            sessions={state.sessions}
            activeSessionId={state.activeSessionId}
            memoryStatus={memoryStatus}
            onBack={() => setActiveView("chat")}
            onThemeChange={(theme) => {
              document.documentElement.dataset.theme = theme;
              setState((prev) => (prev ? { ...prev, theme } : prev));
            }}
            onPermissionModeChange={(mode) => {
              setState((prev) => (prev ? { ...prev, permissionMode: mode } : prev));
              void window.euler.setPermissionMode(mode);
            }}
            onStreamingBehaviorChange={(behavior) => {
              setState((prev) => (prev ? { ...prev, defaultStreamingBehavior: behavior } : prev));
            }}
            onExpertModeChange={(nextCfg) => {
              document.documentElement.dataset.reducedMotion = nextCfg.reducedMotion ? "true" : "false";
              const wasEnabled = prevExpertEnabledRef.current;
              prevExpertEnabledRef.current = nextCfg.enabled;
              if (wasEnabled === false && nextCfg.enabled) {
                setExpertEntranceTick((t) => t + 1);
              }
              setState((prev) => (prev ? { ...prev, expertMode: nextCfg } : prev));
            }}
            onRefreshBootstrap={async () => {
              const boot = await window.euler.bootstrap();
              hydrateBootstrap(boot);
            }}
            onReloadComplete={async () => {
              const boot = await window.euler.reloadPiResources();
              hydrateBootstrap(boot);
            }}
            onRunDoctor={async () => {
              const res = await window.euler.runSlashCommand("/agent-doctor");
              return res.output || res.error || "环境检查已完成。";
            }}
            onOpenOnboarding={(step = 1) => setOnboardingStep(step)}
            windowControls={windowControls}
          />
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 h-full overflow-hidden">
          {/* CENTER CONVERSATION PANE */}
          <main className="flex min-w-[420px] flex-1 flex-col h-full overflow-hidden bg-[var(--bg-canvas)]">
            {/* Compact Top Bar (Frameless Drag Region) */}
            <header
              className={`pi-drag-region flex h-[44px] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] pl-4 ${
                rightOpen ? "pr-4" : "pr-0"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  data-testid="sidebar-collapse-toggle"
                  onClick={() => setSidebarCollapsed((v) => !v)}
                  title={sidebarCollapsed ? "展开左侧栏" : "收起侧边栏"}
                  className="pi-no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <PanelLeft className="h-4 w-4" />
                </button>
                <span className="text-[14px] font-medium text-[var(--text-primary)] truncate">
                  {sessionTitle}
                </span>
                {expertModeEnabled && (
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsTab("expert");
                      setActiveView("settings");
                    }}
                    title="点击配置专家模式路由与参数"
                    className="pi-no-drag hidden sm:inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--accent)]/25 bg-[var(--accent-soft)] px-2 py-[1px] text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent)]/15"
                  >
                    <Sparkles className="h-3 w-3" />
                    Expert
                  </button>
                )}
                {activeWsObj?.gitBranch && (
                  <span className="hidden sm:inline-flex items-center gap-1 font-mono-code text-[12px] text-[var(--text-muted)] shrink-0">
                    <GitBranch className="h-3 w-3" />
                    {activeWsObj.gitBranch}
                  </span>
                )}
              </div>

              <div className="pi-no-drag flex h-full items-center gap-2 shrink-0">
                {subagentList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const target =
                        selectedSubagentId ??
                        subagentList.find((s) => s.record.status === "running")?.record.id ??
                        subagentList[0].record.id;
                      openSubagentPreview(target);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    style={{ transition: "background-color 150ms var(--ease-out)" }}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        runningSubagentsCount > 0
                          ? "bg-[var(--status-warn)] pi-status-pulse"
                          : "bg-[var(--status-ok)]"
                      }`}
                    />
                    <Cpu className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span className="tabular-nums">
                      子代理 {runningSubagentsCount}/{subagentList.length}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setRightOpen((v) => !v)}
                  title={rightOpen ? "收起右侧工作台" : "展开右侧工作台"}
                  className={`flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${
                    rightOpen ? "" : "mr-1"
                  }`}
                >
                  <PanelRight className="h-4 w-4" />
                </button>

                {!rightOpen && (
                  <div className="flex h-full items-stretch border-l border-[var(--border-subtle)]">
                    {windowControls}
                  </div>
                )}
              </div>
            </header>

            {/* Chat Message Stream + Left Quick-Jump Navigation Rail */}
            <div className="relative flex flex-1 min-h-0 overflow-hidden">
              {state.messages.length > 0 && turnNavState.turns.length >= 2 && (
                <TurnNavigatorRail
                  turns={turnNavState.turns}
                  activeGroupIndex={turnNavState.activeIndex}
                  onJumpToTurn={handleJumpToTurn}
                />
              )}

              <div
                ref={chatScrollRef}
                className="flex flex-1 flex-col overflow-y-auto pl-9 pr-4 py-6"
              >
                {state.messages.length === 0 &&
                pendingQuestions.length === 0 &&
                !pendingPlan &&
                expertRuns.length === 0 ? (
                  expertModeEnabled ? (
                    <div
                      data-testid="expert-empty-hero"
                      className="relative flex flex-1 flex-col items-center justify-center px-6 text-center select-none overflow-hidden"
                    >
                      {/* Restrained ambient silk-aurora halo matching Welcome palette */}
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute left-1/2 top-1/2 h-[340px] w-[540px] -translate-x-1/2 -translate-y-1/2 rounded-full"
                        style={{
                          background:
                            state.theme === "dark"
                              ? "radial-gradient(ellipse at center, rgba(56,189,248,0.14) 0%, rgba(99,102,241,0.12) 45%, rgba(15,17,22,0) 74%)"
                              : "radial-gradient(ellipse at center, rgba(96,165,250,0.16) 0%, rgba(129,140,248,0.12) 45%, rgba(255,255,255,0) 74%)",
                          filter: "blur(42px)",
                        }}
                      />

                      <div className="relative mb-4 rounded-[16px] p-[2px]" style={{
                        background:
                          state.theme === "dark"
                            ? "linear-gradient(135deg, rgba(56,189,248,0.55), rgba(129,140,248,0.55), rgba(167,139,250,0.45))"
                            : "linear-gradient(135deg, rgba(56,189,248,0.6), rgba(99,102,241,0.5), rgba(167,139,250,0.45))",
                        boxShadow:
                          state.theme === "dark"
                            ? "0 10px 28px -6px rgba(56,189,248,0.28)"
                            : "0 10px 26px -6px rgba(59,130,246,0.22)",
                      }}>
                        <EulerLogo size={44} className="block rounded-[14px]" />
                      </div>

                      <div className="relative mb-2.5 inline-flex items-center gap-1.5 rounded-full border border-[var(--accent)]/25 bg-[var(--accent-soft)] px-3 py-0.5 text-[11.5px] font-medium text-[var(--accent)]">
                        <Sparkles className="h-3 w-3" />
                        <span>Expert Mode · {projectName}</span>
                      </div>

                      <h1 className="relative m-0 text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">
                        化繁为简，一次交付
                      </h1>

                      <p className="relative mt-2 mb-0 flex flex-wrap items-center justify-center gap-1.5 text-[12.5px] text-[var(--text-muted)]">
                        <span>调研规划</span>
                        <span className="text-[var(--text-faint)]">→</span>
                        <span>路径并行</span>
                        <span className="text-[var(--text-faint)]">→</span>
                        <span>独立验收</span>
                        <span className="text-[var(--text-faint)]">→</span>
                        <span>汇总交付</span>
                      </p>

                      <EulerIdentityFormula
                        piVersion={state.piVersion}
                        className="relative mt-4 opacity-75 hover:opacity-100 transition-opacity duration-150"
                      />
                    </div>
                  ) : (
                    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center select-none">
                      <EulerLogo size={42} className="mb-4 shadow-[0_8px_22px_rgba(15,23,42,0.12)]" />
                      <h1 className="m-0 text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
                        我们要在 {projectName} 中做什么？
                      </h1>
                      <EulerIdentityFormula piVersion={state.piVersion} className="mt-3 opacity-75 hover:opacity-100 transition-opacity duration-150" />
                    </div>
                  )
                ) : (
                  <VirtualizedChatStream
                    ref={chatStreamRef}
                    sessionId={state.activeSessionId}
                    timelineItems={timelineItems}
                    skills={state.skills}
                    subagentsById={subagentsById}
                    activeWorkspace={state.activeWorkspace}
                    isStreaming={state.isStreaming}
                    onOpenSubagent={openSubagentPreview}
                    onStopSubagent={handleStopSubagentKeepWorktree}
                    onRequestRevert={handleRequestRevert}
                    onOpenImageLightbox={handleOpenLightbox}
                    onRevealSessionFile={handleRevealSessionFile}
                    onTurnNavChange={handleTurnNavChange}
                    scrollContainerRef={chatScrollRef}
                    stickToBottomRef={stickToBottomRef}
                    footerSlot={
                      <>
                        {/* Immediate sending / waiting-for-first-token feedback */}
                        {(() => {
                          const isDispatchingHere =
                            pendingDispatchSessionId !== null && pendingDispatchSessionId === state.activeSessionId;
                          const lastItem = timelineItems[timelineItems.length - 1];
                          const lastTurnHasVisibleContent =
                            lastItem?.kind === "assistant_turn" &&
                            lastItem.messages.some(
                              (m) =>
                                (m.blocks &&
                                  m.blocks.some((b) =>
                                    b.kind === "text" || b.kind === "thinking" ? b.text.length > 0 : true,
                                  )) ||
                                Boolean(m.errorMessage),
                            );
                          if (!(isDispatchingHere || state.isStreaming) || lastTurnHasVisibleContent) {
                            return null;
                          }
                          return (
                            <div
                              data-testid="pending-response-indicator"
                              className="flex items-center gap-2 text-[13px] text-[var(--text-muted)] select-none"
                            >
                              <span className="h-2 w-2 rounded-full bg-[var(--accent)] pi-status-pulse" />
                              <span>{isDispatchingHere ? "正在发送…" : "正在等待模型响应…"}</span>
                            </div>
                          );
                        })()}

                        {/* Pending Permission Approval Cards (常规 mode) */}
                        {pendingApprovals.map((req) => (
                          <PermissionApprovalCard
                            key={req.requestId}
                            request={req}
                            onResolve={(id, dec) => void handleResolveApproval(id, dec)}
                          />
                        ))}

                        {/* Pending Interactive User Question Cards (desktop main agent only) */}
                        {pendingQuestions.map((req) => (
                          <UserQuestionCard
                            key={req.requestId}
                            request={req}
                            onSubmit={(id, sub) => void handleResolveQuestion(id, sub)}
                          />
                        ))}

                        {/* Pending Plan Confirmation Card (/plan mode) */}
                        {pendingPlan && pendingPlan.status === "pending" && (
                          <PlanApprovalCard
                            plan={pendingPlan}
                            isStreaming={state.isStreaming}
                            executing={executingPlan}
                            baseCwd={state.activeWorkspace}
                            onExecute={(id) => void handleExecutePlan(id)}
                            onPreviewFile={(filePath) => void handleOpenFileLink(filePath)}
                            onRequestRevision={() => {
                              composerInputRef.current?.focus();
                              showToast("info", "请在下方输入框中说明需要调整的计划细节，继续在 Plan 模式修改。");
                            }}
                            onDismiss={(id, exitPlan) => void handleDismissPlan(id, exitPlan)}
                          />
                        )}

                        {/* Expert Mode Interactive DAG Orchestration Cards */}
                        {expertRuns.map((run) => (
                          <ExpertDagCard
                            key={run.runId}
                            run={run}
                            theme={state.theme}
                            isBusy={state.isStreaming}
                            onExecute={handleExecuteExpertRun}
                            onCancel={handleCancelExpertRun}
                            onDismiss={handleDismissExpertRun}
                            onTogglePathTier={handleToggleExpertPathTier}
                            onRetryTask={handleRetryExpertTask}
                            onOpenSubagent={openSubagentPreview}
                            onPreviewFile={(filePath) => void handleOpenFileLink(filePath)}
                            onRequestRevision={() => {
                              composerInputRef.current?.focus();
                              showToast("info", "请在下方输入框中补充需要调整的方案细节，我将重新生成计划。");
                            }}
                          />
                        ))}
                      </>
                    }
                  />
                )}
              </div>
            </div>

            {/* Bottom Composer */}
            <Composer
              inputRef={composerInputRef}
              value={promptText}
              onChange={setPromptText}
              attachments={attachments}
              onPickAttachments={async () => {
                const picked = await window.euler.pickAttachments();
                if (picked.length > 0) {
                  setAttachments((prev) => [...prev, ...picked]);
                }
              }}
              onAttachPaths={async (paths) => {
                try {
                  const picked = await window.euler.attachPaths(paths);
                  if (picked.length > 0) {
                    setAttachments((prev) => [...prev, ...picked]);
                  }
                } catch (err) {
                  showToast("error", err instanceof Error ? err.message : "添加附件失败。");
                }
              }}
              onAddAttachments={(items) => {
                if (items.length > 0) {
                  setAttachments((prev) => [...prev, ...items]);
                }
              }}
              onRemoveAttachment={(id) =>
                setAttachments((prev) => prev.filter((a) => a.id !== id))
              }
              onSend={handleSend}
              onAbort={() => window.euler.abortTurn()}
              onTriggerQuickCommand={async (cmd) => {
                const res = await window.euler.runSlashCommand(cmd);
                if (!res.ok && res.error) showToast("error", res.error);
                else if (res.output) showToast("info", res.output);
              }}
              isStreaming={state.isStreaming}
              defaultStreamingBehavior={state.defaultStreamingBehavior ?? "steer"}
              queuedMessages={state.queuedMessages}
              onClearQueue={() => window.euler.clearMessageQueue()}
              models={state.models}
              activeModel={state.activeModel}
              thinkingLevel={state.thinkingLevel}
              onSelectModel={async (provider, id) => {
                const res = await window.euler.setModel(provider, id);
                setState((prev) =>
                  prev
                    ? { ...prev, activeModel: res.activeModel, contextWindow: res.contextWindow }
                    : prev,
                );
              }}
              onSelectThinkingLevel={async (lvl: ThinkingLevel) => {
                const actual = await window.euler.setThinkingLevel(lvl);
                setState((prev) => (prev ? { ...prev, thinkingLevel: actual } : prev));
              }}
              contextWindow={state.contextWindow}
              onRefreshContext={async () => {
                const cw = await window.euler.refreshContext();
                setState((prev) => (prev ? { ...prev, contextWindow: cw } : prev));
              }}
              onCompactNow={async () => {
                const res = await window.euler.compactNow();
                if (!res.ok) showToast("error", res.error || "上下文压缩失败。");
                else showToast("info", "上下文已完成压缩。");
              }}
              permissionMode={state.permissionMode}
              planReturnMode={state.planReturnMode}
              expertModeEnabled={expertModeEnabled}
              onSelectPermissionMode={async (mode: PermissionMode) => {
                const actual = await window.euler.setPermissionMode(mode);
                setState((prev) =>
                  prev
                    ? {
                        ...prev,
                        permissionMode: actual,
                        ...(actual !== "plan" ? { planReturnMode: actual } : {}),
                      }
                    : prev,
                );
              }}
              skills={state.skills}
              commands={state.commands}
            />
          </main>

          {/* RIGHT WORKBENCH PANE */}
          {rightOpen && (
            <>
              <div
                onMouseDown={(e) => startResize("right", e.clientX)}
                className="w-1 shrink-0 cursor-col-resize hover:bg-[var(--accent)] opacity-0 hover:opacity-40"
                style={{ transition: "opacity 150ms var(--ease-out)" }}
              />
              <div style={{ width: rightWidth }} className="shrink-0 min-w-0 h-full overflow-hidden flex">
                <RightWorkbench
                  activeTab={workbenchTab}
                  onTabChange={setWorkbenchTab}
                  activeWorkspace={state.activeWorkspace}
                  activeSessionId={state.activeSessionId}
                  refreshTick={refreshTick}
                  subagents={subagentList}
                  selectedSubagentId={selectedSubagentId}
                  onSelectSubagent={setSelectedSubagentId}
                  onStopSubagent={handleStopSubagent}
                  onSendToSubagent={handleSendToSubagent}
                  defaultContextWindow={state.contextWindow.effectiveLimit}
                  filePreviewRequest={filePreviewRequest}
                  onInsertPathReference={(relPath) => {
                    setPromptText((prev) => `${prev ? `${prev} ` : ""}@${relPath} `);
                  }}
                  onClose={() => setRightOpen(false)}
                  windowControls={windowControls}
                />
              </div>
            </>
          )}
        </div>
      )}

      {/* Revert Turn Confirmation Modal */}
      {revertTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !reverting) setRevertTarget(null);
          }}
        >
          <div
            data-testid="revert-confirm-modal"
            className="w-full max-w-[460px] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                <Undo2 className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  确定要恢复到此处？
                </h2>
                <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--text-secondary)]">
                  文件更改也会同步回退。
                </p>
              </div>
            </div>

            {/* File Rollback Preview List */}
            <div className="mt-3.5">
              {revertPreviewLoading ? (
                <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-3 py-2.5 text-[12px] text-[var(--text-muted)]">
                  正在扫描待回退的文件变更…
                </div>
              ) : revertPreview && revertPreview.hasCheckpoint ? (
                revertPreview.toRestore.length === 0 && revertPreview.toDelete.length === 0 ? (
                  <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-3 py-2 text-[12px] text-[var(--text-muted)]">
                    本地工作区暂无需要回退的文件变动。
                  </div>
                ) : (
                  <div className="max-h-52 overflow-y-auto rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] divide-y divide-[var(--border-subtle)] text-[12px]">
                    {revertPreview.toRestore.length > 0 && (
                      <div className="p-2.5 space-y-1">
                        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                          <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                          <span>将恢复 ({revertPreview.toRestore.length})</span>
                        </div>
                        <div className="space-y-0.5 pl-3.5 font-mono-code text-[11.5px] text-[var(--text-secondary)]">
                          {revertPreview.toRestore.slice(0, 20).map((f) => (
                            <div key={`restore-${f}`} className="truncate" title={f}>
                              {f}
                            </div>
                          ))}
                          {revertPreview.toRestore.length > 20 && (
                            <div className="text-[var(--text-faint)]">
                              … 其余 {revertPreview.toRestore.length - 20} 个文件
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {revertPreview.toDelete.length > 0 && (
                      <div className="p-2.5 space-y-1">
                        <div className="flex items-center gap-1.5 font-medium text-[var(--status-err)]">
                          <span className="h-2 w-2 rounded-full bg-[var(--status-err)]" />
                          <span>将删除新增文件 ({revertPreview.toDelete.length})</span>
                        </div>
                        <div className="space-y-0.5 pl-3.5 font-mono-code text-[11.5px] text-[var(--status-err)]/90">
                          {revertPreview.toDelete.slice(0, 20).map((f) => (
                            <div key={`del-${f}`} className="truncate" title={f}>
                              {f}
                            </div>
                          ))}
                          {revertPreview.toDelete.length > 20 && (
                            <div className="text-[var(--text-faint)]">
                              … 其余 {revertPreview.toDelete.length - 20} 个文件
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )
              ) : null}

              {revertPreview && revertPreview.skippedLarge.length > 0 && (
                <div className="mt-2 rounded-[8px] bg-[var(--bg-subtle)]/70 px-3 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                  已保留 {revertPreview.skippedLarge.length} 个超过 10 MB 的原有大文件（不会被删除）。
                </div>
              )}
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={reverting}
                onClick={() => setRevertTarget(null)}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={reverting}
                onClick={() => void handleConfirmRevert()}
                className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {reverting ? "正在回退…" : "确认撤回"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Session Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deleting) setDeleteTarget(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="确认删除会话"
            className="w-full max-w-[400px] rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-popover)] p-5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--status-err-soft)] text-[var(--status-err)]">
                <Trash2 className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  确定要删除该对话？
                </h2>
                <p className="mt-1.5 mb-0 text-[13.5px] leading-relaxed text-[var(--text-secondary)] break-words">
                  将永久删除「{deleteTarget.name || deleteTarget.firstMessage || "未命名对话"}」，删除后无法恢复。
                </p>
                {(deleteTarget.isRunning || (deleteTarget.runningSubagents ?? 0) > 0) && (
                  <p className="mt-2 mb-0 rounded-lg bg-[var(--status-warn-soft)] px-2.5 py-1.5 text-[12.5px] text-[var(--status-warn)]">
                    该会话正在后台运行中，确认删除将立即中止正在执行的任务。
                  </p>
                )}
              </div>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDeleteSession()}
                className="rounded-lg bg-[var(--status-err)] px-3.5 py-1.5 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {deleting ? "正在删除…" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen Image Lightbox Modal */}
      <ImageLightboxModal image={lightboxImage} onClose={() => setLightboxImage(null)} />

      {/* Expert Mode Entrance Aurora Sweep Transition */}
      <ExpertModeTransition
        triggerKey={expertEntranceTick}
        theme={state.theme}
        reducedMotion={expertModeConfig.reducedMotion}
      />

      {/* Subtle Corner Toast */}
      {toast && (
        <div
          className="fixed bottom-5 right-5 z-50 max-w-md rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-popover)] px-3.5 py-2.5 text-[13px] text-[var(--text-primary)] flex items-start gap-2.5"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <span
            className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
              toast.level === "error"
                ? "bg-[var(--status-err)]"
                : toast.level === "warning"
                  ? "bg-[var(--status-warn)]"
                  : "bg-[var(--accent)]"
            }`}
          />
          <div className="whitespace-pre-wrap break-words max-h-48 overflow-y-auto flex-1">
            {toast.message}
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
    </MediaActionsContext.Provider>
  );
}
