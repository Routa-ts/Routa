/** The Node listener owns cancellation independently of the transport's Request.signal. */
export const requestLifetimes = new WeakMap<
	Request,
	{
		signal: AbortSignal;
		isCancellation: (error: unknown) => boolean;
		cleaning: () => void;
		failed: () => void;
	}
>();
