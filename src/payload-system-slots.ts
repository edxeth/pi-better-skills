/**
 * Bounded map of where pi-ai 1.3.0 puts the system prompt text in a wire
 * payload, verified against the installed dist/api/*.js builders:
 *
 * - openai-completions / mistral-conversations: `messages[0]` with role
 *   "system", or "developer" for reasoning models (same instruction text).
 * - openai-responses / azure-openai-responses: `input[0]`, same role split.
 * - anthropic-messages: `system` is an array of `{type:"text", text,
 *   cache_control?}` blocks; under OAuth, `system[0]` is the Claude Code
 *   identity and the prompt sits in `system[1]`.
 * - bedrock-converse: `system` is an array of `{text}` blocks followed by a
 *   `{cachePoint}` block.
 * - openai-codex-responses: `instructions` is a string.
 * - google-generative-ai / google-vertex: `config.systemInstruction` is a
 *   string.
 *
 * The pi-docs strip and the agent_skills re-assertion enforce their contracts
 * at before_provider_request, which runs after pi applies any
 * before_agent_start forced prompt (that projection replaces the leading
 * system message with flat text built from the base prompt, discarding every
 * context_with_system head edit). A payload holds at most one of the shapes
 * above; unknown shapes yield no slots and callers must fail open rather than
 * guess. This table is provider coupling by design: extend it only when pi-ai
 * adds or moves a system-text carrier, and keep every entry mechanical.
 */

interface PayloadTextSlot {
	/** Current text of the slot; undefined when the slot carries no text. */
	read(): string | undefined;
	/** Replace the slot's text in place, leaving sibling fields untouched. */
	write(text: string): void;
}

/** A slot over one string property of `holder`, which the caller checked holds a string. */
function propertySlot(holder: object, key: string): PayloadTextSlot {
	const target = holder as Record<string, string>;
	return {
		read: () => target[key],
		write: (text: string) => {
			target[key] = text;
		},
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object";
}

function firstElement(value: unknown): unknown {
	return Array.isArray(value) ? (value as unknown[])[0] : undefined;
}

/** A leading `{role, content}` instruction message; role varies by model, not by slot. */
function instructionMessageSlot(message: unknown): PayloadTextSlot | undefined {
	if (!isObject(message)) return undefined;
	if ((message.role !== "system" && message.role !== "developer") || typeof message.content !== "string") return undefined;
	return propertySlot(message, "content");
}

/** Text blocks of a `system` array. */
function systemBlockSlots(system: unknown): PayloadTextSlot[] {
	if (!Array.isArray(system)) return [];
	return (system as unknown[])
		.filter(
			(block): block is Record<string, unknown> => isObject(block) && typeof block.text === "string" && (block.type === undefined || block.type === "text"),
		)
		.map((block) => propertySlot(block, "text"));
}

/** Every system-text slot this payload shape exposes; empty for unknown shapes. */
export function payloadSystemSlots(payload: unknown): PayloadTextSlot[] {
	if (!isObject(payload)) return [];
	const slots: PayloadTextSlot[] = [];

	// openai-completions / mistral: messages[0]; openai-responses / azure: input[0].
	const byMessage = instructionMessageSlot(firstElement(payload.messages)) ?? instructionMessageSlot(firstElement(payload.input));
	if (byMessage) slots.push(byMessage);

	// anthropic-messages ({type:"text",text}) and bedrock-converse ({text});
	// anthropic OAuth puts a fixed identity block first, cachePoint blocks carry no text.
	slots.push(...systemBlockSlots(payload.system));

	// openai-codex-responses.
	if (typeof payload.instructions === "string") slots.push(propertySlot(payload, "instructions"));

	// google-generative-ai / google-vertex.
	const config = payload.config;
	if (isObject(config) && typeof config.systemInstruction === "string") slots.push(propertySlot(config, "systemInstruction"));

	return slots;
}
