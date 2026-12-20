import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT_DIR = fileURLToPath(new URL('../../../../', import.meta.url));

interface PackageJson {
	name: string;
	version: string;
	exports: Record<string, { types: string; default: string }>;
	files: string[];
	scripts: Record<string, string>;
	repository: { url: string };
	homepage: string;
	bugs: { url: string };
	keywords: string[];
	description: string;
}

interface CodeBlock {
	lang: string;
	code: string;
}

function readRepoText(path: string): string {
	return readFileSync(resolve(ROOT_DIR, path), 'utf8');
}

export function readDoc(path: string): string {
	return existsSync(resolve(ROOT_DIR, path)) ? readFileSync(resolve(ROOT_DIR, path), 'utf8') : '';
}

export function repoFileExists(path: string): boolean {
	return existsSync(resolve(ROOT_DIR, path));
}

export function readPackageJson(): PackageJson {
	return JSON.parse(readRepoText('package.json')) as PackageJson;
}

export function codeBlocks(markdown: string): CodeBlock[] {
	const blocks: CodeBlock[] = [];
	const fence = /^```([A-Za-z]*)\n([\s\S]*?)^```$/gm;
	for (const match of markdown.matchAll(fence)) {
		blocks.push({ lang: match[1] ?? '', code: match[2] ?? '' });
	}
	return blocks;
}

export function sectionOf(markdown: string, heading: string): string {
	const lines = markdown.split('\n');
	const depth = heading.match(/^#+/)?.[0].length ?? 2;
	const start = lines.findIndex((line) => line === heading);
	if (start === -1) return '';
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		const level = line.match(/^(#+) /)?.[1].length;
		if (level !== undefined && level <= depth) break;
		body.push(line);
	}
	return body.join('\n');
}

export function listedNames(section: string): string[] {
	const names: string[] = [];
	for (const line of section.split('\n')) {
		const head = /^- ((?:`[^`]+`(?:, )?)+):/.exec(line);
		if (!head?.[1]) continue;
		for (const token of head[1].matchAll(/`([^`]+)`/g)) names.push(token[1] ?? '');
	}
	return names;
}

export function tableRows(section: string): string[][] {
	return section
		.split('\n')
		.filter((line) => line.startsWith('|') && !/^\|[\s|:-]+\|$/.test(line))
		.map((line) =>
			line
				.slice(1, -1)
				.split('|')
				.map((cell) => cell.trim())
		);
}

export function runtimeExportNames(distFile: string): string[] {
	const names = new Set<string>();
	const seen = new Set<string>();

	function visit(file: string): void {
		if (seen.has(file)) return;
		seen.add(file);
		const source = ts.createSourceFile(
			file,
			readFileSync(file, 'utf8'),
			ts.ScriptTarget.ES2022,
			true
		);
		for (const statement of source.statements) {
			if (ts.isExportDeclaration(statement)) {
				const clause = statement.exportClause;
				if (statement.isTypeOnly) continue;
				if (clause && ts.isNamedExports(clause)) {
					for (const element of clause.elements) {
						if (!element.isTypeOnly) names.add(element.name.text);
					}
				} else if (clause && ts.isNamespaceExport(clause)) {
					names.add(clause.name.text);
				} else if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
					visit(resolve(dirname(file), statement.moduleSpecifier.text));
				}
				continue;
			}
			const exported = ts
				.getModifiers(statement as ts.HasModifiers)
				?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
			if (!exported) continue;
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
				}
			} else if (
				(ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
				statement.name
			) {
				names.add(statement.name.text);
			}
		}
	}

	visit(resolve(ROOT_DIR, distFile));
	return [...names].sort();
}

function loadExamplesConfig(): ts.ParsedCommandLine | null {
	const configPath = resolve(ROOT_DIR, 'examples/tsconfig.json');
	if (!existsSync(configPath)) return null;
	const config = ts.readConfigFile(configPath, ts.sys.readFile);
	return ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(ROOT_DIR, 'examples'));
}

export function typeDiagnostics(sources: Record<string, string>): string[] {
	const parsed = loadExamplesConfig();
	if (!parsed) return ['examples/tsconfig.json is missing'];
	const virtual = new Map<string, string>();
	for (const [name, text] of Object.entries(sources)) {
		virtual.set(resolve(ROOT_DIR, 'examples', name), text);
	}
	const host = ts.createCompilerHost(parsed.options);
	const realFileExists = host.fileExists.bind(host);
	const realReadFile = host.readFile.bind(host);
	const realGetSourceFile = host.getSourceFile.bind(host);
	host.fileExists = (file) => virtual.has(file) || realFileExists(file);
	host.readFile = (file) => virtual.get(file) ?? realReadFile(file);
	host.getSourceFile = (file, languageVersion, onError, shouldCreate) => {
		const text = virtual.get(file);
		return text === undefined
			? realGetSourceFile(file, languageVersion, onError, shouldCreate)
			: ts.createSourceFile(file, text, languageVersion, true);
	};
	const program = ts.createProgram({
		rootNames: [...virtual.keys()],
		options: { ...parsed.options, noEmit: true },
		host
	});
	return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
		const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
		const place =
			diagnostic.file && diagnostic.start !== undefined
				? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1
				: 0;
		return `${diagnostic.file?.fileName ?? 'global'}:${place} ${text}`;
	});
}

export function compileExamples(): string[] {
	const parsed = loadExamplesConfig();
	if (!parsed) return ['examples/tsconfig.json is missing'];
	const program = ts.createProgram({
		rootNames: parsed.fileNames,
		options: { ...parsed.options, noEmit: true }
	});
	return [...parsed.errors, ...ts.getPreEmitDiagnostics(program)].map((diagnostic) => {
		const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
		return `${diagnostic.file?.fileName ?? 'config'} ${text}`;
	});
}

export function exampleFiles(): string[] {
	const parsed = loadExamplesConfig();
	return parsed ? parsed.fileNames.map((file) => file.slice(ROOT_DIR.length)) : [];
}

export function commentCount(path: string): number {
	const text = readDoc(path);
	const scanner = ts.createScanner(
		ts.ScriptTarget.ES2022,
		false,
		ts.LanguageVariant.Standard,
		text
	);
	let count = 0;
	for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
		if (
			kind === ts.SyntaxKind.SingleLineCommentTrivia ||
			kind === ts.SyntaxKind.MultiLineCommentTrivia
		) {
			count += 1;
		}
	}
	return count;
}

export function base64Url(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = '';
	for (const byte of view) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hmacBase64Url(secret: string, message: string): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	return base64Url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}
