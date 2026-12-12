import { auditPassthrough } from "../../core/src/audit.ts";
import { type LedgerpiConfig, redirectSkillAllowed } from "../../core/src/config.ts";
import { isGitRepo, isInWorkTree } from "../../core/src/git.ts";
import { MAX_REDIRECTS, redirectReason } from "../../core/src/redirect.ts";
import {
	type DshAgent,
	type DshCreatedAgent,
	type DshPluginContext,
	type DshRole,
	type DshSessionEvent,
	type DshToolExecution,
	LEDGER_TOOL,
	parentRoute,
} from "./dsh.ts";

/** The part of the service's activation the redirect reads. */
export type RedirectActivation = { active: true; cfg: LedgerpiConfig } | { active: false };

/** The tools whose calls the redirect may deny. */
const MUTATING_TOOLS: readonly string[] = ["edit", "write", "apply_patch"];

/**
 * What the redirect holds for an armed agent; an agent that is not in the map is idle.
 * Every armed agent counts its own blocks, so a child that reaches the cap does not
 * discharge the session that delegated to it.
 */
interface Armed {
	blocks: number;
	/** The armed agent that delegated to this one, absent for one armed by its own skill invocation. */
	parent?: string;
}

/**
 * The file a mutating call targets: `file_path` for `edit` and `write`, the session's
 * working directory for `apply_patch`, whose patch text names its own files. Undefined
 * when the call does not name a usable target.
 */
function mutationTarget(execution: DshToolExecution, cwd: string): string | undefined {
	if (execution.name === "apply_patch") return cwd;
	const args = execution.arguments;
	if (typeof args !== "object" || args === null) return undefined;
	const path = (args as { file_path?: unknown }).file_path;
	return typeof path === "string" && path !== "" ? path : undefined;
}

/**
 * Redirects the first inline edits of a session that was launched by a listed skill
 * into `ledger_solve`. A user skill invocation arms the session, an agent it delegates
 * to is armed with it, the guard denies up to `MAX_REDIRECTS` edits in a git work tree
 * per armed agent, and an agent is disarmed by a `ledger_solve` call, the end of its
 * turn, or the cap; disarming an agent disarms the agents armed under it. Every failure
 * inside the guard allows the call.
 *
 * @param ctx - The plugin context, for the agents, working directory and tools services.
 * @param children - The live ledger managers and workers, which are never armed.
 * @param activation - Whether the service runs now, with its config.
 * @returns `listen` for `session/event`, `created` for `agent/created` and `guard` for
 * `tools.guard`; the caller installs all three.
 */
export function createRedirect(
	ctx: DshPluginContext,
	children: ReadonlyMap<string, DshRole>,
	activation: () => RedirectActivation,
) {
	const armed = new Map<string, Armed>();

	/** Whether `id` may join the armed set: never a ledger child, and never an agent armed already. */
	function armable(id: string): boolean {
		return !children.has(id) && !armed.has(id);
	}

	/** Put `id` in the armed set counting its own blocks, with the armed agent that delegated to it as its parent. */
	function armAs(id: string, parent?: string): void {
		armed.set(id, parent === undefined ? { blocks: 0 } : { blocks: 0, parent });
	}

	/**
	 * Disarm `id` and, transitively, every agent armed under it: an armed child does not
	 * outlive the arming of the agent that delegated to it.
	 */
	function disarm(id: string): void {
		armed.delete(id);
		for (let pruned = true; pruned; ) {
			pruned = false;
			for (const [descendant, entry] of armed) {
				if (entry.parent === undefined || armed.has(entry.parent)) continue;
				armed.delete(descendant);
				pruned = true;
			}
		}
	}

	function arm(sessionId: string, skill: string | undefined): void {
		if (!armable(sessionId)) return;
		const state = activation();
		if (!state.active || state.cfg.autoTrigger !== "redirect") return;
		if (!redirectSkillAllowed(state.cfg, skill)) return;
		armAs(sessionId);
	}

	/**
	 * Arm a non-ledger agent that an armed session delegated to, so its edits are redirected
	 * while its parent is armed. An agent without that lineage, and one whose parent is not
	 * armed, is left alone. Never throws: a throwing `agent/created` listener would fail the
	 * creation and skip the listeners after it.
	 */
	function created(agent: DshCreatedAgent): void {
		try {
			if (!armable(agent.id)) return;
			const { origin, parentSession } = agent.session.header;
			if (origin !== "subagent" || typeof parentSession !== "string") return;
			if (!armed.has(parentSession)) return;
			armAs(agent.id, parentSession);
		} catch {}
	}

	function listen(session: { readonly id: string }, event: DshSessionEvent): void {
		try {
			if (event.type === "turn/end") disarm(session.id);
			else if (event.type === "user/message" && event.data.source.kind === "skill-invocation") {
				arm(session.id, event.data.source.name);
			}
		} catch {}
	}

	function decide(execution: DshToolExecution, agentId: string, state: Armed): string | undefined {
		const { name } = execution;
		if (name === LEDGER_TOOL) {
			disarm(agentId);
			return undefined;
		}
		if (!MUTATING_TOOLS.includes(name)) return undefined;
		const service = activation();
		if (!service.active || service.cfg.autoTrigger !== "redirect") {
			disarm(agentId);
			return undefined;
		}
		const agent: DshAgent | undefined = ctx.get("agents")?.get(agentId);
		if (agent === undefined) return undefined;
		const cwd = ctx.get("workingDirectory")?.get(agent.session) ?? agent.session.header.cwd;
		if (!cwd) return undefined;
		const target = mutationTarget(execution, cwd);
		if (target === undefined) return undefined;
		const inside = name === "apply_patch" ? isGitRepo(cwd) : isInWorkTree(cwd, target);
		if (!inside) return undefined;
		if (ctx.tools.get(LEDGER_TOOL, agent) === undefined) {
			disarm(agentId);
			return undefined;
		}
		if (state.blocks >= MAX_REDIRECTS) {
			disarm(agentId);
			const route = parentRoute(agent);
			auditPassthrough(
				service.cfg,
				{ entry: "redirect", harness: "dsh", session: agentId, provider: route.provider, model: route.model, cwd },
				null,
				"redirect-cap",
				0,
				0,
			);
			return undefined;
		}
		state.blocks += 1;
		return redirectReason(target);
	}

	function guard(execution: DshToolExecution): string | undefined {
		const agentId = execution.agent?.id;
		const state = agentId === undefined ? undefined : armed.get(agentId);
		if (agentId === undefined || state === undefined) return undefined;
		try {
			return decide(execution, agentId, state);
		} catch {
			return undefined;
		}
	}

	return { listen, guard, created };
}
