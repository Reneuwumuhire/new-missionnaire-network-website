//! Relay the encoder's H.264/AAC packets to independent RTMP outputs.
use std::io::{BufRead, BufReader, Error, ErrorKind, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::diagnostics::{redact_stream_urls, Logs};
use crate::ffmpeg::ffmpeg_command;

const TICK: Duration = Duration::from_millis(100);
const STABLE: Duration = Duration::from_secs(10);
const WARNING: Duration = Duration::from_secs(2);
const VIDEO_BACKLOG: Duration = Duration::from_secs(1);
const STALL: Duration = Duration::from_secs(6);
// A 60 fps stream also carries ~47 AAC packets/s (48 kHz, 1024 samples).
// Allow a short burst through the socket timeout, still bounded by bytes and STALL.
const QUEUE_PACKETS: usize = STALL.as_secs() as usize * (60 + 48);
const AUDIO_QUEUE_PACKETS: usize = STALL.as_secs() as usize * 48;
const QUEUE_BYTES: u64 = 8 * 1024 * 1024;
const QUEUE_FULL: &str = "RTMP output queue is full";
const FLV_HEADER: [u8; 13] = *b"FLV\x01\x00\x00\x00\x00\x09\x00\x00\x00\x00";

type Packet = Arc<Vec<u8>>;

#[derive(Clone, Copy, PartialEq)]
enum Tag {
	Keyframe,
	Delta,
	AacHeader,
	AacFrame,
	Other,
}

// A short blip of delivery between repeated failures must not collapse the
// delay. Unattended services keep trying until stopped or explicitly rejected.
#[derive(Default)]
struct Backoff {
	failures: u32,
	stable_since: Option<Instant>,
}

impl Backoff {
	fn observe(&mut self, now: Instant, healthy: bool) {
		if !healthy {
			self.stable_since = None;
		} else if now.duration_since(*self.stable_since.get_or_insert(now)) >= STABLE {
			self.failures = 0;
		}
	}

	fn failed(&mut self) -> Duration {
		self.stable_since = None;
		self.failures = self.failures.saturating_add(1);
		Duration::from_millis(500 << (self.failures - 1).min(4))
	}
}

#[derive(Default)]
struct Report<'a> {
	state: &'static str,
	reason: &'a str,
	attempt: u32,
	retry_ms: u64,
	reconnect_ms: Option<u64>,
	congested: bool,
	skipped: u64,
}

struct Queued {
	packet: Packet,
	kind: Tag,
	enqueued: Instant,
}

#[derive(Default)]
struct Flow {
	overflowed: AtomicBool,
	queued_bytes: AtomicU64,
	received: AtomicU64,
	live: AtomicBool,
	skipped: AtomicU64,
}

struct Attempt {
	tx: SyncSender<Queued>,
	waiting_for_start: bool,
	flow: Arc<Flow>,
}

#[derive(Default)]
struct Subscription {
	audio_only: bool,
	attempt: Mutex<Option<Attempt>>,
	stopped: AtomicBool,
}

pub struct Publisher {
	subscription: Arc<Subscription>,
	worker: Option<thread::JoinHandle<bool>>,
}

impl Publisher {
	pub fn finished(&self) -> bool {
		self.worker.as_ref().is_some_and(|worker| worker.is_finished())
	}

	pub fn drained(mut self) -> bool {
		// The worker has already finished, so this join cannot block.
		self.worker.take().is_some_and(|worker| worker.join().unwrap_or(false))
	}
}

impl Drop for Publisher {
	fn drop(&mut self) {
		self.subscription.stopped.store(true, Relaxed);
	}
}

#[derive(Default)]
pub struct PacketHub {
	subscribers: Mutex<Vec<Weak<Subscription>>>,
	closed: AtomicBool,
	encoded_bytes: AtomicU64,
}

impl PacketHub {
	pub fn start(
		self: &Arc<Self>, app: AppHandle, bin: &Path, url: String, audio_only: bool,
		group: String, run_id: u64, index: usize,
	) -> Publisher {
		let input = Arc::new(Subscription { audio_only, ..Default::default() });
		self.subscribers.lock().unwrap().push(Arc::downgrade(&input));
		let args = publish_args(&url, audio_only);
		let bin = bin.to_owned();
		let hub = self.clone();
		let worker = input.clone();
		let task = thread::spawn(move || {
			let prefix = format!("{group} RTMP output {}", index + 1);
			hub.run(&worker, &bin, &args, |report| {
				let _ = app.emit("stream://target", serde_json::json!({
					"group": group, "runId": run_id, "index": index, "state": report.state,
					"reason": report.reason, "attempt": report.attempt, "retryInMs": report.retry_ms,
					"reconnectMs": report.reconnect_ms, "congested": report.congested,
					"skippedFrames": report.skipped,
				}));
			}, |event, fields| {
				let line = format!("{prefix}{event} (run={run_id}, {fields})");
				let _ = app.state::<Logs>().append("ffmpeg", &line);
				if event.starts_with(':') { let _ = app.emit("stream://log", line); }
			})
		});
		Publisher { subscription: input, worker: Some(task) }
	}

