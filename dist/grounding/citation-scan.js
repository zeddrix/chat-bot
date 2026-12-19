const RUN = /(?<=^|[\s.,;:!?()"'’”…])(?:\[\d{1,3}(?:[ \t]*,[ \t]*\d{1,3})*\])+(?!\()/gmu;
const GROUP = /\[([^\]]*)\]/g;
const KNOWN = /^[1-9]\d{0,2}$/;
const FENCE = '```';
export function scanCitations(text) {
    const runs = [];
    const segments = text.split(FENCE);
    let offset = 0;
    segments.forEach((segment, index) => {
        if (index % 2 === 0) {
            for (const match of segment.matchAll(RUN)) {
                runs.push({
                    start: offset + match.index,
                    end: offset + match.index + match[0].length,
                    text: match[0]
                });
            }
        }
        offset += segment.length + FENCE.length;
    });
    return runs;
}
function groupsOf(run) {
    return Array.from(run.matchAll(GROUP), (match) => (match[1] ?? '').split(',').map((token) => token.trim()));
}
function isKnown(token, count) {
    return KNOWN.test(token) && Number(token) <= count;
}
export function citedNumbers(text, count) {
    const found = new Set();
    for (const run of scanCitations(text)) {
        for (const group of groupsOf(run.text)) {
            for (const token of group) {
                if (isKnown(token, count))
                    found.add(Number(token));
            }
        }
    }
    return Array.from(found).sort((a, b) => a - b);
}
export function stripUnknownCitations(text, count) {
    const parts = [];
    let last = 0;
    let removed = 0;
    const trimTail = () => {
        while (parts.length > 0) {
            const tail = parts[parts.length - 1] ?? '';
            let end = tail.length;
            while (end > 0 && (tail[end - 1] === ' ' || tail[end - 1] === '\t'))
                end -= 1;
            if (end === 0) {
                parts.pop();
                continue;
            }
            parts[parts.length - 1] = tail.slice(0, end);
            return;
        }
    };
    for (const run of scanCitations(text)) {
        const groups = groupsOf(run.text);
        const kept = groups
            .map((group) => group.filter((token) => isKnown(token, count)))
            .filter((group) => group.length > 0);
        const dropped = groups.reduce((sum, group) => sum + group.length, 0) -
            kept.reduce((sum, group) => sum + group.length, 0);
        if (dropped === 0)
            continue;
        removed += dropped;
        if (run.start > last)
            parts.push(text.slice(last, run.start));
        last = run.end;
        if (kept.length > 0) {
            parts.push(kept.map((group) => `[${group.join(', ')}]`).join(''));
            continue;
        }
        trimTail();
        const tail = parts[parts.length - 1];
        if (tail === undefined || tail.endsWith('\n')) {
            while (text[last] === ' ' || text[last] === '\t')
                last += 1;
        }
    }
    parts.push(text.slice(last));
    return { text: parts.join(''), removed };
}
