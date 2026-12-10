import anthropicSvg from "@lobehub/icons-static-svg/icons/anthropic.svg?raw";
import azureColorSvg from "@lobehub/icons-static-svg/icons/azure-color.svg?raw";
import bedrockColorSvg from "@lobehub/icons-static-svg/icons/bedrock-color.svg?raw";
import cerebrasColorSvg from "@lobehub/icons-static-svg/icons/cerebras-color.svg?raw";
import cloudflareColorSvg from "@lobehub/icons-static-svg/icons/cloudflare-color.svg?raw";
import deepseekColorSvg from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import fireworksColorSvg from "@lobehub/icons-static-svg/icons/fireworks-color.svg?raw";
import githubCopilotSvg from "@lobehub/icons-static-svg/icons/githubcopilot.svg?raw";
import googleColorSvg from "@lobehub/icons-static-svg/icons/google-color.svg?raw";
import googleCloudColorSvg from "@lobehub/icons-static-svg/icons/googlecloud-color.svg?raw";
import groqSvg from "@lobehub/icons-static-svg/icons/groq.svg?raw";
import huggingfaceColorSvg from "@lobehub/icons-static-svg/icons/huggingface-color.svg?raw";
import kimiColorSvg from "@lobehub/icons-static-svg/icons/kimi-color.svg?raw";
import metaColorSvg from "@lobehub/icons-static-svg/icons/meta-color.svg?raw";
import minimaxColorSvg from "@lobehub/icons-static-svg/icons/minimax-color.svg?raw";
import mistralColorSvg from "@lobehub/icons-static-svg/icons/mistral-color.svg?raw";
import moonshotSvg from "@lobehub/icons-static-svg/icons/moonshot.svg?raw";
import nvidiaColorSvg from "@lobehub/icons-static-svg/icons/nvidia-color.svg?raw";
import openaiSvg from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import openrouterSvg from "@lobehub/icons-static-svg/icons/openrouter.svg?raw";
import qwenColorSvg from "@lobehub/icons-static-svg/icons/qwen-color.svg?raw";
import togetherColorSvg from "@lobehub/icons-static-svg/icons/together-color.svg?raw";
import vercelSvg from "@lobehub/icons-static-svg/icons/vercel.svg?raw";
import xaiSvg from "@lobehub/icons-static-svg/icons/xai.svg?raw";
import xiaomiSvg from "@lobehub/icons-static-svg/icons/xiaomimimo.svg?raw";
import zaiSvg from "@lobehub/icons-static-svg/icons/zai.svg?raw";
import { Globe, Radio } from "lucide-react";

const PROVIDER_SVG_MAP: Record<string, string> = {
  anthropic: anthropicSvg,
  openai: openaiSvg,
  "openai-codex": openaiSvg,
  google: googleColorSvg,
  "google-ai-ultra": googleColorSvg,
  "google-vertex": googleCloudColorSvg,
  "github-copilot": githubCopilotSvg,
  "kimi-coding": kimiColorSvg,
  moonshotai: moonshotSvg,
  "moonshotai-cn": moonshotSvg,
  xai: xaiSvg,
  openrouter: openrouterSvg,
  meta: metaColorSvg,
  deepseek: deepseekColorSvg,
  "qwen-token-plan": qwenColorSvg,
  "qwen-token-plan-cn": qwenColorSvg,
  "qwen-token-plan-individual": qwenColorSvg,
  "qwen-token-plan-individual-cn": qwenColorSvg,
  minimax: minimaxColorSvg,
  "minimax-cn": minimaxColorSvg,
  zai: zaiSvg,
  "zai-coding-cn": zaiSvg,
  mistral: mistralColorSvg,
  groq: groqSvg,
  huggingface: huggingfaceColorSvg,
  nvidia: nvidiaColorSvg,
  "amazon-bedrock": bedrockColorSvg,
  azure: azureColorSvg,
  "vercel-ai-gateway": vercelSvg,
  "cloudflare-ai-gateway": cloudflareColorSvg,
  "cloudflare-workers-ai": cloudflareColorSvg,
  fireworks: fireworksColorSvg,
  together: togetherColorSvg,
  cerebras: cerebrasColorSvg,
  xiaomi: xiaomiSvg,
  "xiaomi-token-plan-ams": xiaomiSvg,
  "xiaomi-token-plan-cn": xiaomiSvg,
  "xiaomi-token-plan-sgp": xiaomiSvg,
};

function resolveProviderSvg(providerId: string): string | undefined {
  const key = providerId.trim().toLowerCase();
  if (PROVIDER_SVG_MAP[key]) return PROVIDER_SVG_MAP[key];
  if (key.includes("anthropic") || key.includes("claude")) return anthropicSvg;
  if (key.includes("openai") || key.includes("codex")) return openaiSvg;
  if (key.includes("gemini") || key.includes("google")) return googleColorSvg;
  if (key.includes("copilot")) return githubCopilotSvg;
  if (key.includes("kimi")) return kimiColorSvg;
  if (key.includes("moonshot")) return moonshotSvg;
  if (key.includes("deepseek")) return deepseekColorSvg;
  if (key.includes("qwen")) return qwenColorSvg;
  if (key.includes("minimax")) return minimaxColorSvg;
  if (key.includes("openrouter")) return openrouterSvg;
  if (key.includes("xai") || key.includes("grok")) return xaiSvg;
  if (key.includes("meta")) return metaColorSvg;
  if (key.includes("mistral")) return mistralColorSvg;
  return undefined;
}

export function ProviderIcon({
  providerId,
  size = 20,
  className = "",
}: {
  providerId: string;
  size?: number;
  className?: string;
}) {
  const svg = resolveProviderSvg(providerId);
  if (svg) {
    return (
      <span
        aria-hidden="true"
        style={{ fontSize: size, width: size, height: size }}
        className={`inline-flex shrink-0 items-center justify-center leading-none text-[var(--text-primary)] ${className}`}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }
  if (providerId.toLowerCase() === "radius") {
    return <Radio style={{ width: size, height: size }} className={`shrink-0 text-[var(--text-secondary)] ${className}`} />;
  }
  return <Globe style={{ width: size, height: size }} className={`shrink-0 text-[var(--text-muted)] ${className}`} />;
}
