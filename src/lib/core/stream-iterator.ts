const finished: IteratorResult<never, undefined> = { done: true, value: undefined };

function ignore(): void {
	return;
}

export function createStreamIterator<T>(
	source: AsyncGenerator<T, void, undefined>,
	onClose: () => void
): AsyncIterableIterator<T> {
	let closed = false;
	let ended = false;
	let release: () => void = ignore;
	const closedSignal = new Promise<void>((resolve) => {
		release = resolve;
	});
	let queue: Promise<unknown> = Promise.resolve();

	function close(): void {
		if (closed) return;
		closed = true;
		if (!ended) {
			try {
				onClose();
			} catch {
				ignore();
			}
		}
		release();
		source.return(undefined).then(ignore, ignore);
	}

	async function step(): Promise<IteratorResult<T, undefined>> {
		if (closed || ended) return finished;
		let outcome: IteratorResult<T, void> | typeof finished;
		try {
			outcome = await Promise.race([source.next(), closedSignal.then(() => finished)]);
		} catch (error) {
			ended = true;
			if (closed) return finished;
			throw error;
		}
		if (outcome.done) {
			ended = true;
			return finished;
		}
		return { done: false, value: outcome.value };
	}

	const iterator: AsyncIterableIterator<T> = {
		next() {
			const result = queue.then(step);
			queue = result.then(ignore, ignore);
			return result;
		},
		return(value?: unknown) {
			close();
			return Promise.resolve({ done: true, value } as IteratorResult<T, unknown>);
		},
		throw(error?: unknown) {
			close();
			return Promise.reject(error);
		},
		[Symbol.asyncIterator]() {
			return iterator;
		}
	};
	return iterator;
}
