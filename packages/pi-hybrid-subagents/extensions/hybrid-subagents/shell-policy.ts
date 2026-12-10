/**
 * Shared Deny-First Structured Shell Command Policy Engine
 *
 * Used by BOTH:
 * 1. `pi-hybrid-subagents` (`read-only` & `workspace-write` child guard)
 * 2. `pi-desktop` (`plan` mode enforcement & `regular` mode auto-approval)
 *
 * Philosophy (Blacklist-First with Lexical Parsing):
 * - Parse quotes, pipes (`|`), logical chains (`&&`, `||`, `;`, newlines), and safe null redirects (`2>&1`, `2>/dev/null`, `2>$null`).
 * - Recursively unwrap shell wrappers (`bash -c`, `sh -c`, `cmd /c`, `powershell -c`, `$(...)`).
 * - Block file mutations, output-to-file redirections, in-place edits, package writes, network uploads/downloads-to-disk,
 *   OS administration / privilege escalation / service / registry / disk / shutdown commands, and obvious inline-script file write APIs.
 * - Allow everything else (e.g. `python --version`, `node -v`, `Get-ChildItem | Select-Object`, `git branch`, `rg | head`, `python -c "print(1+1)"`).
 */

export type ShellPolicyCategory =
	| "redirection"
	| "obfuscation"
	| "file_mutation"
	| "system_admin"
	| "tool_mutation"
	| "inline_script_mutation"
	| "network_mutation";

export interface ShellPolicyDecision {
	allowed: boolean;
	command?: string;
	reason?: string;
	category?: ShellPolicyCategory;
}

const MAX_RECURSION_DEPTH = 3;

// ---------------------------------------------------------------------------
// 1. Command Blacklists (normalized lowercase executable basename without .exe/.cmd/.bat/.com)
// ---------------------------------------------------------------------------

const FILE_MUTATION_COMMANDS = new Set([
	// POSIX filesystem mutation & permission tools
	"rm", "rmdir", "mv", "cp", "mkdir", "touch", "ln", "unlink", "shred", "truncate",
	"dd", "install", "tee", "patch", "chmod", "chown", "chgrp", "chattr", "setfacl",
	"mkfifo", "mknod", "mktemp", "unzip", "gunzip", "bunzip2", "unxz", "unrar",
	// Windows CMD filesystem mutation & permission tools
	"del", "erase", "rd", "md", "move", "ren", "rename", "copy", "xcopy", "robocopy",
	"mklink", "attrib", "icacls", "cacls", "takeown", "compact", "cipher", "expand",
	"makecab", "fsutil", "subst", "replace",
	// PowerShell filesystem mutation cmdlets & aliases
	"remove-item", "ri",
	"new-item", "ni",
	"set-content", "sc",
	"add-content", "ac",
	"clear-content", "clc",
	"out-file",
	"copy-item", "cpi",
	"move-item", "mi",
	"rename-item", "rni",
	"set-item", "si",
	"clear-item", "cli",
	"set-itemproperty", "sp",
	"new-itemproperty",
	"remove-itemproperty", "rp",
	"clear-itemproperty", "clp",
	"set-acl",
	"export-csv", "export-clixml", "export-json",
	"compress-archive", "expand-archive",
	"unblock-file",
	"tee-object",
	"set-alias", "sal", "new-alias", "nal", "remove-alias",
]);

const SYSTEM_ADMIN_COMMANDS = new Set([
	// Power & session
	"shutdown", "reboot", "halt", "poweroff", "logoff",
	"restart-computer", "stop-computer", "suspend-computer",
	// Disk, partition & boot
	"format", "diskpart", "bcdedit", "bcdboot", "bootrec", "chkdsk", "sfc", "dism",
	"mountvol", "mkfs", "fdisk", "parted", "mount", "umount",
	"clear-disk", "initialize-disk", "format-volume", "new-partition", "remove-partition",
	"resize-partition", "set-partition",
	// Registry, service, firewall, scheduler, policy & privilege escalation
	"reg", "regedit", "regsvr32", "netsh", "schtasks", "at", "wmic", "setx",
	"auditpol", "secedit", "gpupdate", "vssadmin", "wbadmin",
	"sudo", "su", "runas", "doas", "pkexec",
	"set-executionpolicy",
	"start-service", "stop-service", "restart-service", "set-service", "new-service", "remove-service",
	"new-localuser", "remove-localuser", "set-localuser",
	"add-localgroupmember", "remove-localgroupmember",
	"new-scheduledtask", "register-scheduledtask", "unregister-scheduledtask",
	// Process termination & GUI / ShellExecute launchers
	"kill", "pkill", "killall", "taskkill", "stop-process", "spps",
	"start-process", "saps", "start", "invoke-item", "ii",
	"mshta", "rundll32", "wscript", "cscript", "msiexec",
]);

const SYSTEM_ADMIN_PS_PREFIXES = [
	"enable-", "disable-", "register-", "unregister-", "install-", "uninstall-",
	"add-windows", "remove-windows", "set-netfirewall", "new-netfirewall", "remove-netfirewall",
	"set-netip", "new-netip", "remove-netip", "set-dnsclient", "clear-dnsclient",
	"set-mppreference", "add-mppreference", "remove-mppreference",
];