	fn run(
		&self, worker: &Subscription, bin: &Path, args: &[String],
		mut report: impl FnMut(Report), mut log: impl FnMut(&str, String),
	) -> bool {
		let stopped = || worker.stopped.load(Relaxed) || self.closed.load(Relaxed);
		let mut backoff = Backoff::default();
		let mut reconnecting_since = None::<Instant>;
		let mut skipped = 0;
		while !stopped() {
			let flow = Arc::new(Flow::default());
			let (tx, rx) = sync_channel(if worker.audio_only { AUDIO_QUEUE_PACKETS } else { QUEUE_PACKETS });
			*worker.attempt.lock().unwrap() = Some(Attempt {
				tx, waiting_for_start: true, flow: flow.clone(),
			});
			let waiting = Instant::now();
			let mut reported_wait = false;
			let first = loop {
				if worker.stopped.load(Relaxed) { return false; }
				if flow.overflowed.load(Relaxed) { break None; }
				match rx.recv_timeout(TICK) {
					Ok(opening) => break Some(opening),
					Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !stopped() => {
						if !reported_wait && waiting.elapsed() >= STALL {
							report(Report { state: "waiting", skipped, ..Default::default() });
							reported_wait = true;
						}
					}
					Err(_) => return false,
				}
			};
			let mut was_live = false;
			let mut congested = false;
			let outcome = first.map(|first| {
				publish(bin, args, first, rx, &flow, || worker.stopped.load(Relaxed), |state, shedding| {
					if stopped() { return; }
					let mut reconnect_ms = None;
					if state == "live" {
						if !was_live {
							was_live = true;
							if let Some(since) = reconnecting_since.take() {
								let elapsed = since.elapsed().as_millis() as u64;
								reconnect_ms = Some(elapsed);
								log(" resumed", format!("reconnect_ms={elapsed}"));
							} else {
								log(" connected", format!("audio_only={}", worker.audio_only));
							}
						}
						if shedding && !congested {
							log(" congested", format!("skipped_frames={}", flow.skipped.load(Relaxed)));
						}
					}
					congested = shedding;
					backoff.observe(Instant::now(), state == "live" && !congested);
					report(Report {
						state, reconnect_ms, congested, skipped: skipped + flow.skipped.load(Relaxed),
						..Default::default()
					});
				})
			});
			worker.attempt.lock().unwrap().take();
			let overflowed = flow.overflowed.load(Relaxed);
			if stopped() {
				return self.closed.load(Relaxed) && !overflowed && outcome.is_some_and(|(_, drained)| drained);
			}
			skipped += flow.skipped.load(Relaxed);
			let reason = failure_reason(overflowed, outcome.as_ref().map_or("", |(reason, _)| reason));
			let rejected = authentication_rejected(reason);
			let delay = if rejected { Duration::ZERO } else { backoff.failed() };
			let failures = backoff.failures;
			let retry_ms = delay.as_millis() as u64;
			log(&format!(": {reason}"), format!(
				"sent_media={was_live}, queue_overflow={overflowed}, queued_bytes={}, skipped_frames={skipped}, attempt={failures}, retry_ms={retry_ms}",
				flow.queued_bytes.load(Relaxed),
			));
			// BadName can mean the previous publisher is still disconnecting.
			if rejected {
				report(Report { state: "failed", reason, skipped, ..Default::default() });
				break;
			}
			reconnecting_since.get_or_insert_with(Instant::now);
			report(Report { state: "reconnecting", reason, skipped, attempt: failures, retry_ms, ..Default::default() });
			let until = Instant::now() + delay;
			while Instant::now() < until && !stopped() { thread::sleep(TICK); }
		}
		false
	}

	pub fn encoded_bytes(&self) -> u64 {
		self.encoded_bytes.load(Relaxed)
	}

	pub fn read(&self, input: impl Read) -> std::io::Result<()> {
		let result = self.relay(input);
		self.close();
		result
	}

	fn close(&self) {
		self.closed.store(true, Relaxed);
		for subscriber in self.subscribers.lock().unwrap().iter().filter_map(Weak::upgrade) {
			// Dropping the sender lets the publisher writer consume every queued packet and close stdin.
			subscriber.attempt.lock().unwrap().take();
		}
	}

