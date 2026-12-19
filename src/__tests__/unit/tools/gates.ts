interface GateState {
	entered: Promise<void>;
	markEntered: () => void;
	released: Promise<void>;
	markReleased: () => void;
}

export interface Gates {
	enter: (key: string) => Promise<void>;
	entered: (key: string) => Promise<void>;
	release: (key: string) => void;
	releaseAll: () => void;
	log: () => readonly string[];
}

export function createGates(): Gates {
	const states = new Map<string, GateState>();
	const order: string[] = [];
	let closed = false;

	function stateOf(key: string): GateState {
		let state = states.get(key);
		if (state === undefined) {
			let markEntered: () => void = () => undefined;
			let markReleased: () => void = () => undefined;
			const entered = new Promise<void>((resolve) => {
				markEntered = resolve;
			});
			const released = new Promise<void>((resolve) => {
				markReleased = resolve;
			});
			state = { entered, markEntered, released, markReleased };
			states.set(key, state);
			if (closed) markReleased();
		}
		return state;
	}

	return {
		enter(key) {
			const state = stateOf(key);
			order.push(key);
			state.markEntered();
			return state.released;
		},
		entered: (key) => stateOf(key).entered,
		release: (key) => stateOf(key).markReleased(),
		releaseAll() {
			closed = true;
			for (const state of states.values()) state.markReleased();
		},
		log: () => [...order]
	};
}
