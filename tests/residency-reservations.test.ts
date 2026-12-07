import { describe, expect, it } from "bun:test";
import { createSkillCatalog } from "../src/skill-catalog";
import { createSkillResidency } from "../src/skill-residency";

/**
 * Reservation state of tool results (src/skill-residency.ts). Invariant: every
 * name a result reserved stays reserved until that result is released, also
 * when the result stores reservations twice (a delivery plan, then the
 * references of skills it shows whole), and releasing one result never frees
 * a name another result holds.
 *
 * The repository has no property-based testing library, and adding one is the
 * user's decision. The op alphabet is small, so this test enumerates every
 * operation sequence up to a fixed length against an independent model; that
 * covers every interleaving of repeated stores, two results, and releases.
 */

type Op = { kind: "store"; id: string; names: string[] } | { kind: "release"; id: string } | { kind: "releaseAll" };

const IDS = ["call-a", "call-b"];
const NAMES = ["x", "y", "z"];
const OPS: Op[] = [
	...IDS.flatMap((id) => [["x"], ["y"], ["x", "z"]].map((names): Op => ({ kind: "store", id, names }))),
	...IDS.map((id): Op => ({ kind: "release", id })),
	{ kind: "releaseAll" },
];
const MAX_LENGTH = 4;

function* sequences(length: number): Generator<Op[]> {
	if (length === 0) {
		yield [];
		return;
	}
	for (const prefix of sequences(length - 1)) for (const op of OPS) yield [...prefix, op];
}

type Residency = ReturnType<typeof createSkillResidency>;
/** The independent model: the names each tool result holds. */
type Model = Map<string, Set<string>>;

function modelHeld(model: Model): Set<string> {
	return new Set([...model.values()].flatMap((names) => [...names]));
}

/** Store one result's names in the residency the way delivery does, and in the model. */
function store(residency: Residency, model: Model, op: Extract<Op, { kind: "store" }>): void {
	// As delivery does: reserve each name, then store the names it got for this result.
	const claimed = new Set(op.names.filter((name) => residency.reserve(name)));
	if (claimed.size > 0) residency.persistReservations(op.id, claimed);
	const held = modelHeld(model);
	const gained = op.names.filter((name) => !held.has(name));
	if (gained.length > 0) model.set(op.id, new Set([...(model.get(op.id) ?? []), ...gained]));
}

/** Apply one op to the residency and to the model. */
function apply(residency: Residency, model: Model, op: Op): void {
	if (op.kind === "store") {
		store(residency, model, op);
	} else if (op.kind === "release") {
		residency.releaseToolCall(op.id);
		model.delete(op.id);
	} else {
		residency.releaseAll();
		model.clear();
	}
}

/** The first name the residency and the model disagree on, or undefined. */
function disagreement(residency: Residency, model: Model): string | undefined {
	const held = modelHeld(model);
	return NAMES.find((name) => residency.hasKnown(name) !== held.has(name));
}

describe("tool-result reservations", () => {
	it("hold every name a result reserved, across repeated stores, until that result is released", () => {
		let checked = 0;
		for (let length = 1; length <= MAX_LENGTH; length++) {
			for (const sequence of sequences(length)) {
				const residency = createSkillResidency(createSkillCatalog());
				const model: Model = new Map();
				for (const [step, op] of sequence.entries()) {
					apply(residency, model, op);
					const name = disagreement(residency, model);
					if (name !== undefined) {
						throw new Error("after step " + step + " of " + JSON.stringify(sequence) + ": " + name + " reserved=" + residency.hasKnown(name));
					}
				}
				checked++;
			}
		}
		expect(checked).toBe([1, 2, 3, 4].reduce((sum, length) => sum + OPS.length ** length, 0));
	});
});
