export function parseBoundedJson(text, limits) {
    if (typeof text !== 'string' || text.length > limits.maxChars)
        return { ok: false, reason: 'size' };
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (inString) {
            if (escaped)
                escaped = false;
            else if (code === 0x5c)
                escaped = true;
            else if (code === 0x22)
                inString = false;
        }
        else if (code === 0x22) {
            inString = true;
        }
        else if (code === 0x7b || code === 0x5b) {
            depth += 1;
            if (depth > limits.maxDepth)
                return { ok: false, reason: 'depth' };
        }
        else if (code === 0x7d || code === 0x5d) {
            depth -= 1;
        }
    }
    try {
        return { ok: true, value: JSON.parse(text) };
    }
    catch {
        return { ok: false, reason: 'syntax' };
    }
}