	fn relay(&self, input: impl Read) -> std::io::Result<()> {
		let mut input = BufReader::new(input);
		let mut header = [0; FLV_HEADER.len()];
		input.read_exact(&mut header)?;
		if header[..4] != FLV_HEADER[..4] || header[5..] != FLV_HEADER[5..] {
			return Err(Error::new(ErrorKind::InvalidData, "Unexpected FFmpeg FLV header"));
		}
		self.encoded_bytes.fetch_add(header.len() as u64, Relaxed);
		let mut video = None;
		let mut audio = None;
		let mut tags = [0; 11];
		while input.read(&mut tags[..1])? != 0 {
			input.read_exact(&mut tags[1..])?;
			let size = u32::from_be_bytes([0, tags[1], tags[2], tags[3]]) as usize;
			let mut bytes = Vec::with_capacity(tags.len() + size + 4);
			bytes.extend_from_slice(&tags);
			bytes.resize(tags.len() + size + 4, 0);
			input.read_exact(&mut bytes[tags.len()..])?;
			self.encoded_bytes.fetch_add(bytes.len() as u64, Relaxed);
			let packet = Arc::new(bytes);
			let data = &packet[tags.len()..tags.len() + size];
			let kind = match (tags[0], data) {
				(9, [0x17, 0, ..]) => {
					video = Some(packet.clone());
					Tag::Other
				}
				(9, [0x17, 1, ..]) => Tag::Keyframe,
				(9, [0x27, 1, ..]) => Tag::Delta,
				(8, [format, 0, ..]) if format >> 4 == 10 => {
					audio = Some(packet.clone());
					Tag::AacHeader
				}
				(8, [format, 1, ..]) if format >> 4 == 10 => Tag::AacFrame,
				(8 | 9, _) => Tag::Other,
				_ => continue,
			};
			self.send(packet, kind, &header, video.as_deref(), audio.as_deref());
		}
		Ok(())
	}

	fn send(
		&self, packet: Packet, kind: Tag, header: &[u8],
		video: Option<&Vec<u8>>, audio: Option<&Vec<u8>>,
	) {
		let mut opening = None;
		self.subscribers.lock().unwrap().retain(|subscriber| {
			let Some(input) = subscriber.upgrade() else { return false };
			if input.stopped.load(Relaxed) { return false; }
			// Radio can rejoin on the next AAC frame. Never queue video for that connection.
			if input.audio_only && !matches!(kind, Tag::AacHeader | Tag::AacFrame) { return true; }
			if let Some(attempt) = input.attempt.lock().unwrap().as_mut() {
				let bytes = if attempt.waiting_for_start {
					if input.audio_only {
						if kind != Tag::AacFrame || audio.is_none() { return true; }
					} else {
						if kind != Tag::Keyframe || video.is_none() { return true; }
						if header[4] & 4 != 0 && audio.is_none() { return true; }
					}
					attempt.waiting_for_start = false;
					opening.get_or_insert_with(|| {
						let mut first = header.to_vec();
						if input.audio_only { first[4] = 4; }
						else if let Some(video) = video { first.extend_from_slice(video); }
						if let Some(audio) = audio { first.extend_from_slice(audio); }
						first.extend_from_slice(&packet);
						Arc::new(first)
					}).clone()
				} else {
					packet.clone()
				};
				if !attempt.flow.overflowed.load(Relaxed) {
					let size = bytes.len() as u64;
					let previous = attempt.flow.queued_bytes.fetch_add(size, Relaxed);
					if previous + size > QUEUE_BYTES {
						attempt.flow.queued_bytes.fetch_sub(size, Relaxed);
						attempt.flow.overflowed.store(true, Relaxed);
					} else if let Err(error) = attempt.tx.try_send(Queued { packet: bytes, kind, enqueued: Instant::now() }) {
						attempt.flow.queued_bytes.fetch_sub(size, Relaxed);
						if matches!(error, TrySendError::Full(_)) {
							attempt.flow.overflowed.store(true, Relaxed);
						}
					} else {
						attempt.flow.received.fetch_add(1, Relaxed);
					}
				}
			}
			true
		});
	}
}

pub fn publish_args(url: &str, audio_only: bool) -> Vec<String> {
	let mut args = vec![
		"-hide_banner", "-loglevel", "warning", "-nostdin", "-nostats",
		"-stats_period", "0.25", "-progress", "pipe:1",
		"-f", "flv", "-analyzeduration", "500000", "-probesize", "65536", "-i", "pipe:0",
	];
	if audio_only {
		// Missionnaire's radio transcoder discards video anyway. Keep the
		// shared encoder/recording unchanged and omit video on this uplink.
		args.extend(["-map", "0:a:0", "-vn"]);
	} else {
		args.extend(["-map", "0:v:0", "-map", "0:a:0?"]);
	}
	args.extend([
		"-c", "copy", "-flush_packets", "1", "-rw_timeout", "4000000",
		"-flvflags", "no_duration_filesize", "-f", "flv", url,
	]);
	args.into_iter().map(String::from).collect()
}

