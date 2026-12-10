import type { InlineExtension } from "./pi-loader";

export type HttpFetcher = (input: string, init?: RequestInit) => Promise<Response>;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_FETCH_BYTES = 1_500_000;
const FETCH_TIMEOUT_MS = 12_000;

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function assertPublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http/https 协议，已拒绝：${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    /^(?:fc|fd)[0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host)
  ) {
    throw new Error(`出于安全原因，禁止访问本机或内网地址：${host}`);
  }
  return parsed;
}

async function systemFetch(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  fetcher?: HttpFetcher,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const runFetch: HttpFetcher = fetcher ?? ((u, init) => fetch(u, init));
    return await runFetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function resolveRedirectUrl(rawHref: string): string {
  const cleaned = decodeHtmlEntities(rawHref.trim());
  try {
    const u = new URL(cleaned, "https://www.bing.com");
    // Bing click-tracking redirect: /ck/a?...&u=a1<base64url>
    if (/(?:^|\.)bing\.com$/i.test(u.hostname) && u.pathname.startsWith("/ck/a")) {
      const encoded = u.searchParams.get("u");
      if (encoded && encoded.startsWith("a1")) {
        const b64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    // DuckDuckGo redirect: /l/?uddg=<url>
    if (/duckduckgo\.com$/i.test(u.hostname) && u.searchParams.has("uddg")) {
      const target = u.searchParams.get("uddg");
      if (target && /^https?:\/\//i.test(target)) return target;
    }
    return u.href;
  } catch {
    return cleaned;
  }
}

function parseBingHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const itemRe = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(html)) !== null && results.length < maxResults) {
    const block = match[1];
    const linkMatch = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = resolveRedirectUrl(linkMatch[1]);
    const title = stripHtmlTags(linkMatch[2]);
    if (!title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const captionMatch =
      /<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = captionMatch ? stripHtmlTags(captionMatch[1]) : "";
    results.push({ title, url, snippet });
  }
  return results;
}

function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;

  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(stripHtmlTags(sm[1] || sm[2] || ""));
  }

  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = linkRe.exec(html)) !== null && results.length < maxResults) {
    const url = resolveRedirectUrl(match[1]);
    const title = stripHtmlTags(match[2]);
    const snippet = snippets[idx] ?? "";
    idx++;
    if (!title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet });
  }
  return results;
}

export async function performWebSearch(
  query: string,
  maxResults = 6,
  signal?: AbortSignal,
  fetcher?: HttpFetcher,
): Promise<{ engine: string; results: WebSearchResultItem[] }> {
  const limit = Math.max(1, Math.min(10, Math.round(maxResults) || 6));
  const encoded = encodeURIComponent(query.trim());
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };

  const providers: Array<{ name: string; url: string; parse: (html: string, n: number) => WebSearchResultItem[] }> = [
    { name: "Bing", url: `https://cn.bing.com/search?q=${encoded}&count=${limit + 4}`, parse: parseBingHtml },
    { name: "Bing Global", url: `https://www.bing.com/search?q=${encoded}&count=${limit + 4}`, parse: parseBingHtml },
    { name: "DuckDuckGo", url: `https://html.duckduckgo.com/html/?q=${encoded}`, parse: parseDuckDuckGoHtml },
  ];

  const errors: string[] = [];
  for (const provider of providers) {
    try {
      const res = await systemFetch(provider.url, headers, signal, fetcher);
      if (!res.ok) {
        errors.push(`${provider.name}: HTTP ${res.status}`);
        continue;
      }
      const html = await res.text();
      const parsed = provider.parse(html, limit);
      if (parsed.length > 0) {
        return { engine: provider.name, results: parsed };
      }
      errors.push(`${provider.name}: 未解析到结果`);
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`联网搜索未能获取到有效结果（${errors.join("；")}）`);
}

function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripHtmlTags(titleMatch[1]) : "";

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<\/?(?:h[1-6]|p|div|section|article|main|header|footer|li|ul|ol|tr|blockquote|pre|hr|br)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text };
}

