import { describe, expect, it } from 'vitest';
import { outputReason, streamStatus } from './stream-status';

const radio = { missionnaire: true, youtube: false, state: 'live' as const, congested: false };
const video = { ...radio, missionnaire: false, youtube: true };
const stream = {
	phase: 'live' as const,
	captureState: 'healthy' as const,
	canPublish: true,
	stopping: false,
	targets: [radio, video]
};
const run = { isTest: false, ending: false, youtube: true };
const session = {
	publicRun: run,
	publicDestinations: {
		missionnaire: { status: 'live' as const },
		youtube: { status: 'live' as const }
	}
};

describe('delivery and public session status', () => {
	it('requires the same output to be confirmed remotely and advancing locally', () => {
		const partial = { ...stream, targets: [{ ...radio, state: 'reconnecting' as const }, video] };
		expect(streamStatus(partial, session)).toEqual({
			label: 'status.live',
			missionnaire: false,
			youtube: true,
			warning: 'status.partial'
		});
		const mismatch = streamStatus(partial, {
			...session,
			publicDestinations: { missionnaire: { status: 'live' }, youtube: { status: 'waiting' } }
		});
		expect(mismatch).toMatchObject({ label: 'status.signal', missionnaire: false, youtube: false });
	});

	it('does not use an unrelated manual feed to confirm a managed output', () => {
		const mixed = {
			...stream,
			targets: [video, { ...video, managed: true, state: 'reconnecting' as const }]
		};
		expect(streamStatus(mixed, session)).toMatchObject({ youtube: false, label: 'status.signal' });
	});

	it.each([
		['waiting', 'target.waiting'],
		['reconnecting', 'target.reconnecting'],
		['connecting', 'status.connecting'],
		['stalled', 'target.stalled'],
		['failed', 'status.outputFailed']
	] as const)('shows %s even if the provider still reports live', (state, label) => {
		expect(
			streamStatus(
				{
					...stream,
					phase: 'connecting',
					targets: [
						{ ...radio, state },
						{ ...video, state }
					]
				},
				session
			)
		).toEqual({ label, warning: null, youtube: false, missionnaire: false });
	});

	it('keeps a warning during congestion while frames are still arriving', () => {
		const status = streamStatus(
			{ ...stream, targets: [radio, { ...video, congested: true }] },
			session
		);
		expect(status).toMatchObject({ label: 'status.live', warning: 'target.congested' });
	});

	it('does not claim public delivery through capture recovery, failure, stopping or restoration', () => {
		for (const [change, label] of [
			[{ captureState: 'recovering' }, 'status.recoveringCapture'],
			[{ captureState: 'failed', phase: 'idle' }, 'status.captureFailed'],
			[{ stopping: true }, 'controls.stopping'],
			[{ phase: 'idle' }, 'status.noSignal']
		] as const) {
			expect(streamStatus({ ...stream, ...change }, session)).toEqual({
				label,
				warning: null,
				youtube: false,
				missionnaire: false
			});
		}
		expect(streamStatus(stream, { ...session, publicRun: { ...run, ending: true } })).toMatchObject(
			{ label: 'status.endPending', youtube: false, missionnaire: false }
		);
	});

	it('keeps preview, local recording, held outputs and private tests distinct', () => {
		const preview = { ...session, publicRun: null };
		expect(streamStatus(stream, preview).label).toBe('status.preview');
		expect(streamStatus({ ...stream, targets: [] }, preview).label).toBe('status.ready');
		expect(streamStatus({ ...stream, targets: [], canPublish: false }, preview).label).toBe(
			'status.localOnly'
		);
		expect(
			streamStatus(stream, { ...session, publicRun: { ...run, isTest: true, youtube: false } })
				.label
		).toBe('controls.privateTestActive');
	});

	it('does not display arbitrary remote messages or credentials', () => {
		expect(outputReason('rtmps://host/live/key: Server returned 403')).toBe('target.auth');
		expect(outputReason('End of file')).toBe('target.closed');
		expect(outputReason('RTMP output queue is full')).toBe('target.queueFull');
		expect(outputReason('stream key and private text')).toBe('target.interrupted');
	});
});
