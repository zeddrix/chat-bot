export class ToolLoopError extends Error {
    code;
    constructor(code) {
        super(`tool loop failed: ${code}`);
        this.name = 'ToolLoopError';
        this.code = code;
    }
}
