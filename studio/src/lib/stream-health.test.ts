import { describe, expect, it } from 'vitest';
import { captureHasStalled, PerformanceMonitor, retryRecovery } from './stream-health';

describe('recent stream performance', () => {
	function setup() {
		const monitor = new PerformanceMonitor();
		const stats = {
			out_time_ms: 0,
			dropped_frames: 0,
			duplicated_frames: 0,
			backpressure_events: 0
		};
		monitor.sample(0, stats, 0, 30);
		// Start-up jitter contributes to the lifetime counters but should be ignored.
		stats.dropped_frames = 20;
		stats.duplicated_frames = 50;
		stats.backpressure_events = 1;
		expect(monitor.sample(2000, stats, 10, 30)).toEqual({ issue: null, speed: null });
		return { monitor, stats };
	}

	it('uses elapsed time and recent output even after a delayed tick', () => {
		const { monitor, stats } = setup();
		stats.out_time_ms = 1000;
		expect(monitor.sample(3000, stats, 40, 30).speed).toBeNull();
		stats.out_time_ms = 3000;
		expect(monitor.sample(5000, stats, 100, 30)).toEqual({ issue: null, speed: 1 });
		stats.out_time_ms = 5000;
		expect(monitor.sample(7000, stats, 160, 30)).toEqual({ issue: null, speed: 1 });
	});

	it('measures actual progress intervals and restarts the baseline at a new frame rate', () => {
		const { monitor, stats } = setup();
		for (let i = 1; i <= 16; i++) {
			stats.out_time_ms += 600;
			const sample = monitor.sample(2000 + i * 600, stats, 10 + i * 18, 30);
			expect(sample.issue).toBeNull();
			expect(sample.speed).toBe(i < 4 ? null : 1);
		}
		expect(monitor.sample(12000, stats, 310, 60)).toEqual({ issue: null, speed: null });
	});

	it('ignores a brief slowdown, confirms a sustained one and waits for stable recovery', () => {
		const { monitor, stats } = setup();
		const sample = (seconds: number, output: number) => {
			stats.out_time_ms = output;
			return monitor.sample(seconds * 1000, stats, seconds * 30, 30);
		};
		expect(sample(4, 1000)).toEqual({ issue: null, speed: 0.5 });
		expect(sample(6, 3000).issue).toBeNull();
		expect(sample(8, 4000).issue).toBeNull();
		expect(sample(10, 5000)).toEqual({ issue: 'encoder', speed: 0.5 });
		expect(sample(12, 7000).issue).toBe('encoder');
		expect(sample(14, 9000)).toEqual({ issue: null, speed: 1 });
	});

	it.each([
		{ counter: 'backpressure_events', increment: 1, frames: 60, issue: 'pipeline' },
		{ counter: 'dropped_frames', increment: 2, frames: 60, issue: 'encoder' },
		{ counter: 'duplicated_frames', increment: 15, frames: 60, issue: 'pipeline' },
		{ counter: 'duplicated_frames', increment: 15, frames: 45, issue: 'render' },
		{ counter: 'duplicated_frames', increment: 0, frames: 45, issue: 'render' },
		{ counter: 'duplicated_frames', increment: 1, frames: 60, issue: null }
	] as const)(
		'identifies $issue when $counter rises with $frames frames in two seconds',
		({ counter, increment, frames, issue }) => {
			const { monitor, stats } = setup();
			let rendered = 10;
			for (let i = 1; i <= 4; i++) {
				if (i <= 2) stats[counter] += increment;
				stats.out_time_ms += 2000;
				rendered += i <= 2 ? frames : 60;
				const reading = monitor.sample((i + 1) * 2000, stats, rendered, 30);
				expect(reading.issue).toBe(i === 2 || i === 3 ? issue : null);
			}
		}
	);

	it('forgets a failed run on reset, missing stats or a counter restart', () => {
		const { monitor, stats } = setup();
		monitor.sample(4000, stats, 70, 30);
		expect(monitor.sample(6000, stats, 130, 30).issue).toBe('encoder');
		monitor.reset();
		const empty = { issue: null, speed: null };
		expect(monitor.sample(8000, stats, 190, 30)).toEqual(empty);
		monitor.sample(10000, stats, 250, 30);
		expect(monitor.sample(12000, stats, 310, 30).speed).toBe(0);
		stats.dropped_frames = 0;
		expect(monitor.sample(14000, stats, 370, 30)).toEqual(empty);
		expect(monitor.sample(16000, null, 430, 30)).toEqual(empty);
		expect(monitor.sample(18000, stats, 490, 30)).toEqual(empty);
	});
});

describe('stream health', () => {
	it('detects a silent MediaRecorder even when it still claims to be recording', () => {
		expect(captureHasStalled('recording', 1_000, 5_000, 4_000)).toBe(true);
		expect(captureHasStalled('recording', 1_001, 5_000, 4_000)).toBe(false);
		expect(captureHasStalled('inactive', 5_000, 5_000, 4_000)).toBe(true);
	});

	it('retries immediately before applying bounded backoff', async () => {
		let attempts = 0;
		const waits: number[] = [];
		const result = await retryRecovery(
			async () => {
				attempts++;
				if (attempts < 3) throw new Error('offline');
				return 'connected';
			},
			() => true,
			async (delay) => void waits.push(delay)
		);
		expect(result).toBe('connected');
		expect(attempts).toBe(3);
		expect(waits).toEqual([1_000, 3_000]);
	});

	it('cancels a pending recovery without another attempt', async () => {
		let current = true;
		let attempts = 0;
		const result = await retryRecovery(
			async () => {
				attempts++;
				throw new Error('offline');
			},
			() => current,
			async () => {
				current = false;
			}
		);
		expect(result).toBeNull();
		expect(attempts).toBe(1);
	});

	it('stops after the bounded recovery attempts are exhausted', async () => {
		let attempts = 0;
		await expect(
			retryRecovery(
				async () => {
					attempts++;
					throw new Error('still offline');
				},
				() => true,
				async () => undefined
			)
		).rejects.toThrow('still offline');
		expect(attempts).toBe(3);
	});
});
