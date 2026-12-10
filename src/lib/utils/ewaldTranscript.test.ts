import { expect, it } from 'vitest';
import { ewaldTranscriptMetadata } from './ewaldTranscript';

it('cleans a sermon title and recovers unambiguous Bible references without PDF text', () => {
	const metadata = ewaldTranscriptMetadata(
		'2026-12-09 ELIE VIENDRA ET REMETTRA TOUT EN ORDRE ! (Matthieu 1711 ; Malachie 45) - Prédication d’Ewald Frank à Zürich - Le 30 Août 1992 à 14h00 Retransmise le 9 décembre 2026 à 19h30.pdf',
		[]
	);
	expect(metadata).toEqual({
		title: 'Élie viendra et remettra tout en ordre !',
		preacher: 'Ewald Frank',
		sermonDate: '1992-08-30',
		references: ['Matthieu 17:11', 'Malachie 4:5'],
		excerpt: ''
	});
});

it('keeps the original preacher, date, and part for a translated sermon', () => {
	const metadata = ewaldTranscriptMetadata(
		'2026-12-02 C’EST MOI ! - PRÉDICATION DE FRÈRE WILLIAM BRANHAM - Prêchée le 17 Mai 1961 (Deuxième partie) - Traduite par Frère Ewald Frank à Krefeld - Le 5 Avril 1992 à 15h00.pdf',
		[]
	);
	expect(metadata).toMatchObject({
		title: 'C’est moi ! (Deuxième partie)',
		preacher: 'William Marrion Branham',
		sermonDate: '1961-05-17'
	});
});

it('leaves ambiguous references and missing original dates unresolved and extracts PDF text', () => {
	const body =
		'Nous lisons Jean 14, verset 12 et Hébreux 4.1–3. ' +
		'Nous pouvons nous arrêter et réfléchir à ce que ces paroles nous disent. '.repeat(9);
	const metadata = ewaldTranscriptMetadata(
		'2026-11-29 LA FOI (Jean 121) - Prédication d’Ewald Frank retransmise le 29 novembre 2026.pdf',
		['La foi | Retransmise le 29 novembre 2026 à 19h30 Introduction «LA FOI» ' + body]
	);
	expect(metadata).toMatchObject({
		sermonDate: null,
		references: ['Jean 14:12', 'Hébreux 4:1–3']
	});
	expect(metadata?.excerpt).toContain('Nous lisons Jean 14, verset 12');
	expect(metadata?.excerpt).not.toContain('Retransmise');
	expect(metadata?.excerpt.length).toBeLessThanOrEqual(561);
	expect(ewaldTranscriptMetadata('Autre sermon.pdf', [])).toBeNull();
});