const OBFUSCATION_COMMANDS = new Set(["eval", "invoke-expression", "iex"]);

const GIT_MUTATING_SUBCOMMANDS = new Set([
	"commit", "push", "pull", "fetch", "merge", "rebase", "cherry-pick",
	"checkout", "switch", "restore", "reset", "clean", "add", "rm", "mv",
	"apply", "am", "init", "clone", "gc", "prune", "repack", "revert",
	"bisect", "notes", "replace", "update-ref", "update-index", "filter-branch",
]);

const GIT_DIFF_SUBCOMMANDS = new Set(["diff", "log", "show"]);

const PKG_MUTATING_SUBCOMMANDS = new Set([
	"install", "i", "ci", "add", "remove", "rm", "uninstall", "un",
	"update", "up", "upgrade", "publish", "unpublish", "link", "unlink",
	"init", "create", "rebuild", "dedupe", "prune", "patch", "dlx", "exec",
	"sync", "download", "wheel",
]);

const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "cmd", "powershell", "pwsh"]);
const PREFIX_WRAPPERS = new Set(["env", "command", "time", "nice", "nohup"]);

// Inline Python / Node script mutation patterns (lightweight static guard for `-c` / `-e` snippets)
const PYTHON_MUTATION_RE =
	/\b(?:open\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]|write_text\s*\(|write_bytes\s*\(|os\.(?:remove|unlink|rmdir|removedirs|makedirs|mkdir|rename|replace|chmod|chown|system|popen|exec\w*|kill)\s*\(|shutil\.(?:rmtree|move|copy\w*)\s*\(|pathlib\.Path\([^)]*\)\.(?:unlink|rmdir|mkdir|touch|rename|replace|write_)|subprocess\.(?:run|Popen|call|check_call|check_output)\s*\(|winreg\b)/i;

const NODE_MUTATION_RE =
	/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|unlink(?:Sync)?|mkdir(?:Sync)?|rename(?:Sync)?|copyFile(?:Sync)?|cp(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|createWriteStream|child_process|execSync|execFileSync|spawnSync)\b/;

// Catastrophic guard for workspace-write mode (kept strictly destructive/admin focused)
const WORKSPACE_WRITE_DANGEROUS_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
	{ regex: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(?:\/|[a-z]:[\\/]|\$HOME|~|\*)/i, reason: "破坏性递归删除" },
	{ regex: /\b(?:del|erase|rmdir|rd)\b[^\r\n]*\/[sq][^\r\n]*[a-z]:[\\/]/i, reason: "破坏性 Windows 路径删除" },
	{ regex: /\bRemove-Item\b[^\r\n]*-Recurse[^\r\n]*c:[\\/]/i, reason: "禁止递归删除 C 盘目录" },
	{ regex: /(?:^|[;&|]\s*)(?:format(?:\.com)?|diskpart|bcdedit|bootrec|shutdown|reboot|restart-computer|stop-computer|regedit)\b/i, reason: "系统级管理或关机命令" },
	{ regex: /\bgit\s+push\b[^\r\n]*(?:--force|-f\b)/i, reason: "禁止强制 git push" },
	{ regex: /\bgit\s+reset\s+--hard\b/i, reason: "禁止 git reset --hard" },
	{ regex: /\bgit\s+clean\s+-[a-z]*f/i, reason: "禁止强制 git clean" },
	{ regex: /\b(?:mkfs|dd\s+if=|chmod\s+-R\s+777\s+\/)/i, reason: "破坏性文件系统命令" },
];

// ---------------------------------------------------------------------------
// 2. Lexical Helpers (Quote-Aware Splitting, Redirection Detection, Unwrapping)
// ---------------------------------------------------------------------------

function normalizeExecutableName(raw: string): string {
	const unquoted = stripOuterQuotes(raw).trim();
	const afterCall = unquoted.startsWith("&") && unquoted.length > 1 ? unquoted.slice(1).trim() : unquoted;
	const base = afterCall.split(/[\\/]/).pop() ?? "";
	const withoutDrive = /^[a-z]:/i.test(base) ? base.slice(2) : base;
	return withoutDrive.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

function stripOuterQuotes(token: string): string {
	if (token.length >= 2) {
		const first = token[0];
		const last = token[token.length - 1];
		if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
			return token.slice(1, -1);
		}
	}
	return token;
}

function isNullDeviceTarget(target: string): boolean {
	const cleaned = stripOuterQuotes(target.trim()).toLowerCase();
	return cleaned === "/dev/null" || cleaned === "$null" || cleaned === "nul" || cleaned === "nul:" || cleaned === "null";
}

interface ParsedCommandStructure {
	segments: string[][];
	subshells: string[];
	violation?: { reason: string; category: ShellPolicyCategory };
}

/**
 * Quote-aware tokenizer that splits compound commands by `|`, `&&`, `||`, `;`, `\n`,
 * extracts `$(...)` subshells for recursive checking, and detects any file-writing redirection.
 */
function parseCommandStructure(command: string, shell: string): ParsedCommandStructure {
	const isPowerShell = shell.toLowerCase().includes("powershell") || shell.toLowerCase().includes("pwsh");
	const segments: string[][] = [];
	const subshells: string[] = [];
	let currentSegment: string[] = [];
	let currentToken = "";
	let inSingle = false;
	let inDouble = false;
	let pendingRedirect: { op: string; fd: string } | null = null;

	const flushToken = (): { reason: string; category: ShellPolicyCategory } | undefined => {
		if (!currentToken) return undefined;
		const tok = currentToken;
		currentToken = "";
		if (pendingRedirect) {
			const redir = pendingRedirect;
			pendingRedirect = null;
			// Safe fd merge like `2>&1`, `1>&2` or discard to `/dev/null`, `$null`, `nul`
			if (tok === "&1" || tok === "&2" || isNullDeviceTarget(tok)) {
				return undefined;
			}
			return {
				reason: `只读模式禁止输出重定向写入文件（${redir.fd}${redir.op} ${tok}）。`,
				category: "redirection",
			};
		}
		currentSegment.push(tok);
		return undefined;
	};

	const flushSegment = (): { reason: string; category: ShellPolicyCategory } | undefined => {
		const err = flushToken();
		if (err) return err;
		if (pendingRedirect) {
			return { reason: "只读模式禁止不完整的输出重定向。", category: "redirection" };
		}
		if (currentSegment.length > 0) {
			segments.push(currentSegment);
			currentSegment = [];
		}
		return undefined;
	};

	const n = command.length;
	for (let i = 0; i < n; i++) {
		const ch = command[i];

		// Reject raw ASCII control characters (except \t, \r, \n)
		const code = ch.charCodeAt(0);
		if ((code < 0x20 && ch !== "\t" && ch !== "\r" && ch !== "\n") || code === 0x7f) {
			return { segments, subshells, violation: { reason: "命令包含非法控制字符。", category: "obfuscation" } };
		}

		if (inSingle) {
			currentToken += ch;
			if (ch === "'") {
				// PowerShell escapes single quotes inside single quotes as ''
				if (isPowerShell && command[i + 1] === "'") {
					currentToken += "'";
					i++;
				} else {
					inSingle = false;
				}
			}
			continue;
		}

		if (inDouble) {
			if (!isPowerShell && ch === "\\" && i + 1 < n) {
				currentToken += ch + command[i + 1];
				i++;
				continue;
			}
			if (isPowerShell && ch === "`" && i + 1 < n) {
				currentToken += ch + command[i + 1];
				i++;
				continue;
			}
			if (!isPowerShell && ch === "`") {
				return { segments, subshells, violation: { reason: "只读模式禁止反引号命令替换。", category: "obfuscation" } };
			}
			if (ch === "$" && command[i + 1] === "(") {
				const extracted = extractSubshell(command, i + 2, isPowerShell);
				if (!extracted) {
					return { segments, subshells, violation: { reason: "命令替换语法未闭合，拒绝放行。", category: "obfuscation" } };
				}
				subshells.push(extracted.inner);
				currentToken += command.slice(i, extracted.endIndex + 1);
				i = extracted.endIndex;
				continue;
			}
			currentToken += ch;
			if (ch === '"') inDouble = false;
			continue;
		}

		// Outside quotes
		if (ch === "'") {
			inSingle = true;
			currentToken += ch;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			currentToken += ch;
			continue;
		}

		// Backtick: Bash command substitution (block), PowerShell line continuation / escape
		if (ch === "`") {
			if (!isPowerShell) {
				return { segments, subshells, violation: { reason: "只读模式禁止反引号命令替换。", category: "obfuscation" } };
			}
			if (command[i + 1] === "\r" || command[i + 1] === "\n") {
				// PowerShell line continuation
				i++;
				if (command[i] === "\r" && command[i + 1] === "\n") i++;
				continue;
			}
			if (i + 1 < n) {
				currentToken += command[i + 1];
				i++;
				continue;
			}
		}

		// Subshell `$(...)`
		if (ch === "$" && command[i + 1] === "(") {
			const extracted = extractSubshell(command, i + 2, isPowerShell);
			if (!extracted) {
				return { segments, subshells, violation: { reason: "命令替换语法未闭合，拒绝放行。", category: "obfuscation" } };
			}
			subshells.push(extracted.inner);
			currentToken += command.slice(i, extracted.endIndex + 1);
			i = extracted.endIndex;
			continue;
		}

		// Process substitution `<(...)` / `>(...)`
		if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
			return { segments, subshells, violation: { reason: "只读模式禁止进程替换重定向。", category: "redirection" } };
		}

		// Whitespace
		if (ch === " " || ch === "\t") {
			const err = flushToken();
			if (err) return { segments, subshells, violation: err };
			continue;
		}

		// Comment outside quotes (`#` at token start)
		if (ch === "#" && !currentToken) {
			while (i < n && command[i] !== "\n") i++;
			const err = flushSegment();
			if (err) return { segments, subshells, violation: err };
			continue;
		}

		// Statement / pipeline separators: `;`, `\n`, `\r`, `|`, `||`, `&&`
		if (ch === ";" || ch === "\n" || ch === "\r") {
			const err = flushSegment();
			if (err) return { segments, subshells, violation: err };
			continue;
		}
		if (ch === "|") {
			const err = flushSegment();
			if (err) return { segments, subshells, violation: err };
			if (command[i + 1] === "|") i++;
			continue;
		}
		if (ch === "&" && command[i + 1] === "&") {
			const err = flushSegment();
			if (err) return { segments, subshells, violation: err };
			i++;
			continue;
		}

		// Output redirection: `>`, `>>`, `>|`, `1>`, `2>`, `&>`, `*>`
		if (ch === ">") {
			let fd = "";
			if (/^(?:[0-9]|&|\*)$/.test(currentToken)) {
				fd = currentToken;
				currentToken = "";
			} else {
				const err = flushToken();
				if (err) return { segments, subshells, violation: err };
			}
			let op = ">";
			if (command[i + 1] === ">" || command[i + 1] === "|") {
				op += command[i + 1];
				i++;
			}
			// Handle inline target immediately following `>` like `2>&1`, `2>/dev/null`, `>$null`, `>out.txt`
			pendingRedirect = { op, fd };
			continue;
		}

		// Bash backslash escape outside quotes
		if (!isPowerShell && ch === "\\" && i + 1 < n) {
			currentToken += command[i + 1];
			i++;
			continue;
		}

		currentToken += ch;
	}

	if (inSingle || inDouble) {
		return { segments, subshells, violation: { reason: "命令引号未闭合，拒绝放行。", category: "obfuscation" } };
	}

	const endErr = flushSegment();
	if (endErr) return { segments, subshells, violation: endErr };
	return { segments, subshells };
}

function extractSubshell(command: string, startIndex: number, isPowerShell: boolean): { inner: string; endIndex: number } | null {
	let depth = 1;
	let inSingle = false;
	let inDouble = false;
	for (let i = startIndex; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (!isPowerShell && ch === "\\" && i + 1 < command.length) { i++; continue; }
			if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") { inSingle = true; continue; }
		if (ch === '"') { inDouble = true; continue; }
		if (ch === "(") { depth++; continue; }
		if (ch === ")") {
			depth--;
			if (depth === 0) {
				return { inner: command.slice(startIndex, i), endIndex: i };
			}
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// 3. Per-Segment Blacklist Evaluator
// ---------------------------------------------------------------------------

function deny(reason: string, category: ShellPolicyCategory): ShellPolicyDecision {
	return { allowed: false, reason, category };
}

function isSimplePowerShellExpression(inner: string): boolean {
	// Allow harmless PowerShell string interpolations like `$($obj.Name)` or `$($arr.Count)` or `$($i + 1)`
	const trimmed = inner.trim();
	if (!trimmed) return true;
	return /^\$[A-Za-z_][A-Za-z0-9_.:[\]]*(?:\s*[+\-*/%]\s*[\w$."']+)*$/.test(trimmed);
}

function evaluateSegment(rawTokens: string[], shell: string, depth: number): ShellPolicyDecision {
	if (depth > MAX_RECURSION_DEPTH) {
		return deny("嵌套壳层命令过深，只读模式拒绝放行。", "obfuscation");
	}
	if (rawTokens.length === 0) return { allowed: true };

	// Strip leading PowerShell call operator `&`, env assignments `FOO=bar`, or prefix wrappers (`env`, `command`, `time`)
	let idx = 0;
	while (idx < rawTokens.length) {
		const raw = rawTokens[idx];
		const lit = stripOuterQuotes(raw);
		if (lit === "&") {
			idx++;
			continue;
		}
		// PowerShell variable assignment like `$x = ...` -> check RHS if it invokes commands? For `$var = cmd`, skip `$var` and `=`
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(lit)) {
			idx++;
			continue;
		}
		if (lit.startsWith("$") && rawTokens[idx + 1] === "=") {
			idx += 2;
			continue;
		}
		const norm = normalizeExecutableName(raw);
		if (PREFIX_WRAPPERS.has(norm)) {
			idx++;
			while (idx < rawTokens.length) {
				const arg = stripOuterQuotes(rawTokens[idx]);
				if (arg === "--") { idx++; break; }
				if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { idx++; continue; }
				break;
			}
			continue;
		}
		break;
	}

	const tokens = rawTokens.slice(idx);
	if (tokens.length === 0) return { allowed: true };

	const rawExe = tokens[0];
	const exe = normalizeExecutableName(rawExe);
	const args = tokens.slice(1).map(stripOuterQuotes);
	const argsLower = args.map((a) => a.toLowerCase());

	// 1. Obfuscation / dynamic eval
	if (OBFUSCATION_COMMANDS.has(exe)) {
		return deny(`只读模式禁止动态代码求值命令（${exe}）。`, "obfuscation");
	}

	// 2. Shell wrappers (`bash -c`, `cmd /c`, `powershell -c`) -> recursively evaluate inner command!
	if (SHELL_WRAPPERS.has(exe)) {
		if (argsLower.some((a) => /^-e(?:nc(?:odedcommand)?)?$/.test(a))) {
			return deny("只读模式禁止使用 Base64 编码命令（-EncodedCommand）。", "obfuscation");
		}
		// Check pure metadata queries like `powershell --version` / `bash --version`
		if (argsLower.length > 0 && argsLower.every((a) => /^(-v|--version|-h|--help|\/\?)$/.test(a))) {
			return { allowed: true };
		}
		const inner = extractWrappedCommand(exe, args);
		if (!inner) {
			return deny(`只读模式禁止运行无法静态解析的嵌套壳层命令（${exe}）。`, "obfuscation");
		}
		return evaluateReadOnlyInternal(inner, exe === "powershell" || exe === "pwsh" ? "powershell" : "bash", depth + 1);
	}

	// 3. Direct file write / delete / permission mutation commands
	if (FILE_MUTATION_COMMANDS.has(exe)) {
		return deny(`只读模式禁止文件修改或删除命令（${exe}）。`, "file_mutation");
	}

	// 4. OS administration, power, disk, registry, service, privilege escalation
	if (SYSTEM_ADMIN_COMMANDS.has(exe) || SYSTEM_ADMIN_PS_PREFIXES.some((p) => exe.startsWith(p))) {
		return deny(`只读模式禁止系统管理、提权或进程控制命令（${exe}）。`, "system_admin");
	}
	if (exe === "net") {
		const sub = argsLower[0] ?? "";
		if (!["view", "help", "statistics", "stats", "accounts", "config"].includes(sub)) {
			return deny(`只读模式禁止系统网络/账户管理命令（net ${sub}）。`, "system_admin");
		}
	}
	if (exe === "wevtutil" && argsLower.some((a) => a === "cl" || a === "clear-log" || a === "sl" || a === "set-log")) {
		return deny("只读模式禁止清理或修改系统事件日志。", "system_admin");
	}
	if (exe === "ipconfig" && argsLower.some((a) => /^\/(?:flushdns|registerdns|release|renew|setclassid)/.test(a))) {
		return deny("只读模式禁止修改网络配置（ipconfig）。", "system_admin");
	}

	// 5. Tool-specific mutating subcommands & flags
	if (exe === "git") {
		return evaluateGitSegment(args, argsLower);
	}

	if (exe === "sed" || exe === "gsed") {
		if (argsLower.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="))) {
			return deny("只读模式禁止 sed 原地修改文件（-i）。", "tool_mutation");
		}
		if (args.some((a) => /(?:^|[;\s])w\s+\S/.test(a))) {
			return deny("只读模式禁止 sed 写入文件指令。", "tool_mutation");
		}
	}

	if (exe === "perl" || exe === "ruby") {
		if (argsLower.some((a) => /^-[a-z]*i/.test(a))) {
			return deny(`只读模式禁止 ${exe} 原地修改文件（-i）。`, "tool_mutation");
		}
	}

	if (exe === "awk" || exe === "gawk" || exe === "mawk") {
		const joined = args.join(" ");
		if (/\bsystem\s*\(/.test(joined) || /(?:\s|^)>{1,2}\s*["']?[^\s"']+/.test(joined)) {
			return deny("只读模式禁止 awk 调用外部命令或写入文件。", "tool_mutation");
		}
	}

	if (exe === "sort" && argsLower.some((a) => a === "-o" || a.startsWith("--output"))) {
		return deny("只读模式禁止 sort 写入输出文件（-o）。", "tool_mutation");
	}

	if (exe === "find") {
		if (argsLower.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a))) {
			return deny("只读模式禁止 find 的删除/执行/输出文件参数。", "tool_mutation");
		}
	}

	if (exe === "rg") {
		if (argsLower.some((a) => a.startsWith("--pre") || a.startsWith("--hostname-bin"))) {
			return deny("只读模式禁止 rg 调用外部预处理程序。", "tool_mutation");
		}
	}

	if (exe === "tar") {
		const hasWriteFlag = argsLower.some((a) =>
			a === "--extract" || a === "--create" || a === "--append" || a === "--update" || a === "--delete" ||
			(/^-[a-z]+$/.test(a) && /[xcru]/.test(a)),
		);
		if (hasWriteFlag) {
			return deny("只读模式禁止 tar 解压或创建归档文件。", "file_mutation");
		}
	}

	if (exe === "7z" || exe === "7za" || exe === "7zr") {
		const sub = argsLower[0] ?? "";
		if (["a", "d", "e", "rn", "u", "x"].includes(sub)) {
			return deny(`只读模式禁止 7z 写入或解压操作（7z ${sub}）。`, "file_mutation");
		}
	}

	// Package managers
	if (exe === "npm" || exe === "pnpm" || exe === "yarn" || exe === "bun") {
		const sub = argsLower.find((a) => !a.startsWith("-")) ?? "";
		if (PKG_MUTATING_SUBCOMMANDS.has(sub)) {
			return deny(`只读模式禁止包管理器安装或修改操作（${exe} ${sub}）。`, "tool_mutation");
		}
		if (sub === "cache" && argsLower.includes("clean")) {
			return deny(`只读模式禁止清理包管理器缓存（${exe} cache clean）。`, "tool_mutation");
		}
		if (sub === "config" && argsLower.some((a) => a === "set" || a === "delete")) {
			return deny(`只读模式禁止修改 ${exe} 配置。`, "tool_mutation");
		}
	}

	if (exe === "npx" || exe === "pnpx" || exe === "bunx") {
		const tool = argsLower.find((a) => !a.startsWith("-")) ?? "";
		if (tool === "tsc") {
			return evaluateTscArgs(argsLower);
		}
		if (tool === "eslint" || tool === "prettier" || tool === "biome" || tool === "oxlint") {
			return evaluateLinterArgs(tool, argsLower);
		}
		if (!argsLower.every((a) => /^(-v|--version|-h|--help)$/.test(a))) {
			return deny(`只读模式禁止通过 ${exe} 执行可能下载或写入的工具（${tool || "unknown"}）。`, "tool_mutation");
		}
	}

	if (exe === "pip" || exe === "pip3" || exe === "uv") {
		const sub = argsLower.find((a) => !a.startsWith("-")) ?? "";
		if (PKG_MUTATING_SUBCOMMANDS.has(sub) || (exe === "uv" && argsLower.includes("install"))) {
			return deny(`只读模式禁止 Python 包安装或卸载操作（${exe} ${sub}）。`, "tool_mutation");
		}
	}

	if (exe === "winget" || exe === "choco" || exe === "scoop" || exe === "apt" || exe === "apt-get" || exe === "brew") {
		const sub = argsLower.find((a) => !a.startsWith("-")) ?? "";
		if (["install", "uninstall", "upgrade", "remove", "purge", "autoremove", "update", "reinstall"].includes(sub)) {
			return deny(`只读模式禁止系统包管理变更操作（${exe} ${sub}）。`, "system_admin");
		}
	}

	if (exe === "cargo") {
		const sub = argsLower.find((a) => !a.startsWith("-")) ?? "";
		if (["install", "uninstall", "publish", "add", "remove", "fix", "fmt", "clean"].includes(sub)) {
			return deny(`只读模式禁止 cargo 写入操作（cargo ${sub}）。`, "tool_mutation");
		}
	}

	// Compilers / formatters / linters
	if (exe === "tsc") {
		return evaluateTscArgs(argsLower);
	}
	if (["eslint", "ruff", "prettier", "biome", "gofmt", "rustfmt", "black", "isort", "autopep8"].includes(exe)) {
		return evaluateLinterArgs(exe, argsLower);
	}

	// Network mutations / file downloads
	if (exe === "scp" || exe === "sftp" || exe === "rsync") {
		return deny(`只读模式禁止远程文件传输命令（${exe}）。`, "network_mutation");
	}
	if (exe === "curl") {
		if (argsLower.some((a) =>
			a === "-o" || a === "-O" || a.startsWith("--output") || a === "--remote-name" ||
			a === "-t" || a === "--upload-file" || a === "-d" || a.startsWith("--data") ||
			a === "-f" || a === "--form",
		)) {
			return deny("只读模式禁止 curl 下载落盘或提交数据。", "network_mutation");
		}
		const methodIdx = argsLower.findIndex((a) => a === "-x" || a === "--request");
		if (methodIdx >= 0) {
			const m = (argsLower[methodIdx + 1] ?? "").toUpperCase();
			if (m && m !== "GET" && m !== "HEAD" && m !== "OPTIONS") {
				return deny(`只读模式禁止 curl 非只读请求方法（${m}）。`, "network_mutation");
			}
		}
	}
	if (exe === "wget") {
		const isSafeReadOnly = argsLower.includes("--spider") ||
			(argsLower.includes("-o") && argsLower[argsLower.indexOf("-o") + 1] === "-") ||
			argsLower.includes("-qo-");
		if (!isSafeReadOnly) {
			return deny("只读模式禁止 wget 下载文件到本地。", "network_mutation");
		}
	}
	if (exe === "invoke-webrequest" || exe === "iwr" || exe === "invoke-restmethod" || exe === "irm") {
		if (argsLower.some((a) => a === "-outfile" || a === "-out")) {
			return deny("只读模式禁止将网络响应写入本地文件（-OutFile）。", "network_mutation");
		}
		const mIdx = argsLower.indexOf("-method");
		if (mIdx >= 0) {
			const m = (argsLower[mIdx + 1] ?? "").toUpperCase();
			if (m && m !== "GET" && m !== "HEAD" && m !== "OPTIONS") {
				return deny(`只读模式禁止非只读 HTTP 方法（${m}）。`, "network_mutation");
			}
		}
	}

	// 6. Inline Python / Node script lightweight write-API scan (allows `python --version`, `python -c "print(...)"`, etc.)
	if (exe === "python" || exe === "python3" || exe === "py") {
		const mIdx = argsLower.indexOf("-m");
		if (mIdx >= 0 && argsLower[mIdx + 1] === "pip") {
			const pipSub = argsLower.slice(mIdx + 2).find((a) => !a.startsWith("-")) ?? "";
			if (PKG_MUTATING_SUBCOMMANDS.has(pipSub)) {
				return deny(`只读模式禁止 python -m pip ${pipSub}。`, "tool_mutation");
			}
		}
		const cIdx = argsLower.indexOf("-c");
		if (cIdx >= 0) {
			const code = args[cIdx + 1] ?? "";
			if (PYTHON_MUTATION_RE.test(code)) {
				return deny("只读模式拦截了包含文件写入、删除或子进程调用的 Python 内联脚本。", "inline_script_mutation");
			}
		}
	}

	if (exe === "node" || exe === "deno" || exe === "tsx") {
		const eIdx = argsLower.findIndex((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print");
		if (eIdx >= 0) {
			const code = args[eIdx + 1] ?? "";
			if (NODE_MUTATION_RE.test(code)) {
				return deny("只读模式拦截了包含文件写入、删除或子进程调用的 Node 内联脚本。", "inline_script_mutation");
			}
		}
	}

	// Ignore shell-specific benign check: nothing matched blacklist -> ALLOW!
	void shell;
	return { allowed: true };
}

function evaluateGitSegment(args: string[], argsLower: string[]): ShellPolicyDecision {
	// Skip global git flags (`-C <dir>`, `-c <k=v>`, `--no-pager`, `--git-dir=...`) to locate the subcommand
	let i = 0;
	while (i < argsLower.length) {
		const a = argsLower[i];
		if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
			i += 2;
			continue;
		}
		if (a.startsWith("-")) {
			i++;
			continue;
		}
		break;
	}
	const sub = argsLower[i] ?? "";
	const restLower = argsLower.slice(i + 1);

	if (!sub) return { allowed: true }; // e.g. `git --version` or `git --help`
	if (GIT_MUTATING_SUBCOMMANDS.has(sub)) {
		return deny(`只读模式禁止修改仓库状态的 git 命令（git ${sub}）。`, "tool_mutation");
	}
	if (restLower.some((a) => a.startsWith("--output") || a === "--ext-diff" || a === "--textconv" || a === "--open-files-in-pager")) {
		return deny("只读模式禁止 git 输出文件或外部差异程序选项。", "tool_mutation");
	}
	if (sub === "branch") {
		const mutatesBranch = restLower.some((a) =>
			["-d", "-m", "-c", "-f", "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream"].includes(a) ||
			a.startsWith("--set-upstream-to="),
		);
		// Also block creating a branch like `git branch new-branch` (positional non-flag arg when not `-l`/`--list`/`--contains`)
		const isListing = restLower.length === 0 || restLower.some((a) =>
			["-a", "--all", "-r", "--remotes", "-v", "-vv", "--list", "-l", "--show-current", "--contains", "--merged", "--no-merged"].includes(a),
		);
		if (mutatesBranch || !isListing) {
			return deny("只读模式仅允许查看 git 分支列表，禁止新建或删除分支。", "tool_mutation");
		}
	}
	if (sub === "tag") {
		const mutatesTag = restLower.some((a) => ["-a", "-s", "-u", "-d", "-f", "--annotate", "--sign", "--delete", "--force"].includes(a));
		const isListing = restLower.length === 0 || restLower.some((a) => a === "-l" || a === "--list" || a.startsWith("--contains"));
		if (mutatesTag || !isListing) {
			return deny("只读模式仅允许查看 git tag 列表，禁止创建或删除标签。", "tool_mutation");
		}
	}
	if (sub === "stash") {
		const stashSub = restLower[0] ?? "";
		if (stashSub !== "list" && stashSub !== "show") {
			return deny(`只读模式禁止 git stash ${stashSub || "push"}。`, "tool_mutation");
		}
	}
	if (sub === "remote") {
		const remSub = restLower[0] ?? "";
		if (remSub && !["-v", "--verbose", "show", "get-url"].includes(remSub)) {
			return deny(`只读模式禁止修改远程仓库配置（git remote ${remSub}）。`, "tool_mutation");
		}
	}
	if (sub === "config") {
		const isRead = restLower.some((a) =>
			["-l", "--list", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--show-origin", "--show-scope"].includes(a),
		);
		if (!isRead) {
			return deny("只读模式仅允许读取 git config，禁止修改配置。", "tool_mutation");
		}
	}
	if (sub === "worktree" && restLower[0] && restLower[0] !== "list") {
		return deny(`只读模式禁止修改 worktree（git worktree ${restLower[0]}）。`, "tool_mutation");
	}
	if (sub === "submodule" && restLower[0] && restLower[0] !== "status" && restLower[0] !== "summary") {
		return deny(`只读模式禁止修改子模块（git submodule ${restLower[0]}）。`, "tool_mutation");
	}
	void args;
	return { allowed: true };
}

function evaluateTscArgs(argsLower: string[]): ShellPolicyDecision {
	const safe = argsLower.some((a) =>
		a === "--noemit" || a === "--version" || a === "-v" || a === "--help" || a === "-h" || a === "--showconfig" || a === "--listfiles",
	);
	if (!safe) {
		return deny("只读模式执行 tsc 需携带 --noEmit（仅类型检查，不生成编译产物）。", "tool_mutation");
	}
	return { allowed: true };
}

function evaluateLinterArgs(tool: string, argsLower: string[]): ShellPolicyDecision {
	if (argsLower.some((a) => a === "--fix" || a === "--write" || a === "-w" || a === "--unsafe-fixes" || a === "--apply" || a === "--apply-unsafe")) {
		return deny(`只读模式禁止 ${tool} 自动修改代码文件（--fix / --write）。`, "tool_mutation");
	}
	if ((tool === "black" || tool === "isort" || tool === "rustfmt") && !argsLower.some((a) => a === "--check" || a === "--diff" || a === "--version" || a === "-v" || a === "--help")) {
		return deny(`只读模式运行 ${tool} 需附加 --check 或 --diff。`, "tool_mutation");
	}
	return { allowed: true };
}

function extractWrappedCommand(exe: string, args: string[]): string | undefined {
	const lower = args.map((a) => a.toLowerCase());
	if (exe === "cmd") {
		const idx = lower.findIndex((a) => a === "/c" || a === "/r" || a === "-c");
		if (idx < 0 || idx + 1 >= args.length) return undefined;
		return args.slice(idx + 1).join(" ");
	}
	if (exe === "powershell" || exe === "pwsh") {
		const idx = lower.findIndex((a) => a === "-c" || a === "-command" || a === "/c");
		if (idx < 0 || idx + 1 >= args.length) return undefined;
		return args.slice(idx + 1).join(" ");
	}
	// bash / sh / zsh / dash
	const idx = lower.findIndex((a) => a === "-c" || a === "-lc" || a === "-cl");
	if (idx < 0 || idx + 1 >= args.length) return undefined;
	return args[idx + 1];
}

function maybeRewriteSafeSingleCommand(command: string, segments: string[][]): string | undefined {
	if (segments.length !== 1) return undefined;
	const tokens = segments[0];
	if (tokens.length === 0) return undefined;
	const exe = normalizeExecutableName(tokens[0]);
	if (exe === "git" && tokens.length >= 2) {
		const parts = /^(\s*git)[ \t]+([a-z-]+)(?=[ \t]|$)/i.exec(command);
		if (parts && !GIT_MUTATING_SUBCOMMANDS.has(parts[2].toLowerCase())) {
			const diffFlags = GIT_DIFF_SUBCOMMANDS.has(parts[2].toLowerCase()) ? " --no-ext-diff --no-textconv" : "";
			return `${parts[1]} --no-pager --no-optional-locks -c core.fsmonitor=false -c log.showSignature=false ${parts[2]}${diffFlags}${command.slice(parts[0].length)}`;
		}
	}
	if (exe === "rg" && !tokens.some((t) => stripOuterQuotes(t) === "--no-config")) {
		return command.replace(/^(\s*rg)(?=[ \t]|$)/i, "$1 --no-config");
	}
	return undefined;
}

function evaluateReadOnlyInternal(command: string, shell: string, depth: number): ShellPolicyDecision {
	const trimmed = command.trim();
	if (!trimmed) return { allowed: true };
	if (depth > MAX_RECURSION_DEPTH) {
		return deny("嵌套命令层级过深，只读模式拒绝放行。", "obfuscation");
	}

	const parsed = parseCommandStructure(trimmed, shell);
	if (parsed.violation) {
		return deny(parsed.violation.reason, parsed.violation.category);
	}

	// Recursively check every `$(...)` subshell expression
	const isPs = shell.toLowerCase().includes("powershell") || shell.toLowerCase().includes("pwsh");
	for (const inner of parsed.subshells) {
		if (isPs && isSimplePowerShellExpression(inner)) continue;
		const subRes = evaluateReadOnlyInternal(inner, shell, depth + 1);
		if (!subRes.allowed) return subRes;
	}

	// Evaluate every pipeline / chain segment
	for (const seg of parsed.segments) {
		const res = evaluateSegment(seg, shell, depth);
		if (!res.allowed) return res;
	}

	const rewritten = depth === 0 ? maybeRewriteSafeSingleCommand(trimmed, parsed.segments) : undefined;
	return { allowed: true, ...(rewritten ? { command: rewritten } : {}) };
}

// ---------------------------------------------------------------------------
// 4. Public Entry Points
// ---------------------------------------------------------------------------

export function evaluateReadOnlyShellCommand(
	command: string,
	shell: string = "bash",
): ShellPolicyDecision {
	return evaluateReadOnlyInternal(command, shell, 0);
}

export function evaluateWorkspaceWriteShellCommand(command: string): ShellPolicyDecision {
	const trimmed = command.trim();
	for (const rule of WORKSPACE_WRITE_DANGEROUS_PATTERNS) {
		if (rule.regex.test(trimmed)) {
			return deny(`安全策略拦截：${rule.reason}`, "system_admin");
		}
	}
	return { allowed: true };
}