// After discarding a late AVC delta, its dependents must wait for
// the next keyframe too. Audio and codec headers
// always pass, even during a video gap. This decision belongs to one writer.
fn skip_video(kind: Tag, late: bool, skipping: &mut bool) -> bool {
	match kind {
		Tag::Keyframe => *skipping = false,
		Tag::Delta => {
			*skipping |= late;
			return *skipping;
		}
		_ => {}
	}
	false
}

const STALLED: &str = "RTMP output stopped advancing";

#[derive(Default)]
struct Progress {
	time: u64,
	received: u64,
	input_at: Duration,
	advanced_at: Duration,
	last_report: Option<(&'static str, bool, Duration)>,
	skipped: u64,
	skipped_at: Option<Duration>,
}

impl Progress {
	// Distinguish a blocked output from a shared encoder that stopped sending
	// input. Only fresh media can prove a stalled RTMP writer.
	fn sample(
		&mut self, now: Duration, time: u64, received: u64, skipped: u64,
	) -> Result<Option<(&'static str, bool)>, &'static str> {
		if self.received != received {
			self.received = received;
			self.input_at = now;
		}
		if skipped != self.skipped {
			self.skipped = skipped;
			self.skipped_at = Some(now);
		}
		let advancing = time > self.time;
		let state = if advancing {
			self.time = time;
			self.advanced_at = now;
			"live"
		} else if now - self.input_at >= WARNING {
			self.advanced_at = now;
			"waiting"
		} else if now - self.advanced_at >= STALL {
			return Err(STALLED);
		} else if self.time > 0 && now - self.advanced_at >= WARNING {
			"stalled"
		} else {
			return Ok(None);
		};
		let congested = advancing && self.skipped_at.is_some_and(|at| now - at < WARNING);
		if let Some((previous, shedding, at)) = self.last_report {
			if state == previous && congested == shedding && now - at < WARNING {
				return Ok(None);
			}
		}
		self.last_report = Some((state, congested, now));
		Ok(Some((state, congested)))
	}
}

fn publish(
	bin: &Path, args: &[String], first: Queued, rx: Receiver<Queued>,
	flow: &Arc<Flow>, stopped: impl Fn() -> bool, mut report: impl FnMut(&'static str, bool),
) -> (String, bool) {
	let mut child = match ffmpeg_command(bin).args(args).stdin(Stdio::piped())
		.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
		Ok(child) => child,
		Err(error) => return (error.to_string(), false),
	};
	let mut stdin = child.stdin.take().unwrap();
	let wrote_all = Arc::new(AtomicBool::new(false));
	let writer_completed = wrote_all.clone();
	let writer_flow = flow.clone();
	thread::spawn(move || {
		let mut skipping = false;
		for queued in std::iter::once(first).chain(rx) {
			writer_flow.queued_bytes.fetch_sub(queued.packet.len() as u64, Relaxed);
			let late = writer_flow.live.load(Relaxed) && queued.enqueued.elapsed() >= VIDEO_BACKLOG;
			if skip_video(queued.kind, late, &mut skipping) {
				writer_flow.skipped.fetch_add(1, Relaxed);
				continue;
			}
			if stdin.write_all(&queued.packet).is_err() { return; }
		}
		writer_completed.store(true, Relaxed);
	});
	let progress = Arc::new(AtomicU64::new(0));
	let reader_progress = progress.clone();
	let stdout = child.stdout.take().unwrap();
	let reader = thread::spawn(move || {
		for line in BufReader::new(stdout).lines().map_while(Result::ok) {
			if let Some(time) = line.strip_prefix("out_time_us=").and_then(|value| value.parse::<u64>().ok()) {
				reader_progress.store(time, Relaxed);
			}
		}
	});
	let stderr = child.stderr.take().unwrap();
	let log = thread::spawn(move || publisher_error(BufReader::new(stderr)));
	let started = Instant::now();
	let mut watch = Progress::default();
	let mut timed_out = false;
	while !stopped() && !flow.overflowed.load(Relaxed) {
		if !matches!(child.try_wait(), Ok(None)) { break; }
		match watch.sample(started.elapsed(), progress.load(Relaxed), flow.received.load(Relaxed), flow.skipped.load(Relaxed)) {
			Err(_) => { timed_out = true; break; }
			Ok(Some((state, congested))) => {
				if state == "live" { flow.live.store(true, Relaxed); }
				report(state, congested);
			}
			Ok(None) => {}
		}
		thread::sleep(TICK);
	}
	let exited = child.try_wait().ok().flatten();
	if exited.is_none() { let _ = child.kill(); }
	let _ = child.wait();
	let _ = reader.join();
	let drained = exited.is_some_and(|status| status.success()) && wrote_all.load(Relaxed);
	let reason = match log.join() {
		Ok(line) if authentication_rejected(&line) => line,
		_ if timed_out => STALLED.to_owned(),
		Ok(line) if !line.is_empty() => line,
		_ => "RTMP connection closed".to_owned(),
	};
	(reason, drained)
}

fn publisher_error(stderr: impl BufRead) -> String {
	let mut last = String::new();
	let mut transport = None;
	for line in stderr.lines().map_while(Result::ok) {
		// Keep consuming stderr even after a terminal error so FFmpeg can exit.
		if authentication_rejected(&last) { continue; }
		// FFmpeg often ends with a generic "Error closing file". Retain a known
		// transport error without keeping an earlier server message or URL.
		if transport.is_none() {
			transport = crate::diagnostics::TRANSPORT_ERRORS.into_iter().find(|message| line.contains(message));
		}
		last = line;
	}
	if last.contains("Error closing file:") && !authentication_rejected(&last) {
		if let Some(message) = transport { return message.to_owned(); }
	}
	redact_stream_urls(&last)
}

fn failure_reason(overflowed: bool, reason: &str) -> &str {
	if !overflowed { return reason; }
	// Keep the terminal status without copying a server-supplied message into the overflow log.
	if reason.contains("Server returned 401") { return "Server returned 401 Unauthorized"; }
	if reason.contains("Server returned 403") { return "Server returned 403 Forbidden"; }
	QUEUE_FULL
}

fn authentication_rejected(line: &str) -> bool {
	line.contains("Server returned 401") || line.contains("Server returned 403")
}

#[cfg(test)]
mod tests {
	use super::*;

