import type { CodexLimitWindow, CodexSubscription } from "@shared/ipc";
import type { AgentSessionRuntime, InlineExtension } from "./pi-loader";

type Runtime = Pick<AgentSessionRuntime["services"]["modelRuntime"], "isUsingSubscription" | "getAuth">;
export const codexProvider = "openai-codex";
export const publicProvider = "openai";
export function isSubscriptionProvider(id: string) {
  return id === publicProvider || id === codexProvider;
}
const base = "https://chatgpt.com/backend-api";
type Model = { provider: string; api: string; id: string; baseUrl: string };
export function isOfficialCodex(model: Model) {
  return model.provider === codexProvider && model.api === "openai-codex-responses" &&
    model.baseUrl?.replace(/\/+$/, "") === base;
}

// Codex Fast is the priority tier. Do not infer entitlement from the reasoning effort.
export function hasFast(model: Model) {
  return isOfficialSubscription(model) && /^gpt-6(?:\.3-astra|\.2-(?:astra|sol)|\.1-(?:sol|terra)|-(?:astra|sol|luna))$/.test(model.id);
}

export function isOfficialSubscription(model: Model) {
  return isOfficialCodex(model) || (model.provider === publicProvider && model.api === "openai-responses" &&
    model.baseUrl?.replace(/\/+$/, "") === "https://api.openai.com/v1");
}

