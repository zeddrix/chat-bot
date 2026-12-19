import { describe, expect, it } from 'vitest';
import { createBm25Retriever } from '../../../lib/retrieval/bm25.js';
import type { Chunk } from '../../../lib/retrieval/types.js';

interface Section {
	slug: string;
	title: string;
	heading: string | null;
	text: string;
}

const SECTIONS: Section[] = [
	{
		slug: 'getting-started',
		title: 'Getting started',
		heading: null,
		text: 'Create an account, add your shop and share the join link with guests so they can queue from their phones.'
	},
	{
		slug: 'getting-started',
		title: 'Getting started',
		heading: 'Share the join link',
		text: 'The join link opens the queue page. Print the link as a poster and guests can scan it at the door.'
	},
	{
		slug: 'getting-started',
		title: 'Getting started',
		heading: 'Invite staff',
		text: 'Staff accounts see the queue and can call the next guest. Owners decide who may edit settings.'
	},
	{
		slug: 'billing',
		title: 'Billing and plans',
		heading: null,
		text: 'Plans are billed monthly. Payment is taken by card and the receipt is emailed. Upgrade or downgrade a plan at any time.'
	},
	{
		slug: 'billing',
		title: 'Billing and plans',
		heading: 'Cancel a plan',
		text: 'To cancel a plan open billing and press cancel. Access stays until the end of the period. Cancel never deletes data.'
	},
	{
		slug: 'billing',
		title: 'Billing and plans',
		heading: 'Receipts',
		text: 'Every receipt shows the plan, the period and the payment method. Download a receipt from the billing page.'
	},
	{
		slug: 'hours',
		title: 'Opening hours',
		heading: null,
		text: 'Set the opening hours for each weekday. Guests cannot join the queue when the shop is closed.'
	},
	{
		slug: 'hours',
		title: 'Opening hours',
		heading: 'Holidays',
		text: 'Mark a holiday as closed so the join link shows a closed notice instead of the queue.'
	},
	{
		slug: 'faq',
		title: 'How do I cancel a plan',
		heading: null,
		text: 'Open billing and press cancel on your plan. Your data stays safe.'
	},
	{
		slug: 'faq',
		title: 'Can guests join without an account',
		heading: null,
		text: 'Yes. Guests only need the join link and a phone number to queue.'
	},
	{
		slug: 'notices',
		title: 'Notifications',
		heading: null,
		text: 'Guests get a notice when their turn is near. Owners get a notice when the queue is long.'
	},
	{
		slug: 'notices-copy',
		title: 'Notifications',
		heading: null,
		text: 'Guests get a notice when their turn is near. Owners get a notice when the queue is long.'
	}
];

const STOPWORDS = [
	'a',
	'an',
	'the',
	'how',
	'do',
	'i',
	'to',
	'my',
	'what',
	'is',
	'are',
	'of',
	'and',
	'or',
	'for',
	'in',
	'on',
	'with',
	'when',
	'can',
	'you',
	'your',
	'it',
	'at',
	'by',
	'be',
	'not',
	'no'
];

const SYNONYMS: Record<string, string[]> = {
	bayad: ['payment', 'pay'],
	pila: ['queue', 'line'],
	kanselahin: ['cancel'],
	resibo: ['receipt']
};

const K1 = 1.2;
const B = 0.75;

function oracleTokens(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length > 0 && !STOPWORDS.includes(token));
}

function oracleQuery(question: string): string[] {
	const tokens: string[] = [];
	for (const token of oracleTokens(question)) {
		tokens.push(token);
		const synonyms = SYNONYMS[token];
		if (synonyms) tokens.push(...synonyms);
	}
	return tokens;
}

function oracleRank(question: string): Array<{ position: number; slug: string; score: number }> {
	const frequencies = SECTIONS.map((section) => {
		const counts = new Map<string, number>();
		for (const token of oracleTokens(section.text)) counts.set(token, (counts.get(token) ?? 0) + 1);
		for (const token of [...oracleTokens(section.title), ...oracleTokens(section.heading ?? '')]) {
			counts.set(token, (counts.get(token) ?? 0) + 2);
		}
		return counts;
	});
	const documentFrequency = new Map<string, number>();
	for (const counts of frequencies) {
		for (const term of counts.keys()) {
			documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
		}
	}
	const lengths = frequencies.map((counts) => [...counts.values()].reduce((sum, n) => sum + n, 0));
	const average = lengths.reduce((sum, n) => sum + n, 0) / lengths.length;
	const query = oracleQuery(question);
	const rows = SECTIONS.map((section, position) => {
		const counts = frequencies[position] ?? new Map<string, number>();
		let score = 0;
		for (const term of query) {
			const tf = counts.get(term) ?? 0;
			if (tf === 0) continue;
			const df = documentFrequency.get(term) ?? 0;
			const idf = Math.log(1 + (SECTIONS.length - df + 0.5) / (df + 0.5));
			const denom = tf + K1 * (1 - B + B * ((lengths[position] ?? 0) / average));
			score += idf * ((tf * (K1 + 1)) / denom);
		}
		return { position, slug: section.slug, score };
	});
	return rows
		.filter((row) => row.score > 0)
		.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug) || a.position - b.position);
}

const CHUNKS: Chunk[] = SECTIONS.map((section, position) => ({
	id: `${section.slug}#${position}`,
	documentId: section.slug,
	title: section.title,
	headings: section.heading ? [section.heading] : [],
	text: section.text
}));

const QUESTIONS = [
	'How do I cancel my plan?',
	'where is my receipt',
	'guests join link queue',
	'opening hours holiday closed',
	'pila bayad',
	'kanselahin resibo',
	'owners notice when the queue is long',
	'phone number without account',
	'billing billing billing cancel',
	'zebra'
];

describe('BM25 parity with the Queue help search algorithm', () => {
	const retriever = createBm25Retriever(CHUNKS, {
		k1: K1,
		b: B,
		stopwords: STOPWORDS,
		synonyms: SYNONYMS,
		synonymScope: 'query',
		fieldBoosts: { title: 2, headings: 2, body: 1 },
		maxLimit: 100
	});

	it('given the ten fixture questions, when ranked, then the order and the relative scores match the reference algorithm for each', async () => {
		for (const question of QUESTIONS) {
			const expected = oracleRank(question);

			const hits = await retriever.retrieve(question, { limit: 100 });

			expect(
				hits.map((hit) => hit.id),
				question
			).toStrictEqual(expected.map((row) => `${row.slug}#${row.position}`));
			const top = expected[0]?.score;
			for (const [index, row] of expected.entries()) {
				expect(hits[index]?.score, question).toBeCloseTo(row.score, 10);
				if (top !== undefined) {
					expect((hits[index]?.score ?? 0) / (hits[0]?.score ?? 1), question).toBeCloseTo(
						row.score / top,
						10
					);
				}
			}
		}
	});

	it('given identical sections in two documents, when ranked, then the tie breaks by document id and equal scores are exactly equal', async () => {
		const hits = await retriever.retrieve('notice turn near', { limit: 100 });

		expect(hits.slice(0, 2).map((hit) => hit.id)).toStrictEqual(['notices#10', 'notices-copy#11']);
		expect(hits[0]?.score).toBe(hits[1]?.score);
	});

	it('given a question with a title match, when ranked, then the top document and the number of hits match the reference', async () => {
		const hits = await retriever.retrieve('How do I cancel my plan?', { limit: 100 });
		const reference = oracleRank('How do I cancel my plan?');

		expect(hits[0]?.documentId).toBe(reference[0]?.slug);
		expect(hits.length).toBe(reference.length);
	});
});
