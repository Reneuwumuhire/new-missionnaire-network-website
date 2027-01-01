export type CaptureState = 'healthy' | 'recovering' | 'failed';

/** Immediate first recovery, then short bounded backoff before giving up. */
export const RECOVERY_DELAYS_MS = [0, 1_000, 3_000] as const;

export async function retryRecovery<T>(
	operation: () => Promise<T>,
	stillCurrent: () => boolean,
	waitFor: (delayMs: number) => Promise<unknown> = (delayMs) =>
		new Promise((resolve) => setTimeout(resolve, delayMs))
): Promise<T | null> {
	let lastError: unknown;
	for (const delay of RECOVERY_DELAYS_MS) {
		if (!stillCurrent()) return null;
		if (delay) await waitFor(delay);
		if (!stillCurrent()) return null;
		try {
			return await operation();
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError;
}

export interface HealthStats {
	out_time_ms: number;
	backpressure_events: number;
	dropped_frames: number;
	duplicated_frames: number;
}

export interface PerformanceReading {
	issue: 'encoder' | 'pipeline' | 'render' | null;
	speed: number | null;
}

interface Sample extends HealthStats {
	at: number;
	renderedFrames: number;
	targetFps: number;
}

const WINDOW_MS = 2_000;

/** FFmpeg reports cumulative counters and a lifetime average speed. Compare
 * independent windows so a bad start doesn't follow a healthy stream forever.
 * Sample on each FFmpeg progress event with performance.now(). Polling the
 * last event can make healthy 600 ms updates look slow on a 2 s timer.
 * Reset when a new encoder run starts. */
export class PerformanceMonitor {
	private baseline: Sample | null = null;
	private warmingUp = true;
	private previousIssue: PerformanceReading['issue'] = null;
	private reading: PerformanceReading = { issue: null, speed: null };

	reset() {
		this.baseline = null;
		this.warmingUp = true;
		this.previousIssue = null;
		this.reading = { issue: null, speed: null };
	}

	sample(
		nowMs: number,
		stats: HealthStats | null,
		renderedFrames: number,
		targetFps: number
	): PerformanceReading {
		if (!stats || targetFps <= 0) {
			this.reset();
			return this.reading;
		}

		const start = this.baseline;
		if (
			!start ||
			targetFps !== start.targetFps ||
			nowMs < start.at ||
			nowMs - start.at > 10_000 ||
			renderedFrames < start.renderedFrames ||
			stats.out_time_ms < start.out_time_ms ||
			stats.backpressure_events < start.backpressure_events ||
			stats.dropped_frames < start.dropped_frames ||
			stats.duplicated_frames < start.duplicated_frames
		) {
			this.reset();
			this.baseline = { ...stats, at: nowMs, renderedFrames, targetFps };
			return this.reading;
		}

		const elapsed = nowMs - start.at;
		if (elapsed < WINDOW_MS) return this.reading;
		this.baseline = { ...stats, at: nowMs, renderedFrames, targetFps };
		if (this.warmingUp) {
			this.warmingUp = false;
			return this.reading;
		}

		const expected = (elapsed * targetFps) / 1000;
		const speed = (stats.out_time_ms - start.out_time_ms) / elapsed;
		let observed: PerformanceReading['issue'] = null;
		if (stats.backpressure_events > start.backpressure_events) observed = 'pipeline';
		else if (renderedFrames - start.renderedFrames < 0.9 * expected) observed = 'render';
		else if (stats.duplicated_frames - start.duplicated_frames > 0.1 * expected)
			observed = 'pipeline';
		else if (stats.dropped_frames > start.dropped_frames || speed < 0.95) observed = 'encoder';

		// Require two degraded windows to intervene and two healthy ones to
		// restore Preview. A late stats packet can skew a single window.
		const confirmed = Boolean(observed) === Boolean(this.previousIssue);
		this.reading = { issue: confirmed ? observed : this.reading.issue, speed };
		this.previousIssue = observed;
		return this.reading;
	}
}

/** A recorder can stay in `recording` forever while WebKit emits no data. */
export function captureHasStalled(
	recorderState: RecordingState | 'missing',
	lastChunkAt: number,
	now: number,
	timeoutMs: number
): boolean {
	return recorderState !== 'recording' || now - lastChunkAt >= timeoutMs;
}
