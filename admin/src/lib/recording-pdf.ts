// Prefer the broadcast date at the start of the title over the historical
// sermon date in brackets. Never infer a date from a partial or invalid date.
export function pdfDate(filename: string): string | null {
	const match = filename.match(/(?:^|\D)((?:19|20)\d{2})[\s_.-]*([01]\d)[\s_.-]*([0-3]\d)(?!\d)/);
	const dayFirst = filename.match(/(?:^|\D)([0-3]\d)[_.-]([01]\d)[_.-]((?:19|20)\d{2})(?!\d)/);
	const iso = match?.slice(1).join('-') ?? dayFirst?.slice(1).reverse().join('-');
	if (!iso) return null;
	const date = new Date(iso);
	return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? iso : null;
}

export function recordingDate(title: string, startedAt: string | Date): string {
	const prefix = title.trim().match(/^\d{4}-\d{2}-\d{2}/)?.[0];
	return (
		(prefix && pdfDate(prefix)) ||
		new Intl.DateTimeFormat('sv-SE', {
			timeZone: 'Africa/Kigali'
		}).format(new Date(startedAt))
	);
}
