import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, InlineExtension, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";

export const SESSION_IMAGE_TOOL = "read_session_image";
export const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

function linkedImage(message: AgentMessage) {
  if (message.role !== "toolResult" || message.isError ||
      (message.toolName !== SESSION_IMAGE_TOOL && message.toolName !== "read")) return;
  const ref = (message.details as { eulerImageRef?: unknown } | undefined)?.eulerImageRef;
  return typeof ref === "string" ? ref : undefined;
}

// All IDs from old transcripts still resolve. Use the first occurrence of the same
// encoded content on this branch as its public name, including legacy reopen chains.
export function branchImages(entries: readonly SessionEntry[]) {
  const byRef = new Map<string, ImageContent>();
  const origin = new Map<string, string>();
  const active = new Set<string>();
  let stopped = false;
  function touch(ref: string) {
    active.delete(ref);
    active.add(ref);
  }
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "assistant" && m.stopReason === "stop") stopped = true;
    if (m.role === "user" && stopped) {
      active.clear();
      stopped = false;
    }
    if ((m.role !== "user" && m.role !== "toolResult") || !Array.isArray(m.content)) continue;
    const link = linkedImage(m);
    const prior = link && byRef.get(link);
    if (prior) touch(origin.get(prior.data)!);
    let ordinal = 0;
    for (const block of m.content) {
      if (block.type !== "image") continue;
      const ref = entry.id + ":" + ++ordinal;
      byRef.set(ref, block);
      if (!origin.has(block.data)) origin.set(block.data, ref);
      touch(origin.get(block.data)!);
    }
  }
  const canonical = (id: string) => {
    const image = byRef.get(id);
    return image && origin.get(image.data);
  };
  return { byRef, origin, canonical, active };
}

export function uniqueImageBytes(data: Iterable<string>) {
  let bytes = 0;
  for (const encoded of new Set(data)) bytes += encoded.length;
  return bytes;
}

function boundary(messages: AgentMessage[]) {
  // A tool call only suspends generation. Errors, cancellation and steering also
  // leave work unfinished. Retire the previous task on the next user request.
  const lastUser = messages.findLastIndex(m => m.role === "user");
  for (let i = lastUser - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.stopReason === "stop") return i + 1;
  }
  return 0;
}

export function projectImages(messages: AgentMessage[], entries: readonly SessionEntry[],
  pins: readonly string[] = [], budget = MAX_IMAGE_BYTES) {
  const { byRef, origin, canonical, active } = branchImages(entries);
  if (!byRef.size) return messages;
  const start = boundary(messages);
  const compacted = messages.some(m => m.role === "compactionSummary");
  const recent = new Set<string>(compacted ? active : []);
  const pinned = new Set(pins.map(canonical).filter((id): id is string => !!id));
  const touch = (id?: string) => {
    if (id) {
      recent.delete(id);
      recent.add(id);
    }
  };

  // Collect requests before deciding where to keep each image. Replay it at the
  // first visible occurrence to preserve the existing prompt prefix on rereads.
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if ((m.role !== "user" && m.role !== "toolResult") || !Array.isArray(m.content)) continue;
    const link = linkedImage(m);
    if (link) touch(canonical(link));
    for (const block of m.content) if (block.type === "image") touch(origin.get(block.data));
  }
  const keep = new Set<string>();
  for (const ref of [...pinned, ...Array.from(recent).reverse()]) {
    if (keep.has(ref)) continue;
    const size = byRef.get(ref)!.data.length;
    if (size > budget) continue;
    budget -= size;
    keep.add(ref);
  }

  const shown = new Set<string>();
  const result = messages.slice();
  const note = (ref: string) => ({
    type: "text" as const,
    text: recent.has(ref) && !keep.has(ref)
      ? "[Image " + ref + " omitted for size. Reopen only if needed.]"
      : "[Earlier image " + ref + ". Use read_session_image only if needed.]",
  });
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if ((msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) continue;
    const link = linkedImage(msg);
    if (!link && !msg.content.some(b => b.type === "image")) continue;
    const visible = (ref: string) => (i >= start || pinned.has(ref)) && keep.has(ref);
    const content = msg.content.map(block => {
      if (block.type !== "image") return block;
      const ref = origin.get(block.data);
      if (!ref) return block; // A pending image without a persisted source cannot be recovered.
      if (!visible(ref)) return note(ref);
      if (shown.has(ref)) return {type:"text" as const, text:"[Same image " + ref + ", already shown.]"};
      shown.add(ref);
      return block;
    });
    const ref = link && canonical(link);
    if (ref && visible(ref) && !shown.has(ref)) {
      content.push(byRef.get(ref)!);
      shown.add(ref);
    } else if (ref && !visible(ref)) {
      content.push(note(ref));
    }
    result[i] = {...msg, content};
  }

  // Pi can compact in the middle of a tool sequence. Restore missing active
  // references without editing the archived message or splitting a tool pair.
  const missing = [...keep].filter(ref => !shown.has(ref));
  if (missing.length) {
    const extra = missing.flatMap(ref => [
      {type:"text" as const, text:"[Reference " + ref + "]"}, byRef.get(ref)!,
    ]);
    const index = result.findIndex((m,i) => i >= start && m.role === "user");
    const user = result[index];
    if (user?.role === "user") {
      const content = typeof user.content === "string" ? [{type:"text" as const,text:user.content}] : user.content;
      result[index] = {...user, content:[...content, ...extra]};
    } else if (compacted) {
      const pos = result.findLastIndex(m => m.role === "compactionSummary") + 1;
      result.splice(pos, 0, {role:"user", timestamp:result[pos - 1].timestamp, content:extra});
    }
  }
  return result;
}

