/** The API answered with an error. */
export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string,
		readonly details: unknown[] = [],
	) {
		super(message);
		this.name = "ApiError";
	}
}

/** The call ended on this side, by our deadline or by the MCP client, so the operation may still complete. */
export const clientAbort = (kind: "cancelled" | "timeout", message: string): Error => Object.assign(new Error(message), { clientAbort: kind });

/** A server error is never one of these, even when its message says "timed out". */
export function isClientAbort(e: unknown): boolean {
	return typeof (e as { clientAbort?: unknown })?.clientAbort === "string";
}