	fn subscribe(hub: &PacketHub, capacity: usize, audio_only: bool) -> (Arc<Subscription>, Receiver<Queued>, Arc<Flow>) {
		let input = Arc::new(Subscription { audio_only, ..Default::default() });
		let flow = Arc::new(Flow::default());
		let (tx, rx) = sync_channel(capacity);
		*input.attempt.lock().unwrap() = Some(Attempt {
			tx, waiting_for_start: true, flow: flow.clone(),
		});
		hub.subscribers.lock().unwrap().push(Arc::downgrade(&input));
		(input, rx, flow)
	}

	fn tag(kind: u8, data: &[u8]) -> Vec<u8> {
		let mut bytes = vec![kind, 0, 0, data.len() as u8, 0, 0, 0, 0, 0, 0, 0];
		bytes.extend_from_slice(data);
		bytes.extend_from_slice(&((11 + data.len()) as u32).to_be_bytes());
		bytes
	}

	#[test]
	fn closing_errors_do_not_hide_known_connection_failures_or_rejections() {
		let reset = "rtmp://host/live/secret: Connection reset by peer\nError closing file: End of file";
		assert_eq!(publisher_error(reset.as_bytes()), "Connection reset by peer");
		let rejected = "Broken pipe\nrtmps://host/live/secret: Server returned 403\nError closing file: I/O error";
		let reason = publisher_error(rejected.as_bytes());
		assert!(authentication_rejected(&reason));
		assert!(!reason.contains("secret"));
	}

	#[test]
	fn queue_overflow_preserves_authentication_rejection() {
		for reason in ["Server returned 401 Unauthorized", "Server returned 403 Forbidden"] {
			assert_eq!(failure_reason(true, &format!("{reason} (server detail)")), reason);
			assert!(authentication_rejected(failure_reason(true, reason)));
		}
		assert_eq!(failure_reason(true, "RTMP connection closed"), QUEUE_FULL);
		assert_eq!(failure_reason(false, "RTMP connection closed"), "RTMP connection closed");
	}

	#[test]
	fn retries_when_the_previous_publisher_still_holds_the_stream_name() {
		assert!(!authentication_rejected("NetStream.Publish.BadName"));
		assert!(!authentication_rejected("Server returned 429 Too Many Requests"));
		assert!(authentication_rejected("Server returned 403 Forbidden"));
	}