export async function performWebFetch(
  rawUrl: string,
  maxChars = 12_000,
  signal?: AbortSignal,
  fetcher?: HttpFetcher,
): Promise<{ url: string; title: string; contentType: string; content: string; truncated: boolean }> {
  const parsedUrl = assertPublicHttpUrl(rawUrl);
  const res = await systemFetch(
    parsedUrl.href,
    {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.2",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    signal,
    fetcher,
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const contentType = (res.headers.get("content-type") || "text/plain").toLowerCase();
  if (
    !/(?:text\/|application\/json|application\/xml|application\/xhtml\+xml|application\/javascript)/.test(contentType)
  ) {
    throw new Error(`不支持直接读取该二进制内容类型：${contentType}`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  const sliced = buf.length > MAX_FETCH_BYTES ? buf.subarray(0, MAX_FETCH_BYTES) : buf;
  const rawText = sliced.toString("utf8");

  let title = "";
  let body = rawText;
  if (contentType.includes("html")) {
    const converted = htmlToReadableText(rawText);
    title = converted.title;
    body = converted.text;
  }

  const limit = Math.max(1_000, Math.min(30_000, Math.round(maxChars) || 12_000));
  const truncated = body.length > limit || buf.length > MAX_FETCH_BYTES;
  const content = body.length > limit ? body.slice(0, limit) : body;
  return { url: res.url || parsedUrl.href, title, contentType, content, truncated };
}

/**
 * Desktop read-only web search & fetch extension (`web_search` and `web_fetch`).
 * Explicitly marked `readOnlyHint: true` so it works seamlessly in Plan Mode as well as Regular/Full modes.
 */
export function createDesktopWebToolsExtension(options?: { fetcher?: HttpFetcher }): InlineExtension {
  const fetcher = options?.fetcher;
  return {
    name: "desktop-web-tools",
    hidden: true,
    factory(pi) {
      pi.registerTool({
        name: "web_search",
        label: "联网搜索",
        description:
          "Search the web (read-only) for up-to-date documentation, APIs, libraries, error messages, or technical references. Available in all modes including Plan Mode.",
        promptSnippet: "web_search performs read-only web searches and returns ranked titles, URLs, and snippets.",
        promptGuidelines: [
          "Use `web_search` when you need external documentation, latest versions, or unfamiliar error solutions—especially during Plan Mode research.",
        ],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        parameters: {
          type: "object",
          required: ["query"],
          properties: {
            query: {
              type: "string",
              minLength: 1,
              description: "Search keywords or question.",
            },
            maxResults: {
              type: "number",
              minimum: 1,
              maximum: 10,
              description: "Maximum number of results to return (default 6, max 10).",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
          signal,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: {
            query: string;
            engine?: string;
            error?: string;
            results: WebSearchResultItem[];
          };
        }> {
          const params = (rawParams ?? {}) as { query?: unknown; maxResults?: unknown };
          const query = typeof params.query === "string" ? params.query.trim() : "";
          if (!query) {
            return {
              content: [{ type: "text" as const, text: "请输入有效的搜索关键词。" }],
              details: { query: "", results: [] },
            };
          }
          const maxResults = typeof params.maxResults === "number" ? params.maxResults : 6;
          try {
            const { engine, results } = await performWebSearch(query, maxResults, signal, fetcher);
            const lines = [`搜索关键词：${query}（来源：${engine}，共 ${results.length} 条）`, ""];
            results.forEach((item, idx) => {
              lines.push(`${idx + 1}. **${item.title}**`);
              lines.push(`   URL: ${item.url}`);
              if (item.snippet) lines.push(`   摘要: ${item.snippet}`);
            });
            return {
              content: [{ type: "text" as const, text: lines.join("\n") }],
              details: { query, engine, results },
            };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: "text" as const, text: `联网搜索失败：${msg}` }],
              details: { query, error: msg, results: [] },
            };
          }
        },
      });

      pi.registerTool({
        name: "web_fetch",
        label: "读取网页",
        description:
          "Fetch and extract readable text content from a public http/https URL (strictly read-only GET). Useful for reading documentation pages found via web_search, including during Plan Mode.",
        promptSnippet: "web_fetch reads a public http/https webpage (read-only) and extracts clean readable text.",
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        parameters: {
          type: "object",
          required: ["url"],
          properties: {
            url: {
              type: "string",
              minLength: 1,
              description: "Public http:// or https:// URL to fetch.",
            },
            maxChars: {
              type: "number",
              minimum: 1000,
              maximum: 30000,
              description: "Maximum characters to return (default 12000).",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
          signal,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: {
            url: string;
            title?: string;
            truncated?: boolean;
            error?: string;
          };
        }> {
          const params = (rawParams ?? {}) as { url?: unknown; maxChars?: unknown };
          const url = typeof params.url === "string" ? params.url.trim() : "";
          const maxChars = typeof params.maxChars === "number" ? params.maxChars : 12_000;
          try {
            const res = await performWebFetch(url, maxChars, signal, fetcher);
            const header = [
              res.title ? `标题：${res.title}` : "",
              `URL：${res.url}`,
              res.truncated ? "（内容较长，已截断至上限）" : "",
            ]
              .filter(Boolean)
              .join("\n");
            return {
              content: [{ type: "text" as const, text: `${header}\n\n${res.content}` }],
              details: { url: res.url, title: res.title, truncated: res.truncated },
            };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: "text" as const, text: `读取网页失败：${msg}` }],
              details: { url, error: msg },
            };
          }
        },
      });
    },
  };
}
