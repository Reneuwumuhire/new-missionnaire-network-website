import { splitTranscriptFilename } from './transcriptTitle';
import { buildFuzzySearchPattern } from './searchText';

export const ewaldTranscriptPattern = 'Ewald\\s+Frank';

const frenchMonths = [
	'janvier',
	'fevrier',
	'mars',
	'avril',
	'mai',
	'juin',
	'juillet',
	'aout',
	'septembre',
	'octobre',
	'novembre',
	'decembre'
];

const books = [
	'Genèse',
	'Exode',
	'Lévitique',
	'Nombres',
	'Deutéronome',
	'Josué',
	'Juges',
	'Ruth',
	'1 Samuel',
	'2 Samuel',
	'1 Rois',
	'2 Rois',
	'1 Chroniques',
	'2 Chroniques',
	'Esdras',
	'Néhémie',
	'Esther',
	'Job',
	'Psaumes',
	'Psaume',
	'Proverbes',
	'Ecclésiaste',
	'Cantique des cantiques',
	'Ésaïe',
	'Isaïe',
	'Jérémie',
	'Lamentations',
	'Ézéchiel',
	'Daniel',
	'Osée',
	'Joël',
	'Amos',
	'Abdias',
	'Jonas',
	'Michée',
	'Nahum',
	'Habacuc',
	'Sophonie',
	'Aggée',
	'Zacharie',
	'Malachie',
	'Matthieu',
	'Marc',
	'Luc',
	'Jean',
	'Actes des Apôtres',
	'Actes',
	'Romains',
	'1 Corinthiens',
	'2 Corinthiens',
	'Galates',
	'Éphésiens',
	'Philippiens',
	'Colossiens',
	'1 Thessaloniciens',
	'2 Thessaloniciens',
	'1 Timothée',
	'2 Timothée',
	'Tite',
	'Philémon',
	'Hébreux',
	'Jacques',
	'1 Pierre',
	'2 Pierre',
	'1 Jean',
	'2 Jean',
	'3 Jean',
	'Jude',
	'Apocalypse'
];

function unaccent(value: string) {
	return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('fr');
}

const bookNames = new Map(books.map((book) => [unaccent(book), book]));
const bookPattern = [...bookNames.keys()].sort((a, b) => b.length - a.length).join('|');
const scripturePattern = new RegExp(
	String.raw`(?<![\p{L}\p{N}])(${bookPattern})\s+(?:chapitre\s+)?([1-9]\d{0,2})(?:\s*[:.,]\s*(?:versets?\s+)?|\s+versets?\s+)([1-9]\d{0,2})(?:\s*[-–—]\s*([1-9]\d{0,2}))?(?!\d)`,
	'gu'
);
const referenceOnly = new RegExp(
	String.raw`^(?:(?:${bookPattern})\s+[\d\s:.,–—-]+(?:;\s*|$))+$`,
	'u'
);
const compactReference = new RegExp(
	String.raw`^(${bookPattern})\s+([1-9]\d{1,5})(?:\s*[-–—]\s*([1-9]\d{0,2}))?$`,
	'u'
);

function referenceLabel(book: string, chapter: number, verse: number, end?: number) {
	const label = book === 'psaumes' ? 'Psaume' : bookNames.get(book);
	return `${label} ${chapter}:${verse}${end ? `–${end}` : ''}`;
}

function extractReferences(text: string) {
	const references = new Set<string>();
	for (const [, book, chapter, verse, end] of unaccent(text).matchAll(scripturePattern)) {
		if (Number(chapter) > 150 || (end && Number(end) < Number(verse))) continue;
		references.add(referenceLabel(book, Number(chapter), Number(verse), Number(end) || undefined));
		if (references.size === 6) break;
	}
	return [...references];
}

function compactTitleReferences(heading: string) {
	const suffix = /\(([^()]*)\)\s*$/.exec(heading)?.[1];
	if (!suffix || !referenceOnly.test(unaccent(suffix.trim()))) return [];
	return unaccent(suffix)
		.split(';')
		.flatMap((entry) => {
			const match = compactReference.exec(entry.trim());
			if (!match) return [];
			const [, book, digits, end] = match;
			const rangeEnd = Number(end) || undefined;
			const candidates = [];
			for (let split = 1; split < digits.length; split++) {
				const chapter = Number(digits.slice(0, split));
				const verseText = digits.slice(split);
				const verse = Number(verseText);
				if (chapter > 150 || verseText.startsWith('0') || verse > 176) continue;
				if (rangeEnd && (rangeEnd < verse || rangeEnd > 176)) continue;
				candidates.push(referenceLabel(book, chapter, verse, rangeEnd));
			}
			// Some filenames lost the separator during upload. Keep only unambiguous splits.
			return candidates.length === 1 ? candidates : [];
		});
}

