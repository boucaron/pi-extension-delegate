/**
 * Delegate Tool - hand a task to an in-process child session
 *
 * The child is a headless session created with `createAgentSession()` inside the parent's own
 * Node process: no fork, no child OS process. It gets a fresh message history, so its context is
 * engineered (system prompt + task) instead of inherited, and only its final text returns to the
 * parent transcript.
 *
 * Recursion is bounded by the depth passed at each call: a session at MAX_DEPTH refuses instead of
 * spawning, so a chain stops after four generations.
 *
 * Load: pi -e <this package directory>, or pi install <this package directory>
 */

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionToolContext,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_DEPTH = 3;

/**
 * Each session's depth, keyed by its session manager. The parent records a child's depth before
 * `createAgentSession()`, so the child reads its own depth with no race, no environment variable,
 * and no model-facing parameter. Keyed by session manager because that object is unique per session
 * and already present in every tool call.
 */
const sessionDepth = new WeakMap<object, number>();

/** Widget key for the live child activity view. */
const WIDGET_KEY = "delegate";

/** Footer status key for the delegation label. The footer prints status text, not the key, so the
 * label lives in the text itself. */
const STATUS_KEY = "delegate";

/** The child of the current or last delegation, keyed by the parent's session manager. */
interface ChildHandle {
	session: AgentSession;
	/** True while the child's run is in flight, so a message steers instead of starting a new turn. */
	running: boolean;
}

/**
 * The live child sessions, so `/child`, `/child-cancel` and `/child-log` can reach one after the tool
 * call has returned. Keyed by session manager for the same reason as `sessionDepth`: that object is
 * unique per session and available in every tool call and command context.
 */
const childSessions = new WeakMap<object, ChildHandle>();

type ChildMessage = AgentSession["state"]["messages"][number];

/** One message of a child transcript, as a readable line. */
function transcriptLine(message: ChildMessage): string | undefined {
	switch (message.role) {
		case "user": {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join(" ");
			return text ? `user: ${oneLine(text, 120)}` : undefined;
		}
		case "assistant": {
			const parts = message.content.map((part) => {
				if (part.type === "text") return oneLine(part.text, 80);
				if (part.type === "thinking") return `~ thinking ${oneLine(part.thinking, 80)}`;
				return `> ${part.name}`;
			});
			const failed = message.errorMessage ? ` (error: ${oneLine(message.errorMessage, 80)})` : "";
			return parts.length > 0 ? `assistant${failed}: ${parts.join(" | ")}` : undefined;
		}
		case "toolResult": {
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" ");
			const status = message.isError ? "x" : "v";
			return `${status} ${message.toolName} ${oneLine(text, 120)}`;
		}
		default:
			return `${message.role}: (not rendered)`;
	}
}

/** One display line: whitespace flattened, trimmed to `max` characters. */
function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Preview of a tool call's arguments. The useful part is usually one field (`command`, `path`),
 * so pick it instead of dumping the whole object. `task` is a nested delegate call.
 */
function argPreview(args: unknown): string {
	const record = (args ?? {}) as Record<string, unknown>;
	for (const key of ["command", "path", "pattern", "file_path", "query", "task"]) {
		const value = record[key];
		if (typeof value === "string") return value;
	}
	return JSON.stringify(record);
}

/** The task a nested delegate call was given, when its arguments carry one. */
function delegatedTask(args: unknown): string | undefined {
	const record = (args ?? {}) as Record<string, unknown>;
	return typeof record.task === "string" ? record.task : undefined;
}

/**
 * Text of a tool's partial result, when it carries any. Tool output is untyped (`any` on the wire),
 * so this is a trust-boundary read: strings and `{ output }` are what the streaming tools send.
 */
