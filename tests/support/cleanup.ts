/**
 * Run the cleanup of a setup that failed, then rethrow the setup error. When
 * the cleanup throws as well, the setup error still wins: it names the cause.
 */
export function cleanupAndRethrow(cleanup: () => void, error: unknown): never {
	try {
		cleanup();
	} catch {
		// The setup error below is the one to report.
	}
	throw error;
}
