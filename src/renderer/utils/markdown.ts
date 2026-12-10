import { Marked, type Tokens } from "marked";
import hljs from "highlight.js";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const renderer = new Marked().defaults.renderer ?? undefined;
const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code(token: Tokens.Code): string {
      const lang = (token.lang || "").trim().toLowerCase();
      let highlighted: string;
      try {
        if (lang && hljs.getLanguage(lang)) {
          highlighted = hljs.highlight(token.text, { language: lang }).value;
        } else {
          highlighted = escapeHtml(token.text);
        }
      } catch {
        highlighted = escapeHtml(token.text);
      }
      const encodedRaw = encodeURIComponent(token.text);
      const langLabel = escapeHtml(lang || "text");
      return (
        `<div class="pi-code-block">` +
        `<div class="pi-code-header"><span>${langLabel}</span>` +
        `<button type="button" class="pi-code-copy" data-copy-code="${encodedRaw}">复制</button></div>` +
        `<pre><code class="hljs">${highlighted}</code></pre>` +
        `</div>`
      );
    },
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text);
    },
    link(token: Tokens.Link): string {
      const href = (token.href || "").trim();
      const label = this.parser.parseInline(token.tokens);
      if (/^(?:https?:|mailto:)/i.test(href)) {
        const safeHref = escapeHtml(href);
        return `<a href="${safeHref}" data-external-link="${encodeURIComponent(href)}" title="${safeHref}">${label}</a>`;
      }
      const isLocalFile =
        /^file:/i.test(href) ||
        /^\/?[a-zA-Z]:[\\/]/.test(href) ||
        (Boolean(href) &&
          !href.startsWith("#") &&
          !/^(?:javascript|vbscript|data|about|blob|chrome):/i.test(href));
      if (isLocalFile) {
        const safeTitle = escapeHtml(href);
        return `<a href="#" data-file-link="${encodeURIComponent(href)}" title="点击在右侧预览：${safeTitle}">${label}</a>`;
      }
      return `<a href="#">${label}</a>`;
    },
  },
});

void renderer;

export function renderMarkdownHtml(source: string): string {
  if (!source) return "";
  try {
    return markedInstance.parse(source) as string;
  } catch {
    return `<p>${escapeHtml(source)}</p>`;
  }
}

export function highlightCodeLine(code: string, lang?: string): string {
  try {
    if (lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang }).value;
    }
    return hljs.highlightAuto(code).value;
  } catch {
    return escapeHtml(code);
  }
}
