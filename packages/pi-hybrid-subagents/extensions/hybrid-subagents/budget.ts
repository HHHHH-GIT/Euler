import type { BudgetConfig, UsageTotals } from "./types.ts";
import { computeWeightedTokens, emptyUsage } from "./types.ts";

function formatCompactTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
	return String(Math.round(n));
}

/**
 * Build a transient (use-once-and-discard) tail budget prompt for a subagent turn.
 * - > 35% remaining: silent (returns null — zero interference, zero wasted tokens, zero cache impact).
 * - 15%..35% remaining: gentle convergence reminder.
 * - <= 15% remaining or softHandoffActive: strong structured handoff instruction.
 */
export function buildTransientBudgetNudge(
	usedWeighted: number,
	limitWeighted: number,
	softHandoffActive: boolean,
): string | null {
	if (!Number.isFinite(limitWeighted) || limitWeighted <= 0) return null;
	const used = Math.max(0, Math.round(usedWeighted));
	const remaining = Math.max(0, Math.round(limitWeighted - used));
	const remainingPct = Math.max(0, Math.min(100, Math.round((remaining / limitWeighted) * 100)));

	if (!softHandoffActive && remainingPct > 35) {
		return null;
	}

	if (softHandoffActive || remainingPct <= 15) {
		return [
			`<budget_status phase="handoff" used="${used}" limit="${limitWeighted}" remaining_pct="${remainingPct}">`,
			`【预算收尾交接】本轮加权等效 Token 已用 ${formatCompactTokens(used)} / ${formatCompactTokens(limitWeighted)}（仅剩 ${remainingPct}%，余量 ${formatCompactTokens(remaining)}）。`,
			softHandoffActive
				? "本回合已进入软上限交接阶段，探索与文件修改工具已禁用。请立即整理并输出简洁的结构化交接报告："
				: "预算即将耗尽，请立即停止新开探索分支或大范围修改，优先完成收尾并输出结构化交接报告：",
			"1. 已完成的工作与修改/产出的文件",
			"2. 尚未完成的任务项",
			"3. 当前卡点、关键证据与建议下一步",
			"</budget_status>",
		].join("\n");
	}

	return [
		`<budget_status phase="converge" used="${used}" limit="${limitWeighted}" remaining_pct="${remainingPct}">`,
		`【预算收口提醒】本轮加权等效 Token 已用 ${formatCompactTokens(used)} / ${formatCompactTokens(limitWeighted)}（剩余 ${remainingPct}%，余量 ${formatCompactTokens(remaining)}）。请停止发散式新探索，聚焦验证当前方案并尽快收敛落地。`,
		"</budget_status>",
	].join("\n");
}

/**
 * Shared tree-wide weighted-token budget & spawn admission ledger (pure Token control, no USD cap).
 */
export class BudgetLedger {
	private totalSpawns = 0;
	private activeRuns = 0;
	private usage: UsageTotals = emptyUsage();
	private warn80Delivered = false;

	constructor(private config: BudgetConfig) {}

	getConfig(): BudgetConfig {
		return { ...this.config };
	}

	updateLimits(
		partial: Partial<Pick<BudgetConfig, "maxTotalTokens" | "perRunWeightedTokens" | "maxConcurrent" | "maxAutoRenewals">>,
	): void {
		const { maxTotalTokens, perRunWeightedTokens, maxConcurrent, maxAutoRenewals } = partial;
		if (maxTotalTokens !== undefined && (!Number.isSafeInteger(maxTotalTokens) || maxTotalTokens < 0)) {
			throw new Error("Session weighted token cap must be a non-negative integer.");
		}
		if (perRunWeightedTokens !== undefined && (!Number.isSafeInteger(perRunWeightedTokens) || perRunWeightedTokens < 0)) {
			throw new Error("Per-run weighted token budget must be a non-negative integer.");
		}
		if (maxConcurrent !== undefined && (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)) {
			throw new Error("Max concurrent limit must be a positive integer.");
		}
		if (maxAutoRenewals !== undefined && (!Number.isSafeInteger(maxAutoRenewals) || maxAutoRenewals < 0 || maxAutoRenewals > 20)) {
			throw new Error("Max auto-renewals must be an integer between 0 and 20.");
		}
		this.config = {
			...this.config,
			...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
			...(perRunWeightedTokens !== undefined ? { perRunWeightedTokens } : {}),
			...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
			...(maxAutoRenewals !== undefined ? { maxAutoRenewals } : {}),
		};
		this.warn80Delivered = false;
	}

