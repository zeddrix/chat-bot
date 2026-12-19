function hasForbiddenChar(value) {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x20 || code === 0x7f || code === 0x5c)
            return true;
    }
    return false;
}
export function safeHref(value) {
    if (typeof value !== 'string' || value === '' || hasForbiddenChar(value))
        return undefined;
    if (value.startsWith('https://'))
        return value;
    if (value.startsWith('/') && !value.startsWith('//'))
        return value;
    return undefined;
}