	#[test]
	fn radio_starts_on_audio_while_video_waits_for_a_keyframe() {
		let hub = PacketHub::default();
		let (_subscriber, rx, _) = subscribe(&hub, 8, false);
		let (_radio, radio_rx, radio_overflow) = subscribe(&hub, 2, true);
		let video = tag(9, &[0x17, 0, 11]);
		let audio = tag(8, &[0xaf, 0, 22]);
		let first_audio = tag(8, &[0xaf, 1, 23]);
		let delta = tag(9, &[0x27, 1, 33]);
		let key = tag(9, &[0x17, 1, 44]);
		let last_audio = tag(8, &[0xaf, 1, 55]);
		let mut header = FLV_HEADER;
		header[4] = 5;
		let mut media = header.to_vec();
		for packet in [&first_audio, &audio, &first_audio, &video, &delta, &key, &delta, &last_audio] {
			media.extend_from_slice(packet);
		}
		hub.read(media.as_slice()).unwrap();
		let expected = [header.as_slice(), &video, &audio, &key].concat();
		assert_eq!(*rx.try_recv().unwrap().packet, expected);
		assert_eq!(*rx.try_recv().unwrap().packet, delta);
		assert_eq!(*rx.try_recv().unwrap().packet, last_audio);
		assert!(matches!(rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Disconnected)));
		header[4] = 4;
		assert!(!radio_overflow.overflowed.load(Relaxed));
		assert_eq!(*radio_rx.try_recv().unwrap().packet, [header.as_slice(), &audio, &first_audio].concat());
		assert_eq!(*radio_rx.try_recv().unwrap().packet, last_audio);
		assert!(matches!(radio_rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Disconnected)));
	}

	#[test]
	fn absorbs_short_bursts_but_caps_a_stalled_queue() {
		let hub = PacketHub::default();
		let (_subscriber, _rx, flow) = subscribe(&hub, QUEUE_PACKETS, false);
		let video = tag(9, &[0x17, 0, 11]);
		let key = Arc::new(tag(9, &[0x17, 1, 22]));
		let delta = Arc::new(tag(9, &[0x27, 1, 33]));
		hub.send(key, Tag::Keyframe, &FLV_HEADER, Some(&video), None);
		// Four seconds at the largest supported frame rate plus 48 kHz AAC.
		for _ in 1..(60 + 47) * 4 {
			hub.send(delta.clone(), Tag::Other, &FLV_HEADER, Some(&video), None);
		}
		assert!(!flow.overflowed.load(Relaxed));
		for _ in (60 + 47) * 4..=QUEUE_PACKETS {
			hub.send(delta.clone(), Tag::Other, &FLV_HEADER, Some(&video), None);
		}
		assert!(flow.overflowed.load(Relaxed));
	}

	#[test]
	fn byte_limit_still_applies_before_packet_limit() {
		let hub = PacketHub::default();
		let (_subscriber, rx, flow) = subscribe(&hub, QUEUE_PACKETS, false);
		let video = tag(9, &[0x17, 0, 11]);
		let key = Arc::new(tag(9, &[0x17, 1, 22]));
		hub.send(key, Tag::Keyframe, &FLV_HEADER, Some(&video), None);
		let large = Arc::new(vec![0; QUEUE_BYTES as usize / 2]);
		hub.send(large.clone(), Tag::Other, &FLV_HEADER, Some(&video), None);
		assert!(!flow.overflowed.load(Relaxed));
		hub.send(large, Tag::Other, &FLV_HEADER, Some(&video), None);
		assert!(flow.overflowed.load(Relaxed));
		assert_eq!(rx.try_iter().count(), 2);
	}

	#[test]
	fn an_overflowed_output_leaves_other_outputs_and_can_rejoin() {
		let hub = PacketHub::default();
		let (slow, _slow_rx, flow) = subscribe(&hub, 1, false);
		let (_healthy, healthy_rx, healthy_flow) = subscribe(&hub, 8, false);
		let video = tag(9, &[0x17, 0, 11]);
		let key = Arc::new(tag(9, &[0x17, 1, 22]));
		let delta = Arc::new(tag(9, &[0x27, 1, 33]));
		hub.send(key.clone(), Tag::Keyframe, &FLV_HEADER, Some(&video), None);
		hub.send(delta.clone(), Tag::Other, &FLV_HEADER, Some(&video), None);
		assert!(flow.overflowed.load(Relaxed));
		assert!(!healthy_flow.overflowed.load(Relaxed));
		drop(slow);
		let (_reconnecting, recovered_rx, _) = subscribe(&hub, 8, false);
		hub.send(delta, Tag::Other, &FLV_HEADER, Some(&video), None);
		assert!(recovered_rx.try_recv().is_err());
		hub.send(key.clone(), Tag::Keyframe, &FLV_HEADER, Some(&video), None);
		assert_eq!(*recovered_rx.try_recv().unwrap().packet, [FLV_HEADER.as_slice(), &video, &key].concat());
		assert_eq!(healthy_rx.try_iter().count(), 4);
	}

	#[test]
	fn audio_only_publisher_never_maps_video() {
		let args = publish_args("rtmp://localhost:1935/live/radio", true);
		assert!(args.windows(2).any(|pair| pair == ["-map", "0:a:0"]));
		assert!(args.iter().any(|arg| arg == "-vn"));
		assert!(!args.iter().any(|arg| arg == "0:v:0"));
		let video = publish_args("rtmp://localhost:1935/live/video", false);
		assert!(video.windows(2).any(|pair| pair == ["-map", "0:v:0"]));
		assert!(!video.iter().any(|arg| arg == "-vn"));
	}

