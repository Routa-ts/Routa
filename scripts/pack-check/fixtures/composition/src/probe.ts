import type { RoutaLogEvent } from "@routa-ts/core";

/** What the application did, in order. Both instances and their owner share it. */
export const trace: string[] = [];
export const events: RoutaLogEvent[] = [];
export const reported: string[] = [];

export function gate() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, wait };
}

/** One held request per instance. */
export const held = {
	first: { entered: gate(), unblock: gate() },
	second: { entered: gate(), unblock: gate() },
};
