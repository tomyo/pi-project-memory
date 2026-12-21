import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentState, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type BeforeAgentStartEvent,
	type BeforeAgentStartEventResult,
	createCodemodeExtension,
	createEventBus,
	createSyntheticSourceInfo,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionHandler,
	type ExtensionToolContext,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { relocateToolOutput } from "./child-tools.ts";

export interface ChildCodemodeOptions {
	mode: "on" | "only";
	inlineBudget?: number;
}

function unsupported(): never {
	throw new Error("This Pi API is unavailable in background codemode");
}

/** Register Pi's public codemode factory against a private, task-local tool registry. */
export function createChildCodemode(
	tools: AgentState["tools"],
	options: ChildCodemodeOptions,
	ctx: ExtensionContext,
	executeTool: ExtensionToolContext["executeTool"],
	scratchDir: string,
) {
	const sessionManager = SessionManager.inMemory(ctx.cwd);
	const sections: Record<string, string> = {};
	const sourceInfo = createSyntheticSourceInfo("<inline:project-memory>", { source: "inline" });
	const directTools = tools.map((tool) => ({ ...tool, exposure: "direct" as const, sourceInfo }));
	const getActiveTools = () => [...directTools.map((tool) => tool.name), "codemode"];
	let definition: Omit<ToolDefinition, "renderCall" | "renderResult"> | undefined;
	const registration: ExtensionAPI = {
		registerTool(tool) {
			definition = tool;
		},
		on(event, handler) {
			if (event !== "before_agent_start") unsupported();
			// Run only Pi's prompt hook against the fixed child tool list.
			const run = handler as ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
			run(
				{
					type: event,
					messageType: "user",
					prompt: "",
					systemPrompt: "",
					systemPromptOptions: {
						cwd: ctx.cwd,
						selectedTools: getActiveTools(),
						hiddenTools: [],
						toolSnippets: {},
						toolGuidelines: {},
						promptGuidelines: [],
						appendSystemPrompt: "",
						sections,
						contextFiles: [],
						skills: [],
					},
				},
				{ ...ctx, sessionManager },
			);
			return () => {};
		},
		getActiveTools,
		getAllTools: () => directTools,
		getPendingNamespaces: () => [],
		getSettings: () => ({ codemode: options }),
		appendEntry: (customType: string, data: unknown) => sessionManager.appendCustomEntry(customType, data),
		events: createEventBus(),
		registerCommand: unsupported,
		registerShortcut: unsupported,
		registerFlag: unsupported,
		getFlag: unsupported,
		registerMessageRenderer: unsupported,
		registerMarkdownTransformer: unsupported,
		registerEntryRenderer: unsupported,
		registerToolRenderer: unsupported,
		sendMessage: unsupported,
		sendUserMessage: unsupported,
		appendUsage: unsupported,
		setSessionName: unsupported,
		getSessionName: unsupported,
		setLabel: unsupported,
		exec: unsupported,
		registerPendingNamespace: unsupported,
		setActiveTools: unsupported,
		getCommands: unsupported,
		setModel: unsupported,
		getThinkingLevel: unsupported,
		setThinkingLevel: unsupported,
		registerProvider: unsupported,
		unregisterProvider: unsupported,
		registerMcpServer: unsupported,
		unregisterMcpServer: unsupported,
		getMcpServers: unsupported,
		registerVirtualModel: unsupported,
		unregisterVirtualModel: unsupported,
	};
	createCodemodeExtension({ ...options, models: false })(registration);
	if (!definition) throw new Error("Pi did not register its codemode tool");
	const native = definition;
	const codemode: AgentTool = {
		name: native.name,
		label: native.label,
		description: native.description,
		parameters: native.parameters,
		constrainedSampling: native.constrainedSampling,
		prepareArguments: native.prepareArguments,
		execute: async (id, params, signal, onUpdate) => {
			const result = await native.execute(id, params, signal, onUpdate, { ...ctx, sessionManager, tools, executeTool });
			const details = result.details as { fullOutputPath?: string } | undefined;
			const source = details?.fullOutputPath;
			if (source) {
				const target = join(scratchDir, `codemode-${randomUUID()}.txt`);
				await relocateToolOutput(result, source, target);
				details.fullOutputPath = target;
			}
			return result;
		},
	};
	const all = [...tools, codemode];
	const loadout = native.prepareLoadout?.({
		declared: all,
		callable: tools,
		registered: all,
		getExposure: (name) => (name === "codemode" ? "model-only" : "direct"),
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	});
	return {
		tools: all
			.filter((tool) => !loadout?.hiddenDeclarations?.includes(tool.name))
			.map((tool) => ({ ...tool, description: loadout?.descriptions?.[tool.name] ?? tool.description })),
		promptSection: sections.codemode ? `<codemode>\n${sections.codemode.trim()}\n</codemode>` : undefined,
	};
}

export function backgroundToolPrompt(
	tools: AgentState["tools"],
	codemode?: ChildCodemodeOptions,
	hasBash = tools.some((tool) => tool.name === "bash"),
): string {
	return [
		"## Background memory task tools",
		"Earlier tool inventories and tool-routing instructions describe the parent session. For this background task, use only the task tools listed below and follow their access restrictions. Other parent tools may remain declared for prompt-cache reuse, but calls to them will be denied. Continue following inherited user and project instructions.",
		...tools.map((tool) => `- ${tool.name}: ${tool.description}`),
		...(codemode
			? [
					`Codemode can call only this task's read, find, grep, write, ${hasBash ? "edit, and restricted bash" : "and edit"} tools. Their access, read-baseline, trust, and generation checks also apply inside scripts.${hasBash ? "" : " Shell access is unavailable in this run."} Store values last only for this background task.`,
					"Use codemode to batch independent calls with Promise.allSettled, chain dependent calls, or filter large results. Await every call whose result or effects are needed.",
				]
			: []),
	].join("\n\n");
}