function referenceResult(ref: string, unchanged = false) {
  const text = (unchanged ? "Unchanged file. " : "") + "Reference " + ref +
    ". Use the existing image in context. Do not fetch it again unless the file changes.";
  return {content:[{type:"text" as const, text}], details:{eulerImageRef:ref}, structuredContent:text};
}

export function imageContextExtension(getPins?: (sessionId: string) => readonly string[]): InlineExtension {
  return {
    name: "euler-session-images", hidden: true,
    factory(pi) {
      pi.on("context", (event,ctx) => {
        const vision = ctx.model?.input.includes("image");
        const pins = vision ? getPins?.(ctx.sessionManager.getSessionId()) ?? [] : [];
        if (!pins.length && !event.messages.some(m => m.role === "compactionSummary" || linkedImage(m) ||
          ((m.role === "user" || m.role === "toolResult") && Array.isArray(m.content) && m.content.some(c=>c.type==="image")))) return;
        const next = projectImages(event.messages, ctx.sessionManager.getBranch(), pins, vision === false ? 0 : MAX_IMAGE_BYTES);
        if (next !== event.messages) return {messages:next};
      });
      pi.registerTool({
        name: SESSION_IMAGE_TOOL, label: "查看历史图片",
        description: "Reopen a prior image by reference only when it is absent and needed. Images remain visible across tool calls in this task. Record relevant visual findings in your answer.",
        annotations: {readOnlyHint:true,idempotentHint:true,openWorldHint:false},
        parameters: {type:"object",required:["ref"],properties:{ref:{type:"string",maxLength:100}}} as never,
        async execute(id,params,_signal,_update,ctx) {
          const {ref} = params as {ref:string};
          const {byRef,canonical} = branchImages(ctx.sessionManager.getBranch());
          const image = byRef.get(ref);
          if (!image) throw Error("当前会话分支中没有这张图片。");
          if (!ctx.model?.input.includes("image")) throw Error("当前模型不支持读图。");
          if (image.data.length > MAX_IMAGE_BYTES) throw Error("原图过大，请缩小后重新发送。");
          const result = referenceResult(canonical(ref)!);
          // Nested tool callers consume the returned blocks directly, outside projection.
          return id.includes("/") ? {...result,content:[...result.content,image]} : result;
        },
      });
    },
  };
}

// Cache only a file identity and its original tool-call ID. Image bytes remain
// owned by the current branch. Revalidate readability even on a cache hit.
async function fileIdentity(path: string) {
  try {
    await access(path, constants.R_OK);
    const s = await stat(path, {bigint:true});
    if (s.isFile()) return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch { /* fall through to Pi's own path resolution and errors */ }
}

const wrappedReaders = new WeakSet<object>();
export function installImageReadCache(session: AgentSession) {
  const read = session.getToolDefinition("read");
  if (!read || wrappedReaders.has(read) ||
      !session.getAllTools().some(t => t.name === "read" && t.sourceInfo.source === "builtin")) return;
  const cache = new Map<string, {stamp:string; callId:string}>();
  const execute = read.execute.bind(read);
  // Pi wraps the definition after loading it. Keep the built-in schema, permissions,
  // tool events and text/partial/nested read behavior intact.
  read.execute = async (id, params, signal, update, ctx) => {
    const input = params as {path?:string;offset?:number;limit?:number};
    const name = input.path;
    if (id.includes("/") || !name || typeof name !== "string" || input.offset !== undefined ||
        input.limit !== undefined || !/\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ||
        /^[@~]/.test(name) || !ctx?.model?.input.includes("image")) {
      return execute(id, params, signal, update, ctx);
    }
    signal?.throwIfAborted();
    const path = resolve(ctx.cwd, name);
    const key = [ctx.sessionManager.getSessionId(), ctx.model.provider, ctx.model.id, path].join("\0");
    const stamp = await fileIdentity(path);
    const previous = cache.get(key);
    if (stamp && previous?.stamp === stamp) {
      const branch = ctx.sessionManager.getBranch();
      const source = branch.findLast(e => e.type === "message" && e.message.role === "toolResult" &&
        e.message.toolName === "read" && e.message.toolCallId === previous.callId && !e.message.isError);
      const ref = source && branchImages(branch).canonical(source.id + ":1");
      signal?.throwIfAborted();
      if (ref) return referenceResult(ref, true);
    }
    const result = await execute(id, params, signal, update, ctx);
    if (stamp && result.content.some(c => c.type === "image") && stamp === await fileIdentity(path)) {
      cache.delete(key);
      cache.set(key, {stamp,callId:id});
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
    }
    return result;
  };
  wrappedReaders.add(read);
}

// Extension exceptions are swallowed by Pi. Validate the final transformed payload
// on the agent itself so a rejected request never reaches the transport.
const originalHooks = new WeakMap<AgentSession["agent"], AgentSession["agent"]["onPayload"]>();
export function guardRequestSize(agent: AgentSession["agent"], observe?: (bytes: number) => void) {
  if (!originalHooks.has(agent)) originalHooks.set(agent,agent.onPayload);
  const original = originalHooks.get(agent);
  agent.onPayload = async (payload, model) => {
    const body = (await original?.(payload,model)) ?? payload;
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > MAX_REQUEST_BYTES) {
      throw Error("请求体超过 32 MiB，已在发送前停止。请取消固定部分参考图、缩小附件或使用 /compact 压缩历史。");
    }
    observe?.(bytes);
    return body;
  };
}