	#[test]
	fn retries_back_off_even_when_short_attempts_manage_to_send_media() {
		let mut backoff = Backoff::default();
		let mut now = Instant::now();
		for expected in [500, 1000, 2000, 4000, 8000, 8000] {
			backoff.observe(now, true);
			now += Duration::from_secs(4);
			backoff.observe(now, true);
			assert_eq!(backoff.failed().as_millis(), expected);
		}
		backoff.observe(now, true);
		backoff.observe(now + STABLE, false);
		backoff.observe(now + STABLE, true);
		assert_eq!(backoff.failed().as_millis(), 8000);
		now += STABLE;
		backoff.observe(now, true);
		backoff.observe(now + STABLE, true);
		assert_eq!(backoff.failed().as_millis(), 500);
	}

	#[test]
	fn slow_video_waits_for_a_clean_keyframe_and_keeps_audio() {
		let mut skipping = false;
		assert!(!skip_video(Tag::Delta, false, &mut skipping));
		assert!(skip_video(Tag::Delta, true, &mut skipping));
		for kind in [Tag::AacHeader, Tag::AacFrame, Tag::Other] {
			assert!(!skip_video(kind, true, &mut skipping));
		}
		assert!(skip_video(Tag::Delta, false, &mut skipping));
		assert!(!skip_video(Tag::Keyframe, true, &mut skipping));
		assert!(!skip_video(Tag::Delta, false, &mut skipping));
	}

	#[test]
	fn progress_needs_advancing_media_and_detects_source_starvation_separately() {
		let mut watch = Progress::default();
		let sec = Duration::from_secs;
		assert_eq!(watch.sample(sec(0), 0, 1, 0), Ok(None));
		assert_eq!(watch.sample(sec(1), 25, 3, 0), Ok(Some(("live", false))));
		assert_eq!(watch.sample(sec(2), 45, 4, 2), Ok(Some(("live", true))));
		assert_eq!(watch.sample(sec(3), 46, 5, 2), Ok(None));
		assert_eq!(watch.sample(sec(4), 55, 9, 2), Ok(Some(("live", false))));
		assert_eq!(watch.sample(sec(6), 55, 9, 2), Ok(Some(("waiting", false))));
		assert_eq!(watch.sample(sec(20), 55, 9, 2), Ok(Some(("waiting", false))));
		assert_eq!(watch.sample(sec(21), 55, 10, 2), Ok(None));
		assert_eq!(watch.sample(sec(22), 56, 11, 2), Ok(Some(("live", false))));
		assert_eq!(watch.sample(sec(24), 56, 30, 2), Ok(Some(("stalled", false))));
		assert_eq!(watch.sample(sec(28), 56, 60, 2), Err(STALLED));
	}

