import type { Phase, TargetStatus } from './broadcast.svelte';
import type { PublicStatus } from './public-destinations';
import type { CaptureState } from './stream-health';

type Platform = 'missionnaire' | 'youtube';
type Signal = {
	phase: Phase;
	captureState: CaptureState;
	stopping: boolean;
	canPublish: boolean;
	targets: Pick<TargetStatus, 'state' | 'congested' | 'managed' | Platform>[];
};

type Session = {
	publicRun: { isTest: boolean; youtube: boolean; ending: boolean } | null;
	publicDestinations: Record<Platform, { status: PublicStatus }>;
};

/** A public session can outlive its encoder. Match each provider's confirmation
 * to its own advancing output so another healthy connection can't mask a loss. */
export function streamStatus(stream: Signal, session: Session) {
	const { targets, captureState, phase } = stream;
	const { publicRun: run, publicDestinations } = session;
	const sources = targets.filter((target) => target.state === 'live');
	const confirmed = (name: Platform) =>
		Boolean(
			run &&
			!run.ending &&
			!stream.stopping &&
			phase !== 'idle' &&
			captureState === 'healthy' &&
			(name === 'missionnaire' || run.youtube) &&
			publicDestinations[name].status === 'live' &&
			sources.some(
				(source) => source[name] && (source.managed || !targets.some((t) => t[name] && t.managed))
			)
		);
	const missionnaire = confirmed('missionnaire');
	const youtube = confirmed('youtube');

	function label() {
		if (stream.stopping) return 'controls.stopping';
		if (run?.ending) return 'status.endPending';
		if (captureState === 'failed') return 'status.captureFailed';
		if (captureState === 'recovering') return 'status.recoveringCapture';
		if (phase === 'idle') return run ? 'status.noSignal' : 'status.offline';
		if (missionnaire || youtube) return run?.isTest ? 'controls.privateTestActive' : 'status.live';
		if (sources.length) return run ? 'status.signal' : 'status.preview';
		if (!targets.length && phase === 'live')
			return stream.canPublish ? 'status.ready' : 'status.localOnly';
		if (targets.some((target) => target.state === 'waiting')) return 'target.waiting';
		if (targets.some((target) => target.state === 'reconnecting')) return 'target.reconnecting';
		if (targets.some((target) => target.state === 'stalled')) return 'target.stalled';
		if (targets.some((target) => target.state === 'failed')) return 'status.outputFailed';
		return 'status.connecting';
	}

	function warning() {
		if (stream.stopping || run?.ending || phase === 'idle' || captureState !== 'healthy')
			return null;
		if (sources.length && sources.length < targets.length) return 'status.partial';
		if (sources.some((source) => source.congested)) return 'target.congested';
		if (sources.length && run && (!missionnaire || (run.youtube && !youtube)))
			return 'status.publicPending';
		return null;
	}

	return { missionnaire, youtube, label: label(), warning: warning() } as const;
}

/** Never put arbitrary server text or connection credentials in the dock. */
export function outputReason(reason: string | null) {
	if (!reason) return null;
	if (/Server returned 40[13]/.test(reason)) return 'target.auth';
	if (reason.includes('queue is full')) return 'target.queueFull';
	if (reason.includes('stopped advancing')) return 'target.stalled';
	if (/End of file|Connection reset|Broken pipe|connection closed/.test(reason))
		return 'target.closed';
	if (
		/Connection timed out|I\/O error|Connection refused|Network is unreachable|No route to host/.test(
			reason
		)
	)
		return 'target.io';
	return 'target.interrupted';
}