export function codexSpeedExtension(enabled: (provider: string) => boolean, limits?: PublicSubscriptionLimits): InlineExtension {
  return {
    name: "euler-codex-speed", hidden: true,
    factory(pi) {
      let generation: number | undefined;
      pi.on("after_provider_response", (event, ctx) => {
        const m = ctx.model;
        if (m?.provider === publicProvider && isOfficialSubscription(m) && ctx.modelRegistry.isUsingOAuth(m)) {
          limits?.observe(generation, event.headers);
        }
      });
      pi.on("before_provider_request", (event, ctx) => {
        const {model} = ctx;
        generation = undefined;
        if (!model || !isOfficialSubscription(model) || !ctx.modelRegistry.isUsingOAuth(model)) return;
        if (model.provider === publicProvider) generation = limits?.generation;
        if (!enabled(model.provider) || !hasFast(model)) return;
        const body = record(event.payload);
        if (body?.model === model.id && body.service_tier == null) return {...body, service_tier: "priority"};
      });
    },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}
function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function label(value: unknown) {
  return typeof value === "string" && /^[\p{L}\p{N} ._+-]{1,64}$/u.test(value) ? value.trim() : undefined;
}

export function parseCodexLimits(value: unknown, now: number): NonNullable<CodexSubscription["usage"]> {
  const data = record(value);
  if (!data) throw Error("Invalid usage");
  const windows: CodexLimitWindow[] = [];
  function append(raw: unknown, group?: string) {
    const limits = record(raw);
    for (const k of ["primary_window","secondary_window"]) {
      const w = record(limits?.[k]);
      const used = numeric(w?.used_percent);
      if (used === undefined) continue;
      const epoch = numeric(w?.reset_at);
      const after = numeric(w?.reset_after_seconds);
      const resetAt = epoch ? (epoch > 1e12 ? epoch : epoch * 1000) :
        after !== undefined ? now + after * 1000 : undefined;
      windows.push({
        group, used, seconds: numeric(w?.limit_window_seconds),
        resetAt: resetAt && resetAt < 8.64e15 ? resetAt : undefined,
        secondary: k === "secondary_window",
      });
    }
  }
  append(data.rate_limit);
  append(data.code_review_rate_limit, "代码审查");
  if (Array.isArray(data.additional_rate_limits)) {
    for (const extra of data.additional_rate_limits.slice(0, 20)) {
      const item = record(extra);
      append(item?.rate_limit, label(item?.limit_name) || label(item?.metered_feature) || "附加额度");
    }
  }
  const spend = record(data.spend_control);
  const individual = record(spend?.individual_limit);
  if (individual) append({primary_window:individual}, "个人支出额度");
  const credits = record(data.credits);
  const balance = credits?.balance;
  const creditBalance = typeof balance === "string" && /^\d{1,14}(\.\d+)?$/.test(balance)
    ? Number(balance) : numeric(balance);
  const plan = label(data.plan_type);
  const limited = record(data.rate_limit)?.limit_reached === true || record(data.rate_limit)?.allowed === false ||
    spend?.reached === true || !!record(data.rate_limit_reached_type)?.kind;
  if (!plan && !windows.length && creditBalance === undefined && !limited && !credits?.unlimited)
    throw Error("Usage unavailable");
  return {plan, windows, limited, creditBalance, unlimited: credits?.unlimited === true, updatedAt: now};
}

// Sign in with ChatGPT uses the public Responses API. It must never send a
// public OAuth token to ChatGPT's Codex backend, even to poll for limits.
export class PublicSubscriptionLimits {
  generation = 0;
  private usage?: CodexSubscription["usage"];
  clear() {
    this.generation++;
    this.usage = undefined;
  }
  observe(generation: number | undefined, headers: Record<string,string>) {
    if (generation !== this.generation) return;
    const header = (name: string) => headers["x-codex-" + name];
    const num = (name: string) => {
      const raw = header(name);
      return raw?.trim() ? numeric(Number(raw)) : undefined;
    };
    const info = (name: string) => ({
      used_percent:num(name + "-used-percent"), reset_at:num(name + "-reset-at"),
      reset_after_seconds:num(name + "-reset-after-seconds"),
      limit_window_seconds:(num(name + "-window-minutes") ?? 0) * 60,
    });
    const primary = info("primary");
    const secondary = info("secondary");
    if (primary.used_percent === undefined && secondary.used_percent === undefined) return;
    this.usage = parseCodexLimits({
      plan_type:header("plan-type"),
      rate_limit:{primary_window:primary, secondary_window:secondary, limit_reached:!!header("rate-limit-reached-type")},
      credits:{balance:header("credits-balance"), unlimited:header("credits-unlimited") === "true"},
    }, Date.now());
  }
  read(): Pick<CodexSubscription,"usage"|"error"> {
    if (!this.usage) return {error:"当前订阅尚未返回额度数据，收到用量信息后将自动显示。"};
    if (this.usage.windows.some(w=>w.resetAt && w.resetAt <= Date.now())) return {error:"用量窗口已重置，等待服务返回新额度。"};
    return {usage:this.usage};
  }
}

type Request = (url: string, init: RequestInit) => Promise<Response>;
type Usage = NonNullable<CodexSubscription["usage"]>;

// Only Pi's own OAuth runtime handles token refresh. No credentials or raw provider bodies cross IPC.
export class CodexLimits {
  private cached?: {account: string; usage: Usage};
  private pending?: {generation: number; promise: Promise<Pick<CodexSubscription, "usage"|"error">>};
  private generation = 0;
  constructor(private readonly request: Request) {}

  clear() {
    this.generation++;
    this.pending = undefined;
    this.cached = undefined;
  }
  async read(runtime: Runtime, force = false): Promise<Pick<CodexSubscription, "usage"|"error">> {
    if (!runtime.isUsingSubscription(codexProvider)) {
      this.clear();
      return {};
    }
    const generation = this.generation;
    if (!this.pending) {
      const promise = this.query(runtime, force, generation).finally(() => {
        if (this.pending?.generation === generation) this.pending = undefined;
      });
      this.pending = {generation, promise};
    }
    const result = await this.pending.promise;
    if (generation !== this.generation || !runtime.isUsingSubscription(codexProvider)) return {};
    return result;
  }
  private async query(runtime: Runtime, force: boolean, generation: number) {
    const signal = AbortSignal.timeout(10_000);
    let account: string | undefined;
    let token: string | undefined;
    try {
      const auth = await runtime.getAuth(codexProvider, {signal});
      token = auth?.auth.apiKey;
      const payload = token?.split(".")[1];
      if (payload) {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
      }
    } catch { /* never forward OAuth exception text */ }
    if (generation !== this.generation || !runtime.isUsingSubscription(codexProvider)) return {};
    if (!token || typeof account !== "string" || !/^[\w-]{1,180}$/.test(account))
      return {error:"无法确认订阅身份，请重新登录 OpenAI Codex。"};
    if (this.cached && this.cached.account !== account) this.cached = undefined;
    const prior = this.cached?.usage;
    if (!force && prior && Date.now() - prior.updatedAt < 60_000 &&
        !prior.windows.some(w => w.resetAt && w.resetAt <= Date.now())) return {usage:prior};
    try {
      const response = await this.request(base + "/wham/usage", {
        method:"GET", redirect:"error", credentials:"omit", cache:"no-store", signal,
        headers:{Authorization:"Bearer " + token, "ChatGPT-Account-Id":account, Accept:"application/json"},
      });
      if (response.status === 401 || response.status === 403) {
        if (generation === this.generation) this.cached = undefined;
        return {error: response.status === 401 ? "登录已过期，请重新登录。" : "当前账号无权查询套餐用量。"};
      }
      if (response.status === 429) return {usage:prior,error:"用量查询过于频繁，请稍后刷新。"};
      if (!response.ok) throw Error("Usage unavailable");
      const usage = parseCodexLimits(await response.json(), Date.now());
      if (generation === this.generation) this.cached = {account,usage};
      return {usage};
    } catch {
      return {usage:prior,error:signal.aborted ? "用量查询超时，请稍后刷新。" : "暂时无法获取套餐用量，请稍后刷新。"};
    }
  }
}