	canAdmitSpawn(): { ok: boolean; reason?: string } {
		if (this.totalSpawns >= this.config.maxSpawnsPerSession) {
			return {
				ok: false,
				reason: `Spawn limit reached (${this.totalSpawns}/${this.config.maxSpawnsPerSession}).`,
			};
		}
		return this.canAdmitRun();
	}

	canAdmitRun(): { ok: boolean; reason?: string } {
		if (this.activeRuns >= this.config.maxConcurrent) {
			return {
				ok: false,
				reason: `Max concurrent subagents reached (${this.activeRuns}/${this.config.maxConcurrent}). Wait for an active agent to finish first.`,
			};
		}
		const budgetCheck = this.checkUsageBudget();
		if (budgetCheck.exceeded) {
			return { ok: false, reason: budgetCheck.reason };
		}
		return { ok: true };
	}

	recordSpawnStart(): void {
		this.totalSpawns += 1;
		this.activeRuns += 1;
	}

	recordRunStart(): void {
		this.activeRuns += 1;
	}

	recordRunEnd(): void {
		this.activeRuns = Math.max(0, this.activeRuns - 1);
	}

	addUsageDelta(delta: Partial<UsageTotals>): void {
		this.usage.inputTokens += delta.inputTokens ?? 0;
		this.usage.outputTokens += delta.outputTokens ?? 0;
		this.usage.cacheReadTokens += delta.cacheReadTokens ?? 0;
		this.usage.cacheWriteTokens += delta.cacheWriteTokens ?? 0;
		this.usage.totalTokens += delta.totalTokens ?? 0;
		this.usage.weightedTokens = (this.usage.weightedTokens ?? 0) + (delta.weightedTokens ?? computeWeightedTokens(delta));
		this.usage.costUsd += delta.costUsd ?? 0;
	}

	checkUsageBudget(): { exceeded: boolean; warning?: string; reason?: string } {
		const weightedUsed = this.usage.weightedTokens ?? computeWeightedTokens(this.usage);
		if (this.config.maxTotalTokens > 0 && weightedUsed >= this.config.maxTotalTokens) {
			return {
				exceeded: true,
				reason: `全会话子代理总加权预算已达上限 (${formatCompactTokens(weightedUsed)} / ${formatCompactTokens(this.config.maxTotalTokens)} 等效 Token)`,
			};
		}
		const ratio = this.config.maxTotalTokens > 0 ? weightedUsed / this.config.maxTotalTokens : 0;
		return {
			exceeded: false,
			warning: ratio >= 0.8 ? `舰队总预算提醒：已消耗 ${Math.round(ratio * 100)}% (${this.formatShort()})。` : undefined,
		};
	}

	takeNotice(): string | undefined {
		const { reason, warning } = this.checkUsageBudget();
		if (reason || this.warn80Delivered) return reason;
		if (warning) this.warn80Delivered = true;
		return warning;
	}

	snapshot(): {
		totalSpawns: number;
		maxSpawns: number;
		activeRuns: number;
		maxConcurrent: number;
		usage: UsageTotals;
		maxTotalTokens: number;
		perRunWeightedTokens: number;
		maxAutoRenewals: number;
	} {
		return {
			totalSpawns: this.totalSpawns,
			maxSpawns: this.config.maxSpawnsPerSession,
			activeRuns: this.activeRuns,
			maxConcurrent: this.config.maxConcurrent,
			usage: { ...this.usage },
			maxTotalTokens: this.config.maxTotalTokens,
			perRunWeightedTokens: this.config.perRunWeightedTokens,
			maxAutoRenewals: this.config.maxAutoRenewals,
		};
	}

	formatShort(): string {
		const weightedUsed = this.usage.weightedTokens ?? computeWeightedTokens(this.usage);
		const tokenCap = this.config.maxTotalTokens > 0 ? formatCompactTokens(this.config.maxTotalTokens) : "unlimited";
		const perRun = this.config.perRunWeightedTokens > 0 ? formatCompactTokens(this.config.perRunWeightedTokens) : "unlimited";
		return `spawns ${this.totalSpawns}/${this.config.maxSpawnsPerSession} | active ${this.activeRuns}/${this.config.maxConcurrent} | weighted ${formatCompactTokens(weightedUsed)}/${tokenCap} (per-run ${perRun})`;
	}
}
