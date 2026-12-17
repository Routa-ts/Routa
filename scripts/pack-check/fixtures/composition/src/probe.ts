/** What the application did, in order. Both instances and their owner share it. */
export const trace: string[] = [];
export const events: string[] = [];
export const reported: string[] = [];

export function gate() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, wait };
}

export const entered = gate();
export const release = gate();