function partialText(partialResult: unknown): string {
	if (typeof partialResult === "string") return partialResult;
	if (typeof partialResult !== "object" || partialResult === null) return "";
	const record = partialResult as { content?: unknown; output?: unknown };
	if (Array.isArray(record.content)) {
		return record.content
			.filter((part): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text")
			.map((part) => part.text)
			.join("");
	}
	return typeof record.output === "string" ? record.output : "";
}

/** One line of the child's activity: a thinking or reply fragment, or a tool call. */
type ActivityEntry =
	| { kind: "thinking"; text: string }
	| { kind: "reply"; text: string }
	| { kind: "call"; name: string; args: string; output?: string; done: boolean; failed: boolean; ms?: number };

/**
 * Lines the widget may show. The TUI keeps the first of what an extension sends and appends
 * "... (widget truncated)" past that, so the panel is sized to fit: older lines are dropped here and the
 * newest stays visible. InteractiveMode.MAX_WIDGET_LINES is private and undocumented, so this mirrors it.
 */
const WIDGET_LINE_LIMIT = 10;

/** Entries kept for one run. Drawing shows the last few lines; this bound is what stops a long child from growing memory without limit. */
const MAX_ENTRIES = 200;

/** Last line of a text fragment, which is the part a one-line panel can show. */
function lastLine(text: string): string {
	const lines = text.trimEnd().split("\n");
	return lines[lines.length - 1] ?? "";
}

/** One widget line for an entry, or undefined when there is nothing to show yet. Text is stored raw and shortened only here, so accumulation is not lost to the panel's width. */
function activityLine(entry: ActivityEntry): string | undefined {
	if (entry.kind === "thinking") return entry.text ? `~ thinking ${oneLine(lastLine(entry.text), 90)}` : undefined;
	if (entry.kind === "reply") return entry.text ? `> reply ${oneLine(lastLine(entry.text), 90)}` : undefined;
	const status = entry.done ? (entry.failed ? "x" : "v") : ".";
	const tail = entry.output ? ` | ${oneLine(lastLine(entry.output), 60)}` : "";
	const seconds = entry.done && entry.ms !== undefined ? ` (${(entry.ms / 1000).toFixed(1)}s)` : "";
	return `${status} ${entry.name} ${entry.args}${tail}${seconds}`;
}

/**
 * The widget showing what the child is doing. A tool call keeps the line it started on, while thinking
 * and reply move to the bottom when they change, so the panel ends with what the child is doing now.
 */
function createActivityView(ctx: ExtensionToolContext) {
	const entries = new Map<string, ActivityEntry>();
	let turns = 0;
	/** Drop the oldest entries past the bound, so the lines behind the panel stay bounded too. */
	const trim = () => {
		for (const key of entries.keys()) {
			if (entries.size <= MAX_ENTRIES) break;
			entries.delete(key);
		}
	};
	const show = () => {
		if (!ctx.hasUI) return;
		const lines = [...entries.values()].map(activityLine);
		const shown = lines.filter((line) => line !== undefined);
		const withTurn = turns > 1 ? [`turn ${turns}`, ...shown] : shown;
		// One line is reserved for the marker, so the panel never exceeds what the TUI keeps and its own
		// truncation note never appears. What scrolled off is counted here, and the newest line stays last.
		const visible = withTurn.slice(-(WIDGET_LINE_LIMIT - 1));
		const dropped = withTurn.length - visible.length;
		ctx.ui.setWidget(WIDGET_KEY, dropped > 0 ? [`... ${dropped} earlier`, ...visible] : visible);
	};
	const moveTo = (key: string, entry: ActivityEntry) => {
		entries.delete(key);
		entries.set(key, entry);
		trim();
		show();
	};

	return {
		turn(): void {
			turns += 1;
			show();
		},
		thinking(delta: string): void {
			const previous = entries.get("thinking");
			const text = previous?.kind === "thinking" ? previous.text : "";
			moveTo("thinking", { kind: "thinking", text: text + delta });
		},
		reply(text: string): void {
			moveTo("reply", { kind: "reply", text });
		},
		call(id: string, name: string, args: string): void {
			entries.set(id, { kind: "call", name, args: oneLine(args, 70), done: false, failed: false });
			trim();
			show();
		},
		output(id: string, output: string): void {
			const entry = entries.get(id);
			if (entry?.kind !== "call") return;
			entries.set(id, { ...entry, output });
			show();
		},
		done(id: string, output: string, failed: boolean, ms: number | undefined): void {
			const entry = entries.get(id);
			if (entry?.kind !== "call") return;
			entries.set(id, { ...entry, output: output || entry.output, done: true, failed, ms });
			show();
		},
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description: `Hand a task to a child session with its own context and return its final answer. A session at depth ${MAX_DEPTH} cannot delegate further.`,
		promptGuidelines: [
			"Use delegate for a self-contained task whose answer fits in a few paragraphs, so the parent transcript stays small.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "What the child should do. One focused job." }),
			expectation: Type.Optional(
				Type.String({ description: "What the caller wants back: shape, length, or fields." }),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const myDepth = sessionDepth.get(ctx.sessionManager) ?? 0;
			if (myDepth >= MAX_DEPTH) {
				return {
					content: [
						{ type: "text", text: `Depth limit reached (${MAX_DEPTH}); this session cannot delegate further.` },
					],
					details: { depth: myDepth, refused: true },
					isError: true,
				};
			}

			const childDepth = myDepth + 1;
			const childManager = SessionManager.inMemory(ctx.cwd);
			sessionDepth.set(childManager, childDepth);

			// One loader shape at every depth: the child discovers extensions from the agent dir and the
			// project exactly as the parent does, so the delegate tool reaches the child and every level
			// behaves the same. Built-in extensions are not included: they come from `extensionFactories`,
			// which only the CLI supplies, so the child's tool set follows the running pi's discovered
			// extensions rather than the parent's built-ins.
			const resourceLoader = new DefaultResourceLoader({ cwd: ctx.cwd, agentDir: getAgentDir() });
			// createAgentSession reads resourceLoader.getExtensions() as-is, and a fresh loader reports no
			// extensions until it is reloaded. Without this the child would run with no extensions at all:
			// no delegate tool (so no recursion) and no project context files.
			await resourceLoader.reload();

			// A child session builds its own model runtime, which only knows the built-in providers:
			// providers registered by extensions live in the parent's runtime. Copy those registrations
			// across, or a child on an extension-provided provider (a custom or llama.cpp model) fails
			// with "No API key found". Credentials come from the agent dir's auth.json, so the copied
			// provider ids resolve to the same keys the parent uses.
			const childRuntime = await ModelRuntime.create({});
			for (const providerId of ctx.modelRegistry.getRegisteredProviderIds()) {
				const provider = ctx.modelRegistry.getRegisteredNativeProvider(providerId);
				if (provider) {
					childRuntime.registerNativeProvider(provider);
					continue;
				}
				const config = ctx.modelRegistry.getRegisteredProviderConfig(providerId);
				if (config) childRuntime.registerProvider(providerId, config);
			}

			const { session: child } = await createAgentSession({
				sessionManager: childManager,
				resourceLoader,
				modelRuntime: childRuntime,
				cwd: ctx.cwd,
				// Passed explicitly so the child does not silently fall back to the parent's defaults.
				model: ctx.model,
				thinkingLevel: ctx.thinkingLevel,
			});

			// Reachable by the commands below until this session is replaced.
			const handle: ChildHandle = { session: child, running: true };
			childSessions.set(ctx.sessionManager, handle);

			// Live view of the child in the parent TUI: thinking, tool calls and reply in the order they
			// happen. The widget is display state, so none of it reaches the parent transcript, and it is
			// cleared when the run ends. Print mode has no editor, so the guard leaves headless runs alone.
			const view = createActivityView(ctx);

			// Footer label: what the child is working on and how deep it is. The level is an argument, because a
			// nested delegation reports the grandchild's depth from here: the child is headless and its own
			// extension has no UI to draw with, so createAgentSession gives it a no-op UI context.
			const showStatus = (what: string, level: number) => {
				if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `delegate: ${what} (L${level})`);
			};
			const taskPreview = oneLine(params.task, 30);
			showStatus(taskPreview, childDepth);
			let partial = "";
			const unsubscribe = child.subscribe((event) => {
				switch (event.type) {
					case "turn_start":
						view.turn();
						return;
					case "message_update": {
						if (event.assistantMessageEvent.type === "thinking_delta") {
							view.thinking(event.assistantMessageEvent.delta);
							return;
						}
						if (event.assistantMessageEvent.type !== "text_delta") return;
						partial += event.assistantMessageEvent.delta;
						view.reply(partial);
						onUpdate?.({
							content: [{ type: "text", text: partial }],
							details: { depth: childDepth, done: false },
						});
						return;
					}
					case "tool_execution_start": {
						view.call(event.toolCallId, event.toolName, argPreview(event.args));
						// The child's own delegate call arrives in this stream, so the parent draws the
						// grandchild's label while that run is in flight.
						if (event.toolName === "delegate") {
							const nested = delegatedTask(event.args);
							showStatus(nested === undefined ? taskPreview : oneLine(nested, 30), childDepth + 1);
						}
						return;
					}
					case "tool_execution_update": {
						const output = partialText(event.partialResult);
						if (output) view.output(event.toolCallId, output);
						return;
					}
					case "tool_execution_end":
						view.done(event.toolCallId, partialText(event.result), event.isError, event.durationMs);
						if (event.toolName === "delegate") showStatus(taskPreview, childDepth);
						return;
				}
			});

			// Abort is cooperative: the child shares this process, so cancelling asks it to stop
			// rather than killing anything.
			const onAbort = () => void child.abort();
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}

			// The child sees only its system prompt plus this instruction, so the return contract the
			// caller depends on has to travel with the task.
			const instruction = params.expectation
				? `${params.task}\n\nReturn format the caller expects:\n${params.expectation}`
				: params.task;

			let failed = false;
			try {
				await child.prompt(instruction);
			} catch (error) {
				failed = true;
				throw error;
			} finally {
				unsubscribe();
				signal?.removeEventListener("abort", onAbort);
				handle.running = false;
				// The run is over: drop the live view and the footer label so the parent shows only the result.
				// A failed run keeps both, because they are what shows what went wrong and how deep it got.
				if (ctx.hasUI && !failed) {
					ctx.ui.setWidget(WIDGET_KEY, undefined);
					ctx.ui.setStatus(STATUS_KEY, undefined);
				}
			}

			// The child session is left alive on purpose: nothing is written to disk (in-memory
			// manager), but the run can still be inspected or stopped afterwards.
			const text = child.getLastAssistantText();

			// A failed run has no usable final text, and the reason matters: an aborted child is the
			// user's doing, an errored one is the provider's.
			let stopReason: string | undefined;
			const messages = child.state.messages;
			for (let i = messages.length - 1; i >= 0; i--) {
				const message = messages[i];
				if (message.role !== "assistant") continue;
				stopReason = message.stopReason;
				break;
			}

			if (stopReason === "error") {
				return {
					content: [{ type: "text", text: text ?? partial }],
					details: { depth: childDepth, stopReason, partial: true },
					isError: true,
				};
			}

			return {
				content: [{ type: "text", text: text ?? "" }],
				details: { depth: childDepth, aborted: signal?.aborted === true },
			};
		},
	});

	// Interaction with the child while or after a delegation. Extension commands execute immediately,
	// even while the parent streams (agent-session.ts:2217, dispatched first at 2235 before any queueing),
	// so `/child` reaches a child whose run is still in flight.
	pi.registerCommand("child", {
		description: "Send a message to the child session: steer it while it runs, continue it afterwards",
		async handler(args, ctx) {
			const childHandle = childSessions.get(ctx.sessionManager);
			if (!childHandle) {
				ctx.ui.notify("No child session yet.", "warning");
				return;
			}
			const message = args.trim();
			if (!message) {
				ctx.ui.notify("Usage: /child <message>", "warning");
				return;
			}

			if (childHandle.running) {
				await childHandle.session.steer(message);
				ctx.ui.notify("Steered the child session.", "info");
				return;
			}

			await childHandle.session.prompt(message);
			const answer = childHandle.session.getLastAssistantText();
			ctx.ui.notify(answer ? oneLine(answer, 200) : "The child produced no text.", "info");
		},
	});

	pi.registerCommand("child-cancel", {
		description: "Stop the child session",
		async handler(_args, ctx) {
			const childHandle = childSessions.get(ctx.sessionManager);
			if (!childHandle) {
				ctx.ui.notify("No child session to stop.", "warning");
				return;
			}
			await childHandle.session.abort();
			ctx.ui.notify("Cancelled the child session.", "info");
		},
	});

	pi.registerCommand("child-log", {
		description: "Write the child session's transcript to a file to inspect it",
		async handler(_args, ctx) {
			const childHandle = childSessions.get(ctx.sessionManager);
			if (!childHandle) {
				ctx.ui.notify("No child session to read.", "warning");
				return;
			}
			const lines = childHandle.session.state.messages
				.map(transcriptLine)
				.filter((line): line is string => line !== undefined);
			const path = join(tmpdir(), `pi-child-${Date.now()}.md`);
			await writeFile(path, `# Child session\n\n${lines.join("\n")}\n`, "utf8");
			ctx.ui.notify(`Child transcript written to ${path}`, "info");
		},
	});
}
