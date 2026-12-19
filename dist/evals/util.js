export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function assertEvalCases(cases) {
    if (!Array.isArray(cases))
        throw new TypeError('cases must be an array');
    const seen = new Set();
    for (const entry of cases) {
        if (!isRecord(entry) ||
            typeof entry.id !== 'string' ||
            !entry.id ||
            typeof entry.query !== 'string' ||
            !Array.isArray(entry.expected) ||
            !entry.expected.every((id) => typeof id === 'string' && id.length > 0) ||
            (entry.category !== undefined && typeof entry.category !== 'string')) {
            throw new TypeError('every case needs an id, a query and an expected array of source ids');
        }
        if (seen.has(entry.id))
            throw new TypeError('case ids must be unique');
        seen.add(entry.id);
    }
    return cases;
}
