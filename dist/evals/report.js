function rate(value) {
    return value === null ? 'n/a' : value.toFixed(3);
}
function table(rows) {
    const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)));
    return rows.map((row) => row
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join('  ')
        .trimEnd());
}
function metrics(aggregate, ks) {
    return [
        ...ks.map((k) => rate(aggregate.hitAt[k] ?? null)),
        rate(aggregate.mrr),
        rate(aggregate.noAnswerRate)
    ];
}
export function formatRetrievalReport(report, check, comparison) {
    const { aggregate, ks } = report;
    const lines = [
        `Retrieval eval: ${aggregate.cases} cases (${aggregate.positives} positive, ${aggregate.negatives} negative), ks ${ks.join(',')}, limit ${report.limit}`,
        ...table([
            ['metric', 'value'],
            ...ks.map((k) => [`hit@${k}`, rate(aggregate.hitAt[k] ?? null)]),
            ['mrr', rate(aggregate.mrr)],
            ['noAnswerRate', rate(aggregate.noAnswerRate)],
            ['errors', String(aggregate.errors)]
        ])
    ];
    const categories = Object.entries(report.byCategory);
    if (categories.length > 0) {
        lines.push('', ...table([
            ['category', 'cases', ...ks.map((k) => `hit@${k}`), 'mrr', 'noAnswer'],
            ...categories.map(([name, entry]) => [name, String(entry.cases), ...metrics(entry, ks)])
        ]));
    }
    const flagged = report.cases.filter((entry) => entry.negative ? !entry.noAnswer : entry.rank !== 1);
    if (flagged.length > 0) {
        lines.push('', 'Cases to look at:', ...table(flagged.map((entry) => [
            entry.id,
            entry.negative ? 'negative' : `rank ${entry.rank ?? 'none'}`,
            `expected ${entry.expected.join(',') || '-'}`,
            `got ${entry.error ? `error: ${entry.error}` : entry.retrieved.join(',') || '-'}`
        ])).map((line) => `  ${line}`));
    }
    if (check) {
        lines.push('', `Thresholds: ${check.passed ? 'PASS' : 'FAIL'}`);
        for (const failure of check.failures)
            lines.push(`  ${failure.reason}`);
    }
    if (comparison) {
        lines.push('', `Baseline: ${comparison.passed ? 'PASS' : 'FAIL'}`);
        for (const entry of comparison.regressedCases) {
            lines.push(`  regressed ${entry.id}: ${entry.reason}`);
        }
        for (const id of comparison.missingCases)
            lines.push(`  missing ${id}`);
        for (const entry of comparison.metricRegressions) {
            lines.push(`  ${entry.metric} fell from ${rate(entry.baseline)} to ${rate(entry.current)}`);
        }
        if (comparison.improvedCases.length > 0) {
            lines.push(`  improved ${comparison.improvedCases.join(',')}`);
        }
    }
    return lines.join('\n');
}
export function formatAnswerReport(report) {
    const { aggregate } = report;
    const lines = [
        `Answer eval: ${aggregate.passed} of ${aggregate.cases} cases passed (${rate(aggregate.passRate)}), ${aggregate.errors} errors`,
        ...table([
            ['check', 'passed', 'applicable', 'rate'],
            ...Object.entries(aggregate.checks).map(([name, entry]) => [
                name,
                String(entry.passed),
                String(entry.applicable),
                rate(entry.rate)
            ])
        ])
    ];
    const failed = report.cases.filter((entry) => !entry.passed);
    if (failed.length > 0) {
        lines.push('', 'Failed cases:', ...table(failed.map((entry) => [
            entry.id,
            entry.error
                ? `error: ${entry.error}`
                : Object.entries(entry.checks)
                    .filter(([, ok]) => ok === false)
                    .map(([name]) => name)
                    .join(',')
        ])).map((line) => `  ${line}`));
    }
    return lines.join('\n');
}
