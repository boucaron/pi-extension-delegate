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
	type SessionEntry,
	SessionManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_DEPTH = 3;

/**
 * Each session's depth, keyed by its session manager. The parent records a child's depth before
 * `createAgentSession()`, so the child reads its own depth with no race, no environment variable,
 * and no model-facing parameter. Keyed by session manager because that object is unique per session
 * and already present in every tool call.
 */
const sessionDepth = new WeakMap<object, number>();

/**
 * What the delegations of one session tree cost: how many ran at every depth, and the tokens they spent.
 * A parent records a child's tally before `createAgentSession()` the way it records the child's depth, so
 * a nested delegation adds to the same object and the parent shows one total for the whole tree. Keyed by
 * session manager for the same reason as `sessionDepth`.
 */
interface DelegationTally {
	delegations: number;
	/** Tokens every delegation spent, counted the way the footer counts them. */
	totals: Tokens;
}

/**
 * The four token figures the footer shows. Pi's own `Usage` carries these plus a cost block, so a `Usage`
 * assigns to this without a cast, and the extension needs no import for a type pi does not export.
 */
interface Tokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

const sessionTally = new WeakMap<object, DelegationTally>();

/** The tally for a session: a root starts its own, a child finds the one its parent recorded. */
function tallyFor(sessionManager: object): DelegationTally {
	const existing = sessionTally.get(sessionManager);
	if (existing) return existing;
	const tally: DelegationTally = { delegations: 0, totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	sessionTally.set(sessionManager, tally);
	return tally;
}

/** Tokens a streamed message attributes to a model, or undefined when it names none. */
function tokensOfMessage(message: { role: string; usage?: Tokens }): Tokens | undefined {
	return message.role === "assistant" || message.role === "toolResult" ? message.usage : undefined;
}

/**
 * Tokens a session entry attributes to a model, or undefined when it names none: a streamed message, usage
 * recorded with `pi.appendUsage()`, or a compaction or branch summary. These are the shapes the footer
 * counts, so a delegation and the footer read spend the same way.
 */
function tokensOfEntry(entry: SessionEntry): Tokens | undefined {
	if (entry.type === "message") return tokensOfMessage(entry.message);
	if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return entry.usage;
	return undefined;
}

/** Add one figure set to the running totals; a message that names no tokens adds nothing. */
function addTokens(totals: Tokens, tokens: Tokens | undefined): void {
	if (tokens === undefined) return;
	totals.input += tokens.input;
	totals.output += tokens.output;
	totals.cacheRead += tokens.cacheRead;
	totals.cacheWrite += tokens.cacheWrite;
}

/** Token count for the footer: exact under a thousand, then one decimal with a k, then whole k and M. */
function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/**
 * One footer line: what every delegation at every depth has cost so far, read like the footer's own stats
 * (`↑` prompt tokens, `↓` completion tokens, same abbreviation as the line above it). The cache segment
 * appears only when something was served from cache, because a caching provider moves most of the prompt
 * there and a bare `↑` figure then reads far too small.
 */
function tallyLine(tally: DelegationTally): string {
	const cache = tally.totals.cacheRead + tally.totals.cacheWrite;
	const cachePart = cache > 0 ? ` · ${formatTokens(cache)} cache` : "";
	return `delegations ${tally.delegations} · ↑${formatTokens(tally.totals.input)} ↓${formatTokens(tally.totals.output)}${cachePart}`;
}

/** Widget key for the live child activity view. */
const WIDGET_KEY = "delegate";

/** Footer status key for the delegation label. The footer prints status text, not the key, so the
 * label lives in the text itself. */
const STATUS_KEY = "delegate";

/** Footer status key for the tally. Distinct from STATUS_KEY so the running label can clear while the
 * tally stays; the footer sorts statuses by key, so the tally prints after the label. */
const TALLY_KEY = "delegate-tally";

/** The live view of one child's activity, as `createActivityView()` below builds it. */
type ActivityView = ReturnType<typeof createActivityView>;

/** The child of the current or last delegation, keyed by the parent's session manager. */
interface ChildHandle {
	session: AgentSession;
	/** The child's session manager: the key its relay is registered under, so a replacement can drop it. */
	manager: SessionManager;
	/** True while the child's run is in flight, so a message steers instead of starting a new turn. */
	running: boolean;
	/** The view drawing the child, so `/child-detail` reaches it after the tool call returned. Undefined
	 * once the run ended and its panel was cleared, which is when there is nothing left to develop. */
	readonly view: ActivityView | undefined;
	/** Detach the tally subscriber. Called when the child is replaced or the parent session ends. */
	dispose(): void;
}

/**
 * The live child sessions, so `/child`, `/child-cancel` and `/child-log` can reach one after the tool
 * call has returned. Keyed by session manager for the same reason as `sessionDepth`: that object is
 * unique per session and available in every tool call and command context.
 */
const childSessions = new WeakMap<object, ChildHandle>();

/**
 * One thing a session observed about the session below it. A middle session has no screen of its own,
 * so what it sees only reaches the top by being passed up as these.
 */
type ActivityEvent =
	| { kind: "turn"; level: number }
	| { kind: "thinking"; level: number; text: string }
	| { kind: "reply"; level: number; text: string }
	| { kind: "call"; level: number; id: string; name: string; args: string }
	| { kind: "output"; level: number; id: string; output: string }
	| { kind: "done"; level: number; id: string; output: string; failed: boolean; ms: number | undefined };

/**
 * Where a level reports what it sees, keyed by the session manager of the session it reports about. A
 * parent registers its view under the child's manager before the child runs, and the child's own
 * extension instance holds that same manager as its own, so the grandchild's activity reaches the
 * parent's widget. Keyed by session manager for the reason `sessionDepth` gives, and the entry dies with
 * the session it names.
 */
const nestedRelay = new WeakMap<object, (event: ActivityEvent) => void>();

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

/** One line of the child's activity: a thinking or reply fragment, or a tool call. `level` is how far
 * below the parent's own session it happened, and lines past the first are indented so the panel reads as
 * a tree. */
type ActivityEntry =
	| { kind: "thinking"; level: number; text: string }
	| { kind: "reply"; level: number; text: string }
	| {
			kind: "call";
			level: number;
			name: string;
			args: string;
			output?: string;
			done: boolean;
			failed: boolean;
			ms?: number;
	  };

/**
 * Lines the widget may show. The TUI keeps the first of what an extension sends and appends
 * "... (widget truncated)" past that, so the panel is sized to fit: older lines are dropped here and the
 * newest stays visible. InteractiveMode.MAX_WIDGET_LINES is private and undocumented, so this mirrors it.
 */
const WIDGET_LINE_LIMIT = 10;

/** Entries kept for one run. Drawing shows the last few lines; this bound is what stops a long child from growing memory without limit. */
const MAX_ENTRIES = 200;

/** Lines one developed entry may take. The TUI cuts a string-array widget to ten lines and appends its own
 * note past that, so the developed view is a component instead, which the TUI does not cut. */
const DETAIL_LINES = 14;

/** Last line of a text fragment, which is the part a one-line panel can show. */
function lastLine(text: string): string {
	const lines = text.trimEnd().split("\n");
	return lines[lines.length - 1] ?? "";
}

/** A level below the child is marked, so nested activity sits under what the child itself is doing. */
function indent(line: string, level: number): string {
	return level > 1 ? `  ↳ ${line}` : line;
}

/** One widget line for an entry, or undefined when there is nothing to show yet. Text is stored raw and shortened only here, so accumulation is not lost to the panel's width. */
function activityLine(entry: ActivityEntry, theme: Theme): string | undefined {
	switch (entry.kind) {
		case "thinking":
			return entry.text
				? indent(`${theme.fg("thinkingText", "~ thinking")} ${oneLine(lastLine(entry.text), 90)}`, entry.level)
				: undefined;
		case "reply":
			return entry.text
				? indent(`${theme.fg("accent", "> reply")} ${oneLine(lastLine(entry.text), 90)}`, entry.level)
				: undefined;
		case "call": {
			const mark = entry.done ? (entry.failed ? "x" : "v") : ".";
			const status = theme.fg(entry.done ? (entry.failed ? "error" : "success") : "dim", mark);
			const tail = entry.output ? ` | ${oneLine(lastLine(entry.output), 60)}` : "";
			const seconds = entry.done && entry.ms !== undefined ? ` (${(entry.ms / 1000).toFixed(1)}s)` : "";
			return indent(`${status} ${theme.fg("toolTitle", entry.name)} ${entry.args}${tail}${seconds}`, entry.level);
		}
	}
}

/** The text a developed entry reads in full: a call's output once it has one, its arguments before that. */
function detailTextOf(entry: ActivityEntry): string {
	return entry.kind === "call" ? (entry.output ?? entry.args) : entry.text;
}

/** One line naming what the developed view shows: what happened, to what, and how far below the parent. */
function entryLabel(entry: ActivityEntry, theme: Theme): string {
	switch (entry.kind) {
		case "thinking":
			return `${theme.fg("thinkingText", "~ thinking")} (L${entry.level})`;
		case "reply":
			return `${theme.fg("accent", "> reply")} (L${entry.level})`;
		case "call": {
			const mark = entry.done ? (entry.failed ? "x" : "v") : ".";
			const status = theme.fg(entry.done ? (entry.failed ? "error" : "success") : "dim", mark);
			const seconds = entry.done && entry.ms !== undefined ? ` (${(entry.ms / 1000).toFixed(1)}s)` : "";
			return `${status} ${theme.fg("toolTitle", entry.name)} ${entry.args} (L${entry.level})${seconds}`;
		}
	}
}

/**
 * One entry's whole text over more lines than a string-array widget keeps, which is why it is a component.
 * The tail is the part happening now, so earlier lines are dropped and counted rather than scrolled past.
 */
function createDetailComponent(label: string, text: string, limit: number): Component {
	return {
		render(width: number): readonly string[] {
			const lines = wrapTextWithAnsi(text, Math.max(1, width)).filter((line) => line.trim() !== "");
			const tail = lines.slice(-limit);
			const dropped = lines.length - tail.length;
			return [
				truncateToWidth(label, width),
				...(dropped > 0 ? [truncateToWidth(`... ${dropped} earlier`, width)] : []),
				...tail,
			];
		},
		// Nothing is cached, so there is nothing to drop.
		invalidate(): void {},
	};
}

/**
 * The widget showing what the child is doing. A tool call keeps the line it started on, while thinking
 * and reply move to the bottom when they change, so the panel ends with what the child is doing now.
 */
function createActivityView(
	ctx: ExtensionToolContext,
	options: { level?: number; forward?: (event: ActivityEvent) => void } = {},
) {
	/** The depth of the session this view watches, counted from the parent's own session. */
	const level = options.level ?? 1;
	const entries = new Map<string, ActivityEntry>();
	let turns = 0;
	/** The entry written last, which is the one `/child-detail` develops. */
	let lastKey: string | undefined;
	/** True while the panel shows that entry's whole text instead of one line of it. */
	let developed = false;
	/** Drop the oldest entries past the bound, so the lines behind the panel stay bounded too. */
	const trim = () => {
		for (const key of entries.keys()) {
			if (entries.size <= MAX_ENTRIES) break;
			entries.delete(key);
		}
	};
	/** The newest entry, which is what the developed view reads. */
	const newest = (): ActivityEntry | undefined => (lastKey === undefined ? undefined : entries.get(lastKey));
	const show = () => {
		if (!ctx.hasUI) return;
		if (developed) {
			const entry = newest();
			if (entry) {
				// The factory receives the live theme from the TUI, so the developed view re-colors when the
				// theme changes without the extension having to redraw it.
				ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) =>
					createDetailComponent(entryLabel(entry, theme), detailTextOf(entry), DETAIL_LINES),
				);
				return;
			}
		}
		const lines = [...entries.values()].map((entry) => activityLine(entry, ctx.ui.theme));
		const shown = lines.filter((line) => line !== undefined);
		const withTurn = turns > 1 ? [ctx.ui.theme.fg("muted", `turn ${turns}`), ...shown] : shown;
		// One line is reserved for the marker, so the panel never exceeds what the TUI keeps and its own
		// truncation note never appears. What scrolled off is counted here, and the newest line stays last.
		const visible = withTurn.slice(-(WIDGET_LINE_LIMIT - 1));
		const dropped = withTurn.length - visible.length;
		ctx.ui.setWidget(
			WIDGET_KEY,
			dropped > 0 ? [ctx.ui.theme.fg("dim", `... ${dropped} earlier`), ...visible] : visible,
		);
	};
	/** Remember an entry as the newest one and draw it: this is the entry `/child-detail` develops. */
	const note = (key: string): void => {
		lastKey = key;
		trim();
		show();
	};
	/** Record an entry at the bottom: thinking and reply grow there, and a call starts there. */
	const moveTo = (key: string, entry: ActivityEntry): void => {
		entries.delete(key);
		entries.set(key, entry);
		note(key);
	};
	/** Record an entry where it is: a call keeps the line it started on while its output arrives. */
	const patch = (key: string, entry: ActivityEntry): void => {
		entries.set(key, entry);
		note(key);
	};

	/** Draw one observation. Call lines are keyed per level, so a grandchild's call does not overwrite the
	 * child's, and thinking and reply accumulate per level for the same reason. */
	const apply = (event: ActivityEvent): void => {
		switch (event.kind) {
			case "turn":
				turns += 1;
				show();
				return;
			case "thinking": {
				const key = `${event.level}:thinking`;
				const previous = entries.get(key);
				const text = previous?.kind === "thinking" ? previous.text : "";
				moveTo(key, { kind: "thinking", level: event.level, text: text + event.text });
				return;
			}
			case "reply":
				moveTo(`${event.level}:reply`, { kind: "reply", level: event.level, text: event.text });
				return;
			case "call": {
				const key = `${event.level}:${event.id}`;
				moveTo(key, {
					kind: "call",
					level: event.level,
					name: event.name,
					args: oneLine(event.args, 70),
					done: false,
					failed: false,
				});
				return;
			}
			case "output": {
				const key = `${event.level}:${event.id}`;
				const entry = entries.get(key);
				if (entry?.kind !== "call") return;
				patch(key, { ...entry, output: event.output });
				return;
			}
			case "done": {
				const key = `${event.level}:${event.id}`;
				const entry = entries.get(key);
				if (entry?.kind !== "call") return;
				patch(key, {
					...entry,
					output: event.output || entry.output,
					done: true,
					failed: event.failed,
					ms: event.ms,
				});
				return;
			}
		}
	};
	/** Draw an observation and hand it to the level above, which is where a session with no screen ends up
	 * reporting: without this the middle session sees the grandchild and nobody else does. */
	const observe = (event: ActivityEvent): void => {
		apply(event);
		options.forward?.(event);
	};

	return {
		turn(): void {
			observe({ kind: "turn", level });
		},
		thinking(delta: string): void {
			observe({ kind: "thinking", level, text: delta });
		},
		reply(text: string): void {
			observe({ kind: "reply", level, text });
		},
		call(id: string, name: string, args: string): void {
			observe({ kind: "call", level, id, name, args });
		},
		output(id: string, output: string): void {
			observe({ kind: "output", level, id, output });
		},
		done(id: string, output: string, failed: boolean, ms: number | undefined): void {
			observe({ kind: "done", level, id, output, failed, ms });
		},
		/** Show the newest entry over more lines, or back to the compact panel; true when it is developed. */
		toggleDeveloped(): boolean {
			developed = !developed;
			show();
			return developed;
		},
		/** The newest entry's whole text, which `/child-log` appends to the transcript file. */
		detailText(): string | undefined {
			const entry = newest();
			return entry === undefined ? undefined : detailTextOf(entry);
		},
		/** What a level below reported: drawn here, and passed on when this session reports upward too. */
		observe,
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

			const tally = tallyFor(ctx.sessionManager);
			const childDepth = myDepth + 1;
			const childManager = SessionManager.inMemory(ctx.cwd);
			sessionDepth.set(childManager, childDepth);
			// The same object travels down, so a grandchild's tokens land in the parent's total. Recorded
			// before the session exists, like the depth: the child's own extension instance would otherwise
			// find nothing and start a tally of its own that no parent ever reads.
			sessionTally.set(childManager, tally);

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

			// The replaced child loses its subscriber: two subscriptions on one tally would draw widget lines
			// for a session the parent no longer reaches. Its relay goes with it, or a sink still pointing at
			// the finished run's view keeps that view alive.
			const replaced = childSessions.get(ctx.sessionManager);
			replaced?.dispose();
			if (replaced) nestedRelay.delete(replaced.manager);

			const { session: child } = await createAgentSession({
				sessionManager: childManager,
				resourceLoader,
				modelRuntime: childRuntime,
				cwd: ctx.cwd,
				// Passed explicitly so the child does not silently fall back to the parent's defaults.
				model: ctx.model,
				thinkingLevel: ctx.thinkingLevel,
			});

			// Live view of the child in the parent TUI: thinking, tool calls and reply in the order they
			// happen. The widget is display state, so none of it reaches the parent transcript, and it is
			// cleared when the run ends. Print mode has no editor, so the guard leaves headless runs alone.
			// This view watches the session this call creates, at that session's depth. A session that is
			// itself a child hands what it sees up: its parent registered a sink under this session's manager,
			// so the grandchild's activity reaches the parent's widget instead of stopping at a session with no
			// screen. A root session finds no sink and simply draws its own view.
			let view: ReturnType<typeof createActivityView> | undefined = createActivityView(ctx, {
				level: childDepth,
				forward: nestedRelay.get(ctx.sessionManager),
			});
			// Registered before the run, so the first grandchild event is already drawn, and under the child's
			// manager because that is the manager the child's own extension instance holds as its own.
			nestedRelay.set(childManager, (event) => view?.observe(event));

			// Footer label: what the child is working on and how deep it is. The level is an argument, because a
			// nested delegation reports the grandchild's depth from here: the child is headless and its own
			// extension has no UI to draw with, so createAgentSession gives it a no-op UI context.
			const showStatus = (what: string, level: number) => {
				if (ctx.hasUI)
					ctx.ui.setStatus(STATUS_KEY, `${ctx.ui.theme.fg("accent", "delegate")}: ${what} (L${level})`);
			};
			// Persistent counterpart: the tally stays on the footer while the parent is idle, because only an
			// extension reload or a session switch clears footer statuses. Redrawn after each run, so it also
			// picks up what a nested delegation spent while this run was in flight.
			const showTally = () => {
				if (ctx.hasUI) ctx.ui.setStatus(TALLY_KEY, ctx.ui.theme.fg("muted", tallyLine(tally)));
			};
			// Counted once the child exists, so a refused call delegated nothing, and before the subscription,
			// so the first event cannot draw a tally with no delegation counted.
			tally.delegations += 1;

			const taskPreview = oneLine(params.task, 30);
			showStatus(taskPreview, childDepth);
			let partial = "";
			// Streaming into the parent's tool result only means something while this call is running: a child
			// continued with `/child` has no caller to stream to.
			let streaming = true;
			const unsubscribe = child.subscribe((event) => {
				switch (event.type) {
					case "turn_start":
						// The finished run dropped the view, so a continued turn draws a fresh one.
						view ??= createActivityView(ctx);
						partial = "";
						view.turn();
						return;
					case "message_update": {
						if (event.assistantMessageEvent.type === "thinking_delta") {
							view?.thinking(event.assistantMessageEvent.delta);
							return;
						}
						if (event.assistantMessageEvent.type !== "text_delta") return;
						partial += event.assistantMessageEvent.delta;
						view?.reply(partial);
						if (!streaming) return;
						onUpdate?.({
							content: [{ type: "text", text: partial }],
							details: { depth: childDepth, done: false },
						});
						return;
					}
					case "tool_execution_start": {
						view?.call(event.toolCallId, event.toolName, argPreview(event.args));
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
						if (output) view?.output(event.toolCallId, output);
						return;
					}
					case "tool_execution_end":
						view?.done(event.toolCallId, partialText(event.result), event.isError, event.durationMs);
						if (event.toolName === "delegate") {
							showStatus(taskPreview, childDepth);
							// The nested run has ended, so its tokens are in the shared tally: draw them now
							// instead of waiting for this child's next message.
							showTally();
						}
						return;
					case "message_end": {
						// Per message, so a retry is counted and a child continued with `/child` adds only what
						// that turn spent instead of its whole history. Tool results carry usage when a tool ran
						// a model itself, and pi's footer counts those too.
						const tokens = tokensOfMessage(event.message);
						if (tokens === undefined) return;
						addTokens(tally.totals, tokens);
						// Redrawn per message rather than per token: the footer is only asked to render once
						// per call, so a live figure costs one render per message, not per delta.
						showTally();
						return;
					}
					case "entry_appended": {
						// Spend that is not a streamed message: a compaction or branch summary inside the child,
						// or usage an extension in the child recorded with pi.appendUsage().
						const tokens = tokensOfEntry(event.entry);
						if (tokens === undefined) return;
						addTokens(tally.totals, tokens);
						showTally();
						return;
					}
				}
			});

			// Reachable by the commands below until this session is replaced. The subscriber outlives the run:
			// `/child` continues this session afterwards, and what it spends still belongs to the tally.
			// The view is read through a getter, because the run replaces it when it ends and a continued turn
			// draws a fresh one: `/child-detail` has to follow whichever view is live.
			const handle: ChildHandle = {
				session: child,
				manager: childManager,
				running: true,
				get view() {
					return view;
				},
				dispose: unsubscribe,
			};
			childSessions.set(ctx.sessionManager, handle);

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
				signal?.removeEventListener("abort", onAbort);
				handle.running = false;
				streaming = false;
				// The view goes with the run; the next turn of a continued child draws its own. The relay stays:
				// a `/child` turn afterwards still reports into the panel that turn draws.
				view = undefined;
				// A failed run spent tokens too, so the tally is drawn either way.
				showTally();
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

	// The panel shows one line per entry, which is too little to tell a slow step from a stuck one. This
	// develops the newest entry over more lines, and works while the child runs or after it ended.
	pi.registerCommand("child-detail", {
		description: "Develop the newest child line in full, or back to the compact panel",
		async handler(_args, ctx) {
			const view = childSessions.get(ctx.sessionManager)?.view;
			if (!view) {
				ctx.ui.notify("No child activity to develop.", "warning");
				return;
			}
			const developed = view.toggleDeveloped();
			ctx.ui.notify(developed ? "Showing the newest child line in full." : "Back to the compact panel.", "info");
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
			// One line per message, so the entry the panel develops goes at the end with its whole text: the part
			// that does not fit a line is what a reader came for. Only while a view is live, since the panel is
			// cleared when the run ends and there is no entry left to develop.
			const detail = childHandle.view?.detailText();
			const path = join(tmpdir(), `pi-child-${Date.now()}.md`);
			await writeFile(
				path,
				`# Child session\n\n${lines.join("\n")}${detail === undefined ? "" : `\n\n## Newest\n\n${detail}`}\n`,
				"utf8",
			);
			ctx.ui.notify(`Child transcript written to ${path}`, "info");
		},
	});

	// The child outlives its run so it can be steered or read afterwards, which keeps its tally subscriber
	// attached. Detach it when the parent session ends, or the child stays subscribed past its usefulness.
	pi.on("session_shutdown", (_event, ctx) => {
		const handle = childSessions.get(ctx.sessionManager);
		childSessions.delete(ctx.sessionManager);
		if (handle) nestedRelay.delete(handle.manager);
		handle?.dispose();
	});
}
