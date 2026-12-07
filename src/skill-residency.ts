import { buildSessionContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { contentText, normalizeSkillText, skillDocument, type SkillCatalog, type SkillDocument, type SkillRecord } from "./skill-catalog";
import { outputViews, skillLoadEvidence } from "./skill-load-evidence";

/**
 * Residency: persisted evidence that a skill body is in the transcript, plus
 * the in-flight reservations that keep parallel deliveries from appending the
 * same body twice. Reconciliation is anchor-first: each anchor resolves to the
 * catalog records it can own, and only those records' cached bodies are
 * validated. Results this extension transformed at delivery carry exact
 * recorded evidence instead (see recordDeliveredResult). Full-context
 * reconstruction stays for session load, compaction, tree navigation, and leaf
 * changes.
 */

export type SkillResidency = ReturnType<typeof createSkillResidency>;

type SessionContextMessage = ReturnType<typeof buildSessionContext>["messages"][number];

/** Where a delivered skill body can start: a generated <skill_context> directory or a <skill name location> wrapper. */
type DeliveryAnchor =
	| { kind: "directory"; directory: string; start: number; end: number }
	| { kind: "wrapper"; name: string; location: string; start: number; end: number };

/** `raw`: the model-visible text of a tool result as it persisted, before normalization. */
type ResidencyMessage = { text: string; anchors: DeliveryAnchor[]; toolCallId?: string; raw?: string };

function sessionMessageText(message: SessionContextMessage): string {
	if (message.role === "toolResult" && message.isError) return "";
	if ("content" in message) return contentText(message.content);
	if ("summary" in message) return message.summary;
	return "";
}

function residencyMessageFromText(raw: string, toolResult: boolean, toolCallId: string | undefined): ResidencyMessage | undefined {
	const text = normalizeSkillText(raw);
	if (!text) return undefined;
	return { text, anchors: deliveryAnchors(text), toolCallId, raw: toolResult ? raw : undefined };
}

/**
 * Derived residency data per session message object. For message entries pi's
 * buildSessionContext returns the stored message object itself, so an
 * unchanged message is normalized and scanned once; projected messages
 * (custom messages, summaries, context edits) are new objects per call and
 * simply miss. The result depends only on the message's text, whether it is a
 * tool result, and its tool call id; all are compared on every hit, so a
 * message changed in place recomputes.
 */
type ResidencyMessageCache = WeakMap<object, { raw: string; toolResult: boolean; toolCallId: string | undefined; value: ResidencyMessage | undefined }>;

function residencyMessage(message: SessionContextMessage, cache: ResidencyMessageCache): ResidencyMessage | undefined {
	const raw = sessionMessageText(message);
	const toolResult = message.role === "toolResult";
	const toolCallId = toolResult ? message.toolCallId : undefined;
	const cached = cache.get(message);
	if (cached && cached.raw === raw && cached.toolResult === toolResult && cached.toolCallId === toolCallId) return cached.value;
	const value = residencyMessageFromText(raw, toolResult, toolCallId);
	cache.set(message, { raw, toolResult, toolCallId, value });
	return value;
}

/** The delivery anchors of one normalized message text, in order. */
function deliveryAnchors(text: string): DeliveryAnchor[] {
	const anchors: DeliveryAnchor[] = [];
	for (const match of text.matchAll(/<skill_context> <skill_dir>([^<]+)<\/skill_dir>|<skill\b([^>]*)>/g)) {
		const anchor = anchorOfMatch(match);
		if (anchor) anchors.push(anchor);
	}
	return anchors;
}

/** The anchor one match of the anchor pattern names; undefined for a <skill> tag without both name and location. */
function anchorOfMatch(match: RegExpMatchArray): DeliveryAnchor | undefined {
	if (match.index === undefined) return undefined;
	const start = match.index;
	const end = start + match[0].length;
	if (match[1] !== undefined) return { kind: "directory", directory: match[1], start, end };
	const attributes = match[2] ?? "";
	const name = quotedAttribute(attributes, /\bname=(?:"([^"]+)"|'([^']+)')/);
	const location = quotedAttribute(attributes, /\blocation=(?:"([^"]+)"|'([^']+)')/);
	if (name === undefined || location === undefined) return undefined;
	return { kind: "wrapper", name, location, start, end };
}

/** The value of one attribute in double or single quotes; `pattern` captures each form in its own group. */
function quotedAttribute(attributes: string, pattern: RegExp): string | undefined {
	const match = attributes.match(pattern);
	return match?.[1] ?? match?.[2];
}

/**
 * True when one of a skill's body forms starts after its anchor's end and no
 * later than the next anchor's start.
 */
function bodyDeliveredAfter(text: string, doc: SkillDocument, anchorEnd: number, following: DeliveryAnchor | undefined): boolean {
	return [doc.normalizedBody, doc.passiveNormalizedBody].some((candidate) => {
		if (!candidate) return false;
		const bodyStart = text.indexOf(candidate, anchorEnd);
		// A later delivery anchor owns bodies that start after it. An
		// anchor-like literal at or inside this body does not truncate it.
		return bodyStart >= 0 && (!following || bodyStart <= following.start);
	});
}

/**
 * Matches complete delivered skill bodies in normalized message text.
 * Anchor-first: each anchor resolves to the catalog records it can own (a
 * wrapper binds name+location to one record; a directory binds every skill
 * rooted there, normally one), and only those records' cached bodies are
 * validated. A body counts only when it starts after its anchor and no later
 * than the next anchor, so evidence stays inside one delivery. `skip` names
 * skills the caller already credited, to save the body check.
 */
export function createDeliveredBodyMatcher(skills: Iterable<SkillRecord>) {
	const byBaseDir = new Map<string, SkillRecord[]>();
	const byWrapper = new Map<string, SkillRecord>();
	for (const skill of skills) {
		byWrapper.set(skill.name + "|" + skill.filePath, skill);
		const siblings = byBaseDir.get(skill.baseDir);
		if (siblings) siblings.push(skill);
		else byBaseDir.set(skill.baseDir, [skill]);
	}
	/** The catalog records one anchor can own. */
	function anchorSkills(anchor: DeliveryAnchor): SkillRecord[] {
		if (anchor.kind === "directory") return byBaseDir.get(anchor.directory) ?? [];
		const skill = byWrapper.get(anchor.name + "|" + anchor.location);
		return skill ? [skill] : [];
	}
	return function deliveredSkills(text: string, anchors: DeliveryAnchor[] = deliveryAnchors(text), skip?: (name: string) => boolean): SkillRecord[] {
		const found: SkillRecord[] = [];
		for (const [index, anchor] of anchors.entries()) {
			const following = anchors[index + 1];
			for (const skill of anchorSkills(anchor)) {
				if (skip?.(skill.name) || found.includes(skill)) continue;
				const doc = skillDocument(skill.filePath);
				if (doc && bodyDeliveredAfter(text, doc, anchor.end, following)) found.push(skill);
			}
		}
		return found;
	};
}

export function createSkillResidency(catalog: SkillCatalog) {
	let injectedSkillNames = new Set<string>();
	let reservedSkillNames = new Set<string>();
	let queuedSkillNames = new Set<string>();
	// Exact evidence for results this extension transformed at delivery: the
	// complete result text produced for a confirmed complete skill body, keyed
	// by tool call. Credit still requires the persisted non-error result with
	// that id to contain the recorded text and the source body to be unchanged,
	// so replaced or removed results cannot keep a claim alive. Entries survive
	// branch moves within the session and clear only with the session.
	let deliveredResults = new Map<string, { name: string; filePath: string; bodySnapshot: string; text: string }>();
	let reservationsByToolCall = new Map<string, Set<string>>();
	// Whole loads that delivery identified by what the call named, by tool call: a short body
	// below the strong-run threshold that `wholeBodiesShown` alone would not credit. Credit
	// still needs the persisted result with that id to show the unchanged body whole. Lost
	// with the extension instance (a reload), like `deliveredResults`.
	let shownWholeByToolCall = new Map<string, Array<{ name: string; filePath: string; bodySnapshot: string }>>();
	let messageCache: ResidencyMessageCache = new WeakMap();
	let reconciledSessionId: string | undefined;
	let reconciledLeafId: string | null | undefined;
	let reconciledSkills: Map<string, SkillRecord> | undefined;
	let activeSkill: SkillRecord | undefined;

	/**
	 * Skills whose whole body one persisted tool result shows, as printed or
	 * inside escaped strings (skill-load-evidence.ts), with a run strong enough
	 * to tell it from common text or with the skill's own frontmatter. Rebuilt
	 * from the session itself, so it survives an extension reload and follows
	 * later edits of the result: a body that a later handler removed no longer
	 * counts. Cached per result text and catalog.
	 */
	let wholeBodyCache: { docs: Array<[SkillRecord, SkillDocument | undefined]>; byText: Map<string, string[]> } | undefined;
	/** Start a reconciliation: the cache holds only while every catalog skill and parsed file is unchanged. */
	function syncWholeBodyCache(): void {
		const docs = [...catalog.skills.values()].map((skill): [SkillRecord, SkillDocument | undefined] => [skill, skillDocument(skill.filePath)]);
		const same =
			wholeBodyCache?.docs.length === docs.length &&
			docs.every(([skill, doc], index) => wholeBodyCache!.docs[index]![0] === skill && wholeBodyCache!.docs[index]![1] === doc);
		if (!same) wholeBodyCache = { docs, byText: new Map() };
	}
	function wholeBodiesShown(raw: string): string[] {
		if (!wholeBodyCache) syncWholeBodyCache();
		const cache = wholeBodyCache!;
		const cached = cache.byText.get(raw);
		if (cached) return cached;
		const views = outputViews(raw);
		const names = cache.docs.flatMap(([skill, doc]) => {
			const evidence = doc ? skillLoadEvidence(doc, views) : undefined;
			return evidence?.complete && (evidence.strong || evidence.withFrontmatter) ? [skill.name] : [];
		});
		cache.byText.set(raw, names);
		return names;
	}

	function hasKnown(name: string): boolean {
		return injectedSkillNames.has(name) || reservedSkillNames.has(name);
	}

	function reserve(name: string): boolean {
		if (hasKnown(name)) return false;
		reservedSkillNames.add(name);
		return true;
	}

	/**
	 * An API delivery owns its reservation until its skill message persists or
	 * the session is replaced. Turn, run, compaction, and tree resets keep it:
	 * the message can still be waiting in Pi's pending queue at those points.
	 */
	function reserveQueued(name: string): boolean {
		if (!reserve(name)) return false;
		queuedSkillNames.add(name);
		return true;
	}

	function isQueued(name: string): boolean {
		return queuedSkillNames.has(name);
	}

	/** Record skills a tool result shows whole, so its persisted result credits them (see `shownWholeByToolCall`). */
	function recordShownWhole(toolCallId: string, shown: ReadonlyArray<{ name: string; doc: SkillDocument }>): void {
		if (shown.length === 0) return;
		shownWholeByToolCall.set(
			toolCallId,
			shown.map(({ name, doc }) => ({ name, filePath: doc.filePath, bodySnapshot: doc.body })),
		);
	}

	/** Record what delivery actually produced for one complete skill result. */
	function recordDeliveredResult(toolCallId: string, name: string, doc: SkillDocument, text: string): void {
		deliveredResults.set(toolCallId, { name, filePath: doc.filePath, bodySnapshot: doc.body, text });
	}

	function releaseSkills(names: Iterable<string>): void {
		for (const name of names) reservedSkillNames.delete(name);
	}

	/** Release transient tool-result reservations; API deliveries keep theirs (see reserveQueued). */
	function releaseAll(): void {
		reservationsByToolCall = new Map();
		reservedSkillNames = new Set(queuedSkillNames);
	}

	function releaseToolCall(toolCallId: string): void {
		const names = reservationsByToolCall.get(toolCallId);
		reservationsByToolCall.delete(toolCallId);
		if (names) releaseSkills(names);
	}

	/** Store the reservations a delivered tool result owns until it persists; a second store for the same result adds to the first. */
	function persistReservations(toolCallId: string, names: Set<string>): void {
		const held = reservationsByToolCall.get(toolCallId);
		reservationsByToolCall.set(toolCallId, held ? new Set([...held, ...names]) : names);
	}

	/** Catalog changes invalidate the reconciliation fast path. */
	function invalidate(): void {
		reconciledSessionId = undefined;
	}

	function clear(): void {
		queuedSkillNames = new Set();
		deliveredResults = new Map();
		shownWholeByToolCall = new Map();
		wholeBodyCache = undefined;
		messageCache = new WeakMap();
		releaseAll();
		injectedSkillNames = new Set();
		activeSkill = undefined;
		invalidate();
	}

	/** True when the last reconciliation saw this session, leaf, and catalog. */
	function isReconciled(sessionId: string, leafId: string | null): boolean {
		return reconciledSessionId === sessionId && reconciledLeafId === leafId && reconciledSkills === catalog.skills;
	}

	/** The cataloged document of recorded evidence, while the skill's file and body are those the evidence recorded. */
	function unchangedDocument(evidence: { name: string; filePath: string; bodySnapshot: string }): SkillDocument | undefined {
		const skill = catalog.skills.get(evidence.name);
		const doc = skill?.filePath === evidence.filePath ? skillDocument(skill.filePath) : undefined;
		return doc && doc.body === evidence.bodySnapshot ? doc : undefined;
	}

	/**
	 * Exact delivered-result evidence: a transformed body matches neither
	 * cached document candidate, so credit the skill only when this same
	 * persisted result still carries the text delivery produced for it and
	 * the skill body is unchanged since.
	 */
	function creditDeliveredResult(message: ResidencyMessage, next: Set<string>): void {
		const delivered = message.toolCallId ? deliveredResults.get(message.toolCallId) : undefined;
		if (!delivered || next.has(delivered.name)) return;
		if (unchangedDocument(delivered) && message.text.includes(delivered.text)) next.add(delivered.name);
	}

	/** Credit the short whole loads delivery recorded for this tool result (see `shownWholeByToolCall`) that it still shows unchanged. */
	function creditShownWhole(toolCallId: string | undefined, raw: string, next: Set<string>): void {
		for (const shown of (toolCallId ? shownWholeByToolCall.get(toolCallId) : undefined) ?? []) {
			if (next.has(shown.name)) continue;
			const doc = unchangedDocument(shown);
			if (doc && skillLoadEvidence(doc, outputViews(raw))?.complete) next.add(shown.name);
		}
	}

	/** Add to `next` every skill whose body one persisted message holds. */
	function creditMessage(message: ResidencyMessage, next: Set<string>, deliveredSkills: ReturnType<typeof createDeliveredBodyMatcher>): void {
		for (const skill of deliveredSkills(message.text, message.anchors, (name) => next.has(name))) next.add(skill.name);
		creditDeliveredResult(message, next);
		if (message.raw === undefined) return;
		// A whole body a tool result shows without a delivery anchor, for example inside a JSON string.
		for (const name of wholeBodiesShown(message.raw)) next.add(name);
		creditShownWhole(message.toolCallId, message.raw, next);
	}

	/** Queued API deliveries whose skill message persisted give up their reservation. */
	function settleQueued(injected: Set<string>): void {
		for (const name of injected) {
			if (!queuedSkillNames.delete(name)) continue;
			reservedSkillNames.delete(name);
		}
	}

	function reconcile(ctx: ExtensionContext, resetTransient = false): void {
		const sessionId = ctx.sessionManager.getSessionId();
		const leafId = ctx.sessionManager.getLeafId();
		if (!resetTransient && isReconciled(sessionId, leafId)) return;

		if (resetTransient) {
			releaseAll();
			activeSkill = undefined;
		}

		const context = buildSessionContext(ctx.sessionManager.getBranch(), leafId);
		// Only persisted results end reservations. A message_end handler can await
		// or replace content, so releasing inside that chain reopens a parallel race.
		for (const message of context.messages) {
			if (message.role === "toolResult") releaseToolCall(message.toolCallId);
		}
		// Evidence stays inside one persisted message. This prevents an incomplete
		// anchor from claiming a matching body that appears in a later message.
		const messages = context.messages
			.map((message) => residencyMessage(message, messageCache))
			.filter((message): message is ResidencyMessage => message !== undefined);

		// Skill-first scanning would re-read and re-normalize every catalog body
		// per reconciliation; the matcher checks only the bodies anchors name.
		const deliveredSkills = createDeliveredBodyMatcher(catalog.skills.values());

		syncWholeBodyCache();
		const next = new Set<string>();
		for (const message of messages) creditMessage(message, next, deliveredSkills);

		injectedSkillNames = next;
		settleQueued(next);
		reconciledSessionId = sessionId;
		reconciledLeafId = leafId;
		reconciledSkills = catalog.skills;
	}

	return {
		hasKnown,
		reserve,
		reserveQueued,
		isQueued,
		recordDeliveredResult,
		recordShownWhole,
		releaseSkills,
		releaseAll,
		releaseToolCall,
		persistReservations,
		invalidate,
		clear,
		reconcile,
		get activeSkill() {
			return activeSkill;
		},
		set activeSkill(skill: SkillRecord | undefined) {
			activeSkill = skill;
		},
		/** Names whose bodies are delivered or reserved; staged to dedupe prompt expansion. */
		get stagedNames(): Set<string> {
			return new Set([...injectedSkillNames, ...reservedSkillNames]);
		},
	};
}
