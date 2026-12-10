import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Eye,
  FileText,
  HelpCircle,
  PencilLine,
  Play,
  Send,
  X,
} from "lucide-react";
import type {
  ExecutionPermissionMode,
  PlanProposal,
  UserQuestionAnswer,
  UserQuestionRequest,
  UserQuestionSubmission,
} from "@shared/ipc";
import { MarkdownView } from "./MessageBlocks";

function modeText(mode: ExecutionPermissionMode): string {
  return mode === "full" ? "完全权限" : "常规";
}

interface QuestionDraft {
  selected: string[];
  useCustom: boolean;
  customText: string;
}

export function UserQuestionCard({
  request,
  onSubmit,
}: {
  request: UserQuestionRequest;
  onSubmit: (requestId: string, submission: UserQuestionSubmission) => void;
}) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>(() => {
    const init: Record<string, QuestionDraft> = {};
    for (const q of request.questions) {
      init[q.id] = { selected: [], useCustom: false, customText: "" };
    }
    return init;
  });
  const customInputRef = useRef<HTMLInputElement>(null);

  const questions = request.questions;
  const currentQ = questions[Math.min(activeIdx, Math.max(0, questions.length - 1))];
  const currentDraft = drafts[currentQ.id] ?? { selected: [], useCustom: false, customText: "" };

  const isAnswered = (qId: string): boolean => {
    const d = drafts[qId];
    if (!d) return false;
    return d.selected.length > 0 || (d.useCustom && d.customText.trim().length > 0);
  };

  const answeredCount = useMemo(
    () => questions.filter((q) => isAnswered(q.id)).length,
    [questions, drafts],
  );
  const allAnswered = answeredCount === questions.length;

  const updateCurrent = (updater: (prev: QuestionDraft) => QuestionDraft) => {
    setDrafts((prev) => ({
      ...prev,
      [currentQ.id]: updater(prev[currentQ.id] ?? { selected: [], useCustom: false, customText: "" }),
    }));
  };

  const toggleOption = (label: string) => {
    updateCurrent((prev) => {
      if (currentQ.multiSelect) {
        const exists = prev.selected.includes(label);
        return {
          ...prev,
          selected: exists ? prev.selected.filter((s) => s !== label) : [...prev.selected, label],
        };
      }
      const already = prev.selected.length === 1 && prev.selected[0] === label && !prev.useCustom;
      return {
        ...prev,
        selected: already ? [] : [label],
        useCustom: false,
      };
    });
  };

  const selectCustom = () => {
    updateCurrent((prev) => ({
      ...prev,
      selected: currentQ.multiSelect ? prev.selected : [],
      useCustom: true,
    }));
    requestAnimationFrame(() => customInputRef.current?.focus());
  };

  const handleSubmit = () => {
    if (!allAnswered) {
      const nextUnanswered = questions.findIndex((q) => !isAnswered(q.id));
      if (nextUnanswered >= 0) setActiveIdx(nextUnanswered);
      return;
    }
    const answers: UserQuestionAnswer[] = questions.map((q) => {
      const d = drafts[q.id] ?? { selected: [], useCustom: false, customText: "" };
      const customText = d.useCustom && d.customText.trim() ? d.customText.trim() : undefined;
      return {
        id: q.id,
        question: q.question,
        selected: d.selected,
        ...(customText ? { customText } : {}),
      };
    });
    onSubmit(request.requestId, { cancelled: false, answers });
  };

  const handleCancel = () => {
    onSubmit(request.requestId, { cancelled: true, answers: [] });
  };

  // Optional 1-9 quick select when user is not typing inside an input/textarea
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < currentQ.options.length) {
          e.preventDefault();
          toggleOption(currentQ.options[idx].label);
        } else if (idx === currentQ.options.length && currentQ.allowCustom) {
          e.preventDefault();
          selectCustom();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentQ, drafts]);

  return (
    <div
      data-testid="user-question-card"
      className="my-3 overflow-hidden rounded-[12px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-sm)" }}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <HelpCircle className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
            {request.title || "需要你确认以下问题"}
          </span>
          <span className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
            {currentQ.multiSelect ? "可多选" : "单选"}
          </span>
        </div>
        {questions.length > 1 && (
          <div className="text-[11.5px] text-[var(--text-faint)] tabular-nums">
            已答 {answeredCount}/{questions.length}
          </div>
        )}
      </div>

      {/* Multi-question Tab Bar */}
      {questions.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5">
          {questions.map((q, idx) => {
            const active = idx === activeIdx;
            const done = isAnswered(q.id);
            return (
              <button
                key={q.id}
                type="button"
                onClick={() => setActiveIdx(idx)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium shrink-0 ${
                  active
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-default)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] border border-transparent"
                }`}
              >
                {done ? (
                  <Check className="h-3 w-3 text-[var(--status-ok)]" />
                ) : (
                  <span className="text-[11px] tabular-nums text-[var(--text-faint)]">{idx + 1}</span>
                )}
                <span>{q.header || `问题 ${idx + 1}`}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Question Body */}
      <div className="px-4 py-3.5">
        <div className="mb-3 text-[14px] font-medium leading-snug text-[var(--text-primary)]">
          {questions.length > 1 ? `${activeIdx + 1}. ` : ""}
          {currentQ.question}
        </div>

        <div className="space-y-1.5">
          {currentQ.options.map((opt, idx) => {
            const selected = currentDraft.selected.includes(opt.label);
            return (
              <button
                key={`${currentQ.id}-opt-${idx}`}
                type="button"
                data-question-option={opt.label}
                onClick={() => toggleOption(opt.label)}
                className={`w-full flex items-start gap-2.5 rounded-lg border px-3 py-2 text-left ${
                  selected
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)] hover:bg-[var(--bg-subtle)]"
                }`}
                style={{ transition: "border-color 140ms var(--ease-out), background-color 140ms var(--ease-out)" }}
              >
                <span
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border text-[10px] ${
                    currentQ.multiSelect ? "rounded-[4px]" : "rounded-full"
                  } ${
                    selected
                      ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                      : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                  }`}
                >
                  {selected && (
                    currentQ.multiSelect ? (
                      <Check className="h-3 w-3" strokeWidth={2.5} />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-white" />
                    )
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      {opt.label}
                    </span>
                    {opt.recommended && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                        推荐
                      </span>
                    )}
                  </div>
                  {opt.description && (
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      {opt.description}
                    </div>
                  )}
                </div>
                <span className="mt-0.5 shrink-0 font-mono-code text-[11px] tabular-nums text-[var(--text-faint)]">
                  {idx + 1}
                </span>
              </button>
            );
          })}

          {currentQ.allowCustom && (
            <div
              className={`rounded-lg border px-3 py-2 ${
                currentDraft.useCustom
                  ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]"
              }`}
              style={{ transition: "border-color 140ms var(--ease-out), background-color 140ms var(--ease-out)" }}
            >
              <button
                type="button"
                onClick={selectCustom}
                className="flex w-full items-center gap-2.5 text-left"
              >
                <span
                  className={`flex h-4 w-4 shrink-0 items-center justify-center border ${
                    currentQ.multiSelect ? "rounded-[4px]" : "rounded-full"
                  } ${
                    currentDraft.useCustom
                      ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                      : "border-[var(--border-strong)] bg-[var(--bg-surface)]"
                  }`}
                >
                  {currentDraft.useCustom && (
                    currentQ.multiSelect ? (
                      <Check className="h-3 w-3" strokeWidth={2.5} />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-white" />
                    )
                  )}
                </span>
                <span className="text-[13px] font-medium text-[var(--text-primary)] flex-1">
                  其他（自定义输入）
                </span>
                <span className="shrink-0 font-mono-code text-[11px] tabular-nums text-[var(--text-faint)]">
                  {currentQ.options.length + 1}
                </span>
              </button>

              {currentDraft.useCustom && (
                <div className="mt-2 pl-6">
                  <input
                    ref={customInputRef}
                    type="text"
                    value={currentDraft.customText}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateCurrent((prev) => ({
                        ...prev,
                        useCustom: true,
                        customText: val,
                      }));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (activeIdx < questions.length - 1) {
                          setActiveIdx(activeIdx + 1);
                        } else if (allAnswered) {
                          handleSubmit();
                        }
                      }
                    }}
                    placeholder="输入你的偏好、约束或自定义方案…"
                    className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCancel}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
            <span>跳过 / 取消</span>
          </button>
          {questions.length > 1 && activeIdx > 0 && (
            <button
              type="button"
              onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>上一题</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {questions.length > 1 && activeIdx < questions.length - 1 && (
            <button
              type="button"
              onClick={() => setActiveIdx((i) => Math.min(questions.length - 1, i + 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <span>下一题</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            data-testid="submit-question-btn"
            disabled={!allAnswered}
            onClick={handleSubmit}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-[12.5px] font-medium ${
              allAnswered
                ? "bg-[var(--accent)] text-white hover:opacity-95"
                : "bg-[var(--bg-hover)] text-[var(--text-faint)] cursor-not-allowed"
            }`}
          >
            <Send className="h-3.5 w-3.5" />
            <span>{allAnswered ? "提交回答" : `还剩 ${questions.length - answeredCount} 题`}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function PlanApprovalCard({
  plan,
  isStreaming,
  executing,
  baseCwd,
  onExecute,
  onPreviewFile,
  onRequestRevision,
  onDismiss,
}: {
  plan: PlanProposal;
  isStreaming: boolean;
  executing: boolean;
  baseCwd?: string;
  onExecute: (planId: string) => void;
  onPreviewFile: (filePath: string) => void;
  onRequestRevision: () => void;
  onDismiss: (planId: string, exitPlanMode: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const targetLabel = modeText(plan.targetExecutionMode);

  return (
    <div
      data-testid="plan-approval-card"
      className="my-3 overflow-hidden rounded-[12px] border border-[var(--border-default)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-sm)" }}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <ClipboardList className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span className="text-[13px] font-semibold text-[var(--text-primary)]">
            实施计划已生成
          </span>
          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            等待确认执行
          </span>
        </div>

        <button
          type="button"
          onClick={() => onPreviewFile(plan.filePath)}
          title={`在右侧工作台打开完整计划文档：${plan.filePath}`}
          className="inline-flex max-w-[260px] items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          <FileText className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate font-mono-code">{plan.fileName}</span>
        </button>
      </div>

      {/* Body */}
      <div className="px-4 py-3">
        <div className="text-[15px] font-semibold text-[var(--text-primary)] leading-snug">
          {plan.title}
        </div>
        {plan.summary && (
          <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--text-secondary)]">
            {plan.summary}
          </p>
        )}

        <div className="mt-2.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>{expanded ? "收起计划正文" : "展开查看计划正文"}</span>
          </button>

          {expanded && (
            <div className="mt-2 max-h-[360px] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 text-[13px]">
              <MarkdownView content={plan.markdown} baseCwd={baseCwd} />
            </div>
          )}
        </div>
      </div>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5">
        <button
          type="button"
          disabled={executing}
          onClick={() => onDismiss(plan.planId, true)}
          className="mr-auto rounded-md px-2.5 py-1.5 text-[12.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          退出规划
        </button>
        <button
          type="button"
          disabled={executing}
          onClick={onRequestRevision}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <PencilLine className="h-3.5 w-3.5" />
          <span>修改计划</span>
        </button>
        <button
          type="button"
          onClick={() => onPreviewFile(plan.filePath)}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Eye className="h-3.5 w-3.5" />
          <span>右侧预览</span>
        </button>
        <button
          type="button"
          data-testid="execute-plan-btn"
          disabled={isStreaming || executing}
          onClick={() => onExecute(plan.planId)}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-[12.5px] font-medium ${
            isStreaming || executing
              ? "bg-[var(--bg-hover)] text-[var(--text-faint)] cursor-not-allowed"
              : "bg-[var(--accent)] text-white hover:opacity-95"
          }`}
        >
          <Play className="h-3.5 w-3.5 fill-current" />
          <span>{executing ? "正在切换并执行…" : `执行（${targetLabel}）`}</span>
        </button>
      </div>
    </div>
  );
}