function originalDate(details: string) {
	const original = unaccent(details).split(
		/\b(?:traduit\w*|retransmis\w*|rediffus\w*|diffus\w*|publie\w*)\b/,
		1
	)[0];
	const written = /\b(?:le|du)\s+(\d{1,2})(?:er)?\s+([a-z]+)\s+(\d{4})\b/.exec(original);
	const numeric = /\b(?:le|du)\s+(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/.exec(original);
	const match = written ?? numeric;
	if (!match) return null;
	const [, day, month, year] = match;
	const monthNumber = written ? frenchMonths.indexOf(month) + 1 : Number(month);
	const iso = `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`;
	const date = new Date(iso);
	return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? iso : null;
}

function cleanTitle(heading: string) {
	const withoutDate = heading.replace(/^\d{4}[-_.]\d{2}[-_.]\d{2}(?:\s*[-–—_:]\s*|\s+)/, '');
	const title = withoutDate
		.replace(/\s*\(([^()]*)\)\s*$/, (suffix, contents: string) =>
			referenceOnly.test(unaccent(contents.trim())) ? '' : suffix
		)
		.trim();
	const lower =
		title === title.toLocaleUpperCase('fr')
			? title
					.toLocaleLowerCase('fr')
					.replace(
						/(?<!\p{L})(?:dieu|seigneur|j[eé]sus|christ|isra[eë]l|[eé]lie|[eé]glise|ewald|frank)(?!\p{L})/giu,
						(name) => {
							const accents: Record<string, string> = {
								elie: 'Élie',
								eglise: 'Église',
								jesus: 'Jésus',
								israel: 'Israël'
							};
							return accents[unaccent(name)] ?? name[0].toLocaleUpperCase('fr') + name.slice(1);
						}
					)
			: title;
	return lower.replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase('fr'));
}

function readableExcerpt(text: string, heading: string) {
	let body = text
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	const title = cleanTitle(heading);
	if (title)
		body = body
			.replace(new RegExp(`^(?:\\d+\\s+)?${buildFuzzySearchPattern(title)}`, 'iu'), '')
			.trim();
	// Stored PDF text often starts with a title and a compact recording header.
	if (/prédication\s+d/iu.test(body.slice(0, 260))) {
		const times = [...body.slice(0, 360).matchAll(/\b\d{1,2}\s*h(?:\s*\d{2})?\b/giu)];
		const lastTime = times.at(-1);
		if (lastTime)
			body = body
				.slice(lastTime.index + lastTime[0].length)
				.trim()
				.replace(/^[\s|–—_:-]+/, '');
	}
	body = body
		.replace(/^[\s|–—_:-]+/, '')
		.replace(/^retransmis\w*\b.{0,90}?\b\d{1,2}\s*h(?:\s*\d{2})?\s*/iu, '')
		.replace(/^introduction\s+(?:[«“"][^»”"]{1,110}[»”"]\s*)?/iu, '');
	if (!body) return '';
	if (body.length <= 560) return body;
	const sentences = [...new Intl.Segmenter('fr', { granularity: 'sentence' }).segment(body)];
	const complete = sentences.findLast(({ index, segment }) => index + segment.length <= 560);
	return complete && complete.index + complete.segment.length >= 140
		? body.slice(0, complete.index + complete.segment.length).trimEnd()
		: `${body.slice(0, 560).replace(/\s+\S*$/, '')}…`;
}

export function ewaldTranscriptMetadata(filename: string, pages: string[]) {
	if (!new RegExp(ewaldTranscriptPattern, 'iu').test(filename)) return null;
	const { heading, recordingDetails } = splitTranscriptFilename(filename);
	const title = cleanTitle(heading);
	const preacher =
		/prédication\s+d(?:e\s+|['’])(?:frère\s+)?William\s+(?:Marrion\s+)?Branham/iu.test(
			recordingDetails
		)
			? 'William Marrion Branham'
			: /prédication\s+d(?:e\s+|['’])(?:frère\s+)?Ewald\s+Frank/iu.test(recordingDetails)
				? 'Ewald Frank'
				: null;
	const part = /\((premi[eè]re|deuxi[eè]me|troisi[eè]me|quatri[eè]me)\s+partie\)/iu.exec(
		recordingDetails
	)?.[0];
	const excerpt =
		pages
			.filter((text) => text.trim().length >= 80)
			.map((text) => readableExcerpt(text, heading))
			.find((text) => text.length >= 80) ?? '';
	return {
		title:
			part && !title.toLocaleLowerCase('fr').includes(part.toLocaleLowerCase('fr'))
				? `${title} ${part}`
				: title,
		preacher,
		sermonDate: preacher ? originalDate(recordingDetails) : null,
		references: [
			...new Set([
				...extractReferences(heading),
				...compactTitleReferences(heading),
				...extractReferences(pages.join(' ; '))
			])
		].slice(0, 6),
		excerpt
	};
}
