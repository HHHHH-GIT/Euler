import React, { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { SkillItem, SlashCommandItem } from "@shared/ipc";

type Category = "内置命令" | "技能" | "扩展命令";
const shortcuts: Record<string, string> = {
  plan: "进入规划模式",
  memory: "查看记忆状态",
  "memory sync": "整理记忆",
  compact: "压缩上下文",
  reload: "刷新扩展与技能",
  "agent-doctor": "环境自检",
  agents: "查看子代理",
  new: "新建对话",
  clear: "清空当前对话",
};

export function AddMenu({
  commands,
  skills,
  upload,
  choose,
  close,
}: {
  commands: SlashCommandItem[];
  skills: SkillItem[];
  upload: () => void;
  choose: (value: string, execute: boolean) => void;
  close: () => void;
}) {
  const [page, setPage] = useState<Category | null>(null);
  const [query, setQuery] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const builtin = commands.filter((c) => c.source === "builtin");
  const extra = commands.filter((c) => c.source === "extension" || c.source === "prompt");
  const groups: Category[] = ["内置命令", "技能"];
  if (extra.length) groups.push("扩展命令");
  const list =
    page === "技能"
      ? skills
      : page === "扩展命令"
        ? extra
        : [
            ...builtin,
            ...(builtin.some((c) => c.name === "memory")
              ? [{ name: "memory sync", description: "整理记忆" }]
              : []),
          ];
  const items = Array.from(new Map(list.map((c) => [c.name, c])).values()).filter((c) =>
    `${c.name} ${c.description} ${shortcuts[c.name] ?? ""}`.toLowerCase().includes(query.toLowerCase()),
  );
  useEffect(() => {
    menu.current?.querySelector<HTMLElement>(page ? "input" : "button")?.focus();
  }, [page]);
  const back = () => {
    setQuery("");
    setPage(null);
  };
  return (
    <div
      ref={menu}
      className="composer-add"
      role="dialog"
      aria-label="添加或运行"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          e.preventDefault();
          if (page) back();
          else close();
          return;
        }
        const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-choice]")];
        const index = buttons.indexOf(e.target as HTMLButtonElement);
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          buttons[0]?.click();
        }
        if (buttons.length && ["ArrowDown", "ArrowUp"].includes(e.key)) {
          e.preventDefault();
          buttons[
            e.key === "ArrowDown" ? (index + 1) % buttons.length : index <= 0 ? buttons.length - 1 : index - 1
          ]?.focus();
        }
      }}
    >
      {!page ? (
        <>
          <button type="button" data-choice onClick={upload}>
            上传文件或图片
          </button>
          <hr className="my-1 border-[var(--border-subtle)]" />
          {groups.map((group) => (
            <button key={group} type="button" data-choice onClick={() => setPage(group)}>
              {group}
              <ChevronRight size={14} />
            </button>
          ))}
        </>
      ) : (
        <>
          <button type="button" onClick={back} style={{ justifyContent: "start" }}>
            <ChevronLeft size={14} />
            {page}
          </button>
          <input
            type="search"
            value={query}
            placeholder={page === "技能" ? "搜索技能…" : "搜索命令…"}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="overflow-y-auto">
            {!items.length && <div className="p-3 text-[var(--text-muted)]">暂无匹配项</div>}
            {items.map((c) => {
              const name = c.name;
              const action = page === "技能" ? `$${name}` : `/${name}`;
              return (
                <button
                  type="button"
                  data-choice
                  key={name}
                  title={c.description}
                  onClick={() => choose(action, page !== "技能" && Object.hasOwn(shortcuts, name))}
                >
                  <span className="truncate">
                    {page === "技能" ? name : shortcuts[name] || c.description || name}
                  </span>
                  {page !== "技能" && <span className="truncate text-[var(--text-muted)]">{action}</span>}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