	#[test]
	#[ignore = "requires FFmpeg and loopback RTMP"]
	fn reconnects_after_losing_a_real_receiver_without_restarting_the_sibling() {
		use std::net::TcpListener;
		use std::sync::mpsc::channel;
		let bin = crate::ffmpeg::resolve_ffmpeg().unwrap();
		let temp = tempfile::tempdir().unwrap();
		let address = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
		let url = format!("rtmp://{address}/live/test");
		// A small Windows pipe can fill while the test waits for delivery.
		// Truncate on each connection so only the replacement receiver counts.
		let progress = temp.path().join("receiver.progress");
		let errors = temp.path().join("receiver.log");
		let listen = || ffmpeg_command(&bin).args([
			"-v", "error", "-nostdin", "-listen", "1", "-timeout", "12",
			"-analyzeduration", "200000", "-probesize", "32768", "-i", &url,
			"-map", "0:v:0", "-map", "0:a:0", "-progress", "pipe:1", "-f", "null", "-",
		]).stdout(std::fs::File::create(&progress).unwrap())
			.stderr(std::fs::File::create(&errors).unwrap()).spawn().unwrap();
		let mut receiver = listen();
		let hub = Arc::new(PacketHub::default());
		let (events, reports) = channel();
		let spawn = |destination: &str, primary: bool| {
			let worker = Arc::new(Subscription::default());
			hub.subscribers.lock().unwrap().push(Arc::downgrade(&worker));
			let (hub, bin, events) = (hub.clone(), bin.clone(), events.clone());
			let args = publish_args(destination, false);
			thread::spawn(move || {
				hub.run(&worker, &bin, &args, |report| {
					let _ = events.send((primary, report.state, report.reconnect_ms, report.retry_ms));
				}, |event, fields| eprintln!("primary={primary} {event} {fields}"))
			})
		};
		let primary = spawn(&url, true);
		let sibling = spawn(temp.path().join("sibling.flv").to_str().unwrap(), false);
		let mut source = ffmpeg_command(&bin).args([
			"-v", "error", "-re", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
			"-t", "9", "-c:v", "libx264", "-g", "30", "-preset", "veryfast", "-tune", "zerolatency",
			"-c:a", "aac", "-f", "flv", "pipe:1",
		]).stdout(Stdio::piped()).spawn().unwrap();
		let input = source.stdout.take().unwrap();
		let relay = thread::spawn(move || hub.read(input).unwrap());
		let (mut connected, mut disconnected, mut rejoined, mut sibling_live) = (false, false, false, false);
		let deadline = Instant::now() + Duration::from_secs(14);
		while Instant::now() < deadline {
			let Ok((primary, state, elapsed, delay)) = reports.recv_timeout(Duration::from_secs(8)) else { break; };
			if !primary {
				assert_eq!(state, "live", "The unaffected connection was disturbed");
				sibling_live = true;
			} else if state == "live" && !connected {
				connected = true;
				receiver.kill().unwrap();
				receiver.wait().unwrap();
			} else if connected && !disconnected && state == "reconnecting" {
				disconnected = true;
				assert!(delay >= 500);
				receiver = listen();
			} else if disconnected && state == "live" {
				if rejoined { break; } // wait for a second advancing heartbeat
				assert!(elapsed.unwrap() >= 500);
				rejoined = true;
			}
		}
		// Let the producer finish a complete FLV packet and exercise the normal drain.
		assert!(source.wait().unwrap().success());
		relay.join().unwrap();
		// Release a blocked socket before waiting for the publishing thread.
		let _ = receiver.kill();
		receiver.wait().unwrap();
		primary.join().unwrap();
		assert!(sibling.join().unwrap());
		let decoded = std::fs::read_to_string(progress).unwrap();
		assert!(sibling_live && disconnected && rejoined, "{}", std::fs::read_to_string(errors).unwrap());
		assert!(decoded.lines().filter_map(|line| line.strip_prefix("frame="))
			.any(|n| n.trim().parse::<usize>().unwrap_or(0) >= 15), "Receiver progress: {decoded}");
	}

	#[test]
	#[ignore = "requires FFmpeg"]
	fn bootstrapped_packets_remux_and_decode_with_audio() {
		let ffmpeg = crate::ffmpeg::resolve_ffmpeg().unwrap();
		let source = ffmpeg_command(&ffmpeg).args([
			"-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
			"-t", "2", "-c:v", "libx264", "-g", "30", "-preset", "veryfast", "-tune", "zerolatency",
			"-c:a", "aac", "-output_ts_offset", "30", "-f", "flv", "pipe:1",
		]).output().unwrap();
		assert!(source.status.success(), "{}", String::from_utf8_lossy(&source.stderr));

		for (audio_only, congested) in [(true, false), (false, false), (false, true)] {
			let hub = PacketHub::default();
			let (_subscriber, rx, flow) = subscribe(&hub, QUEUE_PACKETS, audio_only);
			hub.read(source.stdout.as_slice()).unwrap();
			assert!(!flow.overflowed.load(Relaxed));
			// The publishing command reserves stdout for progress. Keep the decoded
			// media separate by using stderr for progress during the fixture.
			let mut args = publish_args("pipe:1", audio_only);
			let progress_pipe = args.iter().position(|arg| arg == "-progress").unwrap() + 1;
			args[progress_pipe] = "pipe:2".into();
			let mut publisher = ffmpeg_command(&ffmpeg).args(args)
				.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
			let mut stdin = publisher.stdin.take().unwrap();
			let packets: Vec<_> = rx.try_iter().collect();
			assert!(!packets.is_empty());
			let input = thread::spawn(move || {
				let mut skipping = false;
				let mut dropped = 0;
				for queued in packets {
					if skip_video(queued.kind, congested && dropped == 0, &mut skipping) {
						dropped += 1;
						continue;
					}
					stdin.write_all(&queued.packet).unwrap();
				}
				assert!(!skipping, "video did not restart at the next keyframe");
				assert_eq!(dropped > 0, congested);
			});
			let published = publisher.wait_with_output().unwrap();
			input.join().unwrap();
			assert!(published.status.success(), "{}", String::from_utf8_lossy(&published.stderr));
			assert!(published.stdout.starts_with(b"FLV"));

			let mut decoder = ffmpeg_command(&ffmpeg);
			decoder.args(["-v", "error", "-xerror", "-f", "flv", "-i", "pipe:0", "-map", "0:a:0"]);
			if !audio_only { decoder.args(["-map", "0:v:0"]); }
			let mut decoder = decoder.args(["-f", "null", "-"])
				.stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
			decoder.stdin.take().unwrap().write_all(&published.stdout).unwrap();
			let decoded = decoder.wait_with_output().unwrap();
			assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
		}
	}
}
