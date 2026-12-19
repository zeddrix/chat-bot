export class ToolLoopError extends Error {
	readonly code: 'STEP_LIMIT';

	constructor(code: 'STEP_LIMIT') {
		super(`tool loop failed: ${code}`);
		this.name = 'ToolLoopError';
		this.code = code;
	}
}
