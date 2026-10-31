import { INJECT_REFERENCES_ENV } from "../../src/reference-settings";

/** Run with one environment variable set, restoring its previous value afterwards. */
export async function withEnv<T>(name: string, value: string, run: () => Promise<T>): Promise<T> {
	const previous = process.env[name];
	process.env[name] = value;
	try {
		return await run();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

/** The restore switch: referenced bodies are injected in full instead of listed. */
export function withInjectedReferences<T>(run: () => Promise<T>): Promise<T> {
	return withEnv(INJECT_REFERENCES_ENV, "1", run);
}
