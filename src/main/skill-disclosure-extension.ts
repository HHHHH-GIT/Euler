import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InlineExtension } from "./pi-loader";
import { isPathWithin, physicalPath } from "./permissions";

export interface LoadedSkillDescriptor {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
}

interface SkillDisclosureOptions {
  getSkills: () => readonly LoadedSkillDescriptor[];
  stripFrontmatter: (content: string) => string;
}

const REFERENCED_SKILLS_MARKER = "<referenced_skills>";
const SKILL_TOKEN_RE = /(?<![\w\\$])\$([\w-]+)/g;

function extractTextFromUserContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (part && typeof part === "object" && "type" in part && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? [text] : [];
      }
      return [];
    })
    .join("\n");
}

function findReferencedSkills(
  text: string,
  skillsByLower: Map<string, LoadedSkillDescriptor>,
): LoadedSkillDescriptor[] {
  const found: LoadedSkillDescriptor[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SKILL_TOKEN_RE)) {
    const key = match[1].toLowerCase();
    const skill = skillsByLower.get(key);
    if (skill && !seen.has(skill.name)) {
      seen.add(skill.name);
      found.push(skill);
    }
  }
  return found;
}

function formatSkillMetadataBlock(skills: readonly LoadedSkillDescriptor[]): string {
  const lines = [
    "",
    REFERENCED_SKILLS_MARKER,
    "The user explicitly referenced the following skill(s). Call `read_skill` with the skill name before acting on it to load its full instructions (progressive disclosure):",
    ...skills.map(
      (s) => `- name: "${s.name}" | path: ${s.filePath} | base_dir: ${s.baseDir}`,
    ),
    "</referenced_skills>",
  ];
  return lines.join("\n");
}

export function createSkillDisclosureExtension({
  getSkills,
  stripFrontmatter,
}: SkillDisclosureOptions): InlineExtension {
  return {
    name: "desktop-skill-disclosure",
    hidden: true,
    factory(pi) {
      // Silently inject referenced skill paths into in-flight LLM user messages (never persisted or shown in UI bubble).
      pi.on("context", (event) => {
        const skills = getSkills();
        if (skills.length === 0) return;
        const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));

        let changed = false;
        const nextMessages = event.messages.map((msg) => {
          if (msg.role !== "user") return msg;
          const rawText = extractTextFromUserContent(msg.content);
          if (!rawText || rawText.includes(REFERENCED_SKILLS_MARKER)) return msg;
          const referenced = findReferencedSkills(rawText, byLower);
          if (referenced.length === 0) return msg;

          changed = true;
          const suffix = formatSkillMetadataBlock(referenced);
          if (typeof msg.content === "string") {
            return { ...msg, content: msg.content + suffix };
          }
          if (Array.isArray(msg.content)) {
            return {
              ...msg,
              content: [...msg.content, { type: "text" as const, text: suffix.trimStart() }],
            };
          }
          return msg;
        });

        if (changed) {
          return { messages: nextMessages };
        }
      });

      pi.registerTool({
        name: "read_skill",
        label: "读取技能",
        description:
          "Load the full SKILL.md instructions for a skill by name (progressive disclosure), or inspect a bundled file inside that skill's directory via relativePath.",
        promptSnippet:
          "read_skill loads a skill's full SKILL.md instructions (or a bundled reference/script inside the skill directory) on demand.",
        promptGuidelines: [
          "When the user references a skill (e.g. $skill-name or <referenced_skills>) or a task matches an available skill, call read_skill first to load its instructions before executing.",
        ],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        parameters: {
          type: "object",
          required: ["name"],
          properties: {
            name: {
              type: "string",
              minLength: 1,
              description: "Skill name to load (e.g. 'codex', 'claude', 'gemini-frontend-design').",
            },
            relativePath: {
              type: "string",
              description:
                "Optional path relative to the skill's base directory (e.g. 'references/guide.md' or 'scripts/helper.py'). Omit to read SKILL.md.",
            },
          },
        } as never,
        async execute(
          _id,
          rawParams,
        ): Promise<{
          content: Array<{ type: "text"; text: string }>;
          details: {
            found: boolean;
            name: string;
            filePath?: string;
            path?: string;
            baseDir?: string;
            error?: string;
          };
        }> {
          const params = (rawParams ?? {}) as { name?: string; relativePath?: string };
          const rawName = String(params.name ?? "")
            .trim()
            .replace(/^\$/, "")
            .replace(/^\/skill:/i, "");
          const skills = getSkills();
          const skill = skills.find((s) => s.name.toLowerCase() === rawName.toLowerCase());

          if (!skill) {
            const available = skills.map((s) => s.name).join(", ") || "(none)";
            return {
              content: [
                {
                  type: "text",
                  text: `Skill "${rawName}" not found. Available skills: ${available}`,
                },
              ],
              details: { found: false, name: rawName },
            };
          }

          if (params.relativePath && params.relativePath.trim()) {
            const rel = params.relativePath.trim();
            const target = resolve(skill.baseDir, rel);
            let allowed = false;
            try {
              allowed = isPathWithin(physicalPath(skill.baseDir), physicalPath(target));
            } catch {
              allowed = false;
            }
            if (!allowed) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Error: relativePath "${rel}" escapes skill directory ${skill.baseDir}.`,
                  },
                ],
                details: { found: true, name: skill.name, error: "path_escape" },
              };
            }
            try {
              const content = readFileSync(target, "utf8");
              return {
                content: [
                  {
                    type: "text",
                    text: `<skill_file skill="${skill.name}" path="${target}">\n${content}\n</skill_file>`,
                  },
                ],
                details: { found: true, name: skill.name, path: target, baseDir: skill.baseDir },
              };
            } catch (error) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Error reading skill file "${target}": ${error instanceof Error ? error.message : String(error)}`,
                  },
                ],
                details: { found: true, name: skill.name, path: target, error: "read_failed" },
              };
            }
          }

          try {
            const raw = readFileSync(skill.filePath, "utf8");
            const body = stripFrontmatter(raw).trim();
            const payload = [
              `<skill name="${skill.name}" location="${skill.filePath}">`,
              `References and scripts are relative to ${skill.baseDir}.`,
              "",
              body,
              "</skill>",
            ].join("\n");
            return {
              content: [{ type: "text", text: payload }],
              details: { found: true, name: skill.name, filePath: skill.filePath, baseDir: skill.baseDir },
            };
          } catch (error) {
            return {
              content: [
                {
                  type: "text",
                  text: `Error reading SKILL.md at "${skill.filePath}": ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
              details: { found: true, name: skill.name, filePath: skill.filePath, error: "read_failed" },
            };
          }
        },
      });
    },
  };
}
