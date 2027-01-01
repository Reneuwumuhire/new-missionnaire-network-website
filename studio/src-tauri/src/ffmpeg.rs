//! Owns the capture encoder and local recording. RTMP outputs consume its encoded packets.

use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::diagnostics::{redact_stream_urls, Logs};

use crate::publisher::{publish_args, PacketHub, Publisher};

// MediaRecorder chunks contain dependent frames. If this fills, restart the
// capture instead of discarding bytes from the middle of the container.
const CHUNK_QUEUE: usize = 12;
/// stderr lines kept so a crash can be explained instead of just reported.
const LOG_TAIL: usize = 40;

#[derive(Debug, Clone, Deserialize)]
pub struct Target {
	pub name: String,
	/// Full ingest URL including the stream key, e.g.
	/// `rtmp://a.rtmp.youtube.com/live2/xxxx-xxxx`.
	pub url: String,
	#[serde(default)]
	pub audio_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamConfig {
	/// Container MediaRecorder actually produced — the webview probes support
	/// and tells us, we don't guess. "webm" or "mp4".
	pub container: String,
	pub targets: Vec<Target>,
	pub fps: u32,
	#[cfg(windows)]
	pub video_size: Option<[u32; 2]>,
	pub video_bitrate_kbps: u32,
	pub audio_bitrate_kbps: u32,
	/// "hardware" (platform encoder when available) or "software" (libx264).
	pub encoder: String,
	pub has_audio: bool,
	pub record_local: bool,
	#[serde(default)]
	pub feed_held: bool,
	#[serde(default = "default_recording_format")]
	pub recording_format: String,
	pub recording_title: Option<String>,
	#[serde(default = "default_recording_video_bitrate")]
	pub recording_video_bitrate_kbps: u32,
	#[serde(default = "default_recording_audio_bitrate")]
	pub recording_audio_bitrate_kbps: u32,
}

fn default_recording_format() -> String {
	"video".into()
}
fn default_recording_video_bitrate() -> u32 {
	3500
}
fn default_recording_audio_bitrate() -> u32 {
	160
}

#[derive(Debug, Clone, Serialize)]
pub struct FfmpegInfo {
	pub path: String,
	pub version: String,
	pub hardware_h264: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct StreamStats {
	pub frames: u64,
	pub fps: f64,
	pub bitrate_kbps: f64,
	pub out_time_ms: u64,
	pub dropped_frames: u64,
	pub duplicated_frames: u64,
	pub speed: f64,
	/// Encoded bytes produced so far, before network congestion or retries.
	pub total_bytes: u64,
	/// Times the capture encoder input queue reached its limit.
	pub backpressure_events: u64,
}

impl StreamStats {
	fn diagnostic_summary(&self) -> String {
		format!(
			"frames={}, fps={:.1}, speed={:.2}, dropped_frames={}, duplicated_frames={}, capture_backpressure={}, output_ms={}",
			self.frames, self.fps, self.speed, self.dropped_frames, self.duplicated_frames, self.backpressure_events, self.out_time_ms,
		)
	}
}

struct Running {
	run_id: u64,
	tx: SyncSender<Vec<u8>>,
	child: Arc<Mutex<Child>>,
	backpressure: Arc<AtomicU64>,
	hub: Option<Arc<PacketHub>>,
	main: Vec<Publisher>,
	held: Vec<Publisher>,
}

#[derive(Default)]
pub struct Encoder {
	running: Mutex<Option<Running>>,
	next_run_id: AtomicU64,
}

// ── ffmpeg discovery ──────────────────────────────────────────────
// A macOS .app is launched by Finder, which does not source a login shell, so
// /opt/homebrew/bin is missing from PATH. Look there explicitly.
const FFMPEG_CANDIDATES: &[&str] = &[
	"/opt/homebrew/bin/ffmpeg",
	"/usr/local/bin/ffmpeg",
	"/usr/bin/ffmpeg",
	"/opt/local/bin/ffmpeg",
];

/// Windows GUI apps otherwise show a blank console for every FFmpeg probe and
/// for the long-running encoder. Pipes still work with CREATE_NO_WINDOW.
pub fn ffmpeg_command(path: impl AsRef<std::ffi::OsStr>) -> Command {
	#[allow(unused_mut)]
	let mut command = Command::new(path);
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
	}
	command
}

pub fn resolve_ffmpeg() -> Result<PathBuf, String> {
	if let Ok(explicit) = std::env::var("FFMPEG_PATH") {
		let p = PathBuf::from(explicit);
		if p.is_file() {
			return Ok(p);
		}
	}
	// Release installers carry FFmpeg in their resource directory. Prefer that
	// known build over a different installation found on the user's PATH.
	if let Ok(executable) = std::env::current_exe() {
		if let Some(directory) = executable.parent() {
			let name = format!("ffmpeg-{}{}", std::env::consts::ARCH, std::env::consts::EXE_SUFFIX);
			for resources in [directory.join("binaries"), directory.join("../Resources/binaries")] {
				let path = resources.join(&name);
				if path.is_file() { return Ok(path); }
			}
		}
	}
	for candidate in FFMPEG_CANDIDATES {
		let p = PathBuf::from(candidate);
		if p.is_file() {
			return Ok(p);
		}
	}
	// Last resort: whatever PATH we did inherit (covers `pnpm studio` from a
	// terminal, and Linux/Windows installs).
	if ffmpeg_command("ffmpeg")
		.arg("-version")
		.stdout(Stdio::null())
		.stderr(Stdio::null())
		.status()
		.is_ok()
	{
		return Ok(PathBuf::from("ffmpeg"));
	}
	Err("FFmpeg introuvable. Réinstallez Studio ou définissez FFMPEG_PATH.".into())
}

#[cfg(windows)]
fn probe_windows_h264(bin: &Path, [width, height]: [u32; 2], fps: u32, bitrate: u32) -> Option<&'static str> {
	if !(2..=4096).contains(&width) || !(2..=2160).contains(&height) || width % 2 != 0 || height % 2 != 0 {
		return None;
	}
	// A listed encoder can still lack a compatible GPU or driver.
	["h264_nvenc", "h264_qsv", "h264_amf"].into_iter().find(|codec| {
		let mut child = match ffmpeg_command(bin)
			.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i"])
			.arg(format!("color=size={width}x{height}:rate={}", fps.clamp(10, 60)))
			.args(video_encoder_args(fps, bitrate, codec))
			.args(["-frames:v", "8", "-abort_on", "empty_output", "-f", "flv", "pipe:1"])
			.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()
		{
			Ok(child) => child,
			Err(_) => return false,
		};
		let deadline = Instant::now() + Duration::from_secs(2);
		while let Ok(None) = child.try_wait() {
			if Instant::now() >= deadline {
				if child.kill().is_ok() { let _ = child.wait(); }
				return false;
			}
			thread::sleep(Duration::from_millis(25));
		}
		child.try_wait().is_ok_and(|status| status.is_some_and(|status| status.success()))
	})
}

pub fn probe_ffmpeg() -> Result<FfmpegInfo, String> {
	let path = resolve_ffmpeg()?;
	let out = ffmpeg_command(&path)
		.args(["-hide_banner", "-encoders"])
		.output()
		.map_err(|e| format!("ffmpeg illisible: {e}"))?;
	if !out.status.success() { return Err("Impossible de vérifier les encodeurs FFmpeg".into()); }
	let encoders = String::from_utf8_lossy(&out.stdout);
	if !encoders.contains("libx264") || !encoders.contains(" aac ") {
		return Err("FFmpeg ne contient pas les encodeurs H.264/AAC requis".into());
	}

	let version_out = ffmpeg_command(&path)
		.arg("-version")
		.output()
		.map_err(|e| format!("ffmpeg illisible: {e}"))?;
	let version = String::from_utf8_lossy(&version_out.stdout)
		.lines()
		.next()
		.unwrap_or("ffmpeg")
		.to_string();

	Ok(FfmpegInfo {
		path: path.to_string_lossy().to_string(),
		version,
		hardware_h264: {
			#[cfg(windows)]
			{ probe_windows_h264(&path, [1280, 720], 30, 3500).is_some() }
			#[cfg(not(windows))]
			{ cfg!(target_os = "macos") && encoders.contains("h264_videotoolbox") }
		},
	})
}

// ── argument building ─────────────────────────────────────────────

/// Validate the same ingest URL format for preview and held destinations.
fn validate_url(url: &str) -> Result<(), String> {
	let scheme_ok = url.starts_with("rtmp://") || url.starts_with("rtmps://");
	if !scheme_ok {
		return Err("URL non supportée (rtmp:// ou rtmps:// attendu)".into());
	}
	if url.len() > 2048 {
		return Err("URL trop longue".into());
	}
	for c in url.chars() {
		if c.is_control() || c.is_whitespace() || matches!(c, '|' | '[' | ']' | '\'' | '"' | '\\') {
			return Err(format!("Caractère interdit dans l'URL de diffusion : {c:?}"));
		}
	}
	Ok(())
}

#[cfg(test)]
fn build_args(cfg: &StreamConfig) -> Result<Vec<String>, String> {
	build_args_with_path(cfg, None, None)
}

fn video_encoder_args(fps: u32, bitrate: u32, codec: &str) -> Vec<String> {
	let fps = fps.clamp(10, 60);
	let vk = bitrate.clamp(300, 20_000);
	let mut a = vec!["-c:v".into(), codec.into()];
	let options: &[&str] = match codec {
		"h264_videotoolbox" => &["-realtime", "1", "-allow_sw", "1", "-prio_speed", "1"],
		"h264_nvenc" => &["-preset", "p4", "-tune", "ll", "-rc", "cbr", "-bf", "0"],
		"h264_qsv" => &["-async_depth", "1", "-look_ahead", "0", "-bf", "0"],
		"h264_amf" => &["-usage", "lowlatency", "-rc", "cbr", "-bf", "0"],
		_ => &[
			"-preset", "veryfast", "-tune", "zerolatency", "-sc_threshold", "0",
			"-refs", "1", "-x264-params", "nal-hrd=cbr:force-cfr=1",
		],
	};
	a.extend(options.iter().map(|arg| (*arg).to_owned()));
	let pixel_format = if codec == "libx264" || codec == "h264_videotoolbox" { "yuv420p" } else { "nv12" };
	a.extend([
		"-profile:v".into(), "high".into(), "-pix_fmt".into(), pixel_format.into(),
		"-colorspace".into(), "bt709".into(), "-color_primaries".into(), "bt709".into(),
		"-color_trc".into(), "bt709".into(), "-b:v".into(), format!("{vk}k"),
		"-minrate".into(), format!("{vk}k"), "-maxrate".into(), format!("{vk}k"),
		"-bufsize".into(), format!("{}k", vk * 2),
		// A two-second GOP lets the RTMP publisher reconnect on a new keyframe.
		"-r".into(), fps.to_string(), "-g".into(), (fps * 2).to_string(),
		"-keyint_min".into(), fps.to_string(),
	]);
	a
}

fn video_args(cfg: &StreamConfig, windows_codec: Option<&str>) -> Vec<String> {
	let ak = cfg.audio_bitrate_kbps.clamp(48, 320);
	let codec = if cfg.encoder == "software" {
		"libx264"
	} else {
		windows_codec.unwrap_or(if cfg!(target_os = "macos") { "h264_videotoolbox" } else { "libx264" })
	};

	let mut a = ["-map", "0:v:0", "-map", "0:a:0?"].map(String::from).to_vec();
	a.extend(video_encoder_args(cfg.fps, cfg.video_bitrate_kbps, codec));
	macro_rules! push {
		($($v:expr),+ $(,)?) => { $( a.push($v.to_string()); )+ };
	}

	if cfg.has_audio {
		// Correct small WebAudio/MediaRecorder clock drift without changing pitch.
		push!("-af", "aresample=async=1000:first_pts=0");
	}
	push!("-c:a", "aac", "-b:a", format!("{ak}k"), "-ar", "48000", "-ac", "2");
	a
}

fn build_args_with_path(cfg: &StreamConfig, local_path: Option<&str>, windows_codec: Option<&str>) -> Result<Vec<String>, String> {
	if cfg.targets.is_empty() && local_path.is_none() && !cfg.feed_held {
		return Err("Aucune destination activée".into());
	}
	for target in &cfg.targets {
		validate_url(&target.url).map_err(|err| format!("{} — {err}", target.name))?;
	}
	let container = match cfg.container.as_str() {
		"webm" => "webm",
		"mp4" => "mp4",
		other => return Err(format!("Conteneur inconnu: {other}")),
	};

	let mut a = Vec::new();
	macro_rules! push {
		($($v:expr),+ $(,)?) => { $( a.push($v.to_string()); )+ };
	}

	push!("-hide_banner", "-loglevel", "warning", "-nostdin", "-nostats");
	push!("-fflags", "+genpts", "-thread_queue_size", "128", "-f", container, "-i", "pipe:0");
	push!("-progress", "pipe:2");

	let local_video = local_path.filter(|_| cfg.recording_format != "audio");
	let publish = !cfg.targets.is_empty() || cfg.feed_held;
	let share = publish && local_video.is_some()
		&& cfg.video_bitrate_kbps == cfg.recording_video_bitrate_kbps
		&& (!cfg.has_audio || cfg.audio_bitrate_kbps == cfg.recording_audio_bitrate_kbps);
	if publish {
		if container == "mp4" {
			push!("-map", "0:v:0", "-map", "0:a:0?", "-c", "copy");
		} else {
			a.extend(video_args(cfg, windows_codec));
		}
		if let Some(path) = local_video.filter(|_| share) {
			// tee's single-quoted token preserves spaces, backslashes and pipes in a directory name.
			let path = path.replace('\'', "'\\''");
			push!("-flags", "+global_header", "-flush_packets", "1", "-f", "tee",
				format!("[f=flv:flvflags=no_duration_filesize:flush_packets=1]pipe:1|[f=mp4:movflags=+frag_keyframe+empty_moov]'{path}'"));
		} else {
			push!("-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1");
		}
	}
	if let Some(path) = local_path {
		if !matches!(cfg.recording_format.as_str(), "audio" | "video" | "both") {
			return Err("Format d’enregistrement inconnu".into());
		}
		if cfg.recording_format != "video" && !cfg.has_audio {
			return Err("Une source audio est nécessaire pour enregistrer en MP3".into());
		}
		if let Some(path) = local_video.filter(|_| !share) {
			let mut local = cfg.clone();
			local.video_bitrate_kbps = cfg.recording_video_bitrate_kbps;
			local.audio_bitrate_kbps = cfg.recording_audio_bitrate_kbps;
			// A separate recording would need a second concurrent hardware session.
			a.extend(video_args(&local, windows_codec.filter(|_| !publish)));
			push!("-movflags", "+frag_keyframe+empty_moov", "-f", "mp4", path);
		}
		if cfg.recording_format != "video" {
			let audio_path = PathBuf::from(path).with_extension("mp3");
			push!("-map", "0:a:0", "-vn", "-c:a", "libmp3lame",
				"-b:a", format!("{}k", cfg.recording_audio_bitrate_kbps.clamp(48, 320)),
				"-ar", "48000", "-ac", "2", "-af", "aresample=async=1000:first_pts=0",
				"-f", "mp3", audio_path.to_string_lossy());
		}
	}
	Ok(a)
}

fn video_output_modes(args: &[String]) -> impl Iterator<Item = &str> {
	args.windows(2)
		.filter(|pair| pair[0] == "-c:v" || (pair[0] == "-c" && pair[1] == "copy"))
		.map(|pair| pair[1].as_str())
}

/// Same args, with every stream key replaced by `***` — for logs and for the
/// "show me the command" panel in the UI.
pub fn redact(args: &[String]) -> Vec<String> {
	args.iter()
		.map(|arg| {
			if !arg.contains("rtmp://") && !arg.contains("rtmps://") {
				return arg.clone();
			}
			arg.split('|')
				.map(|part| match part.rsplit_once('/') {
					Some((head, key)) if !key.is_empty() => format!("{head}/***"),
					_ => part.to_string(),
				})
				.collect::<Vec<_>>()
				.join("|")
		})
		.collect()
}

// ── lifecycle ─────────────────────────────────────────────────────

impl Encoder {
	pub fn is_running(&self) -> bool {
		self.running.lock().is_ok_and(|running| running.is_some())
	}

	pub fn start(
		&self, app: &AppHandle, cfg: StreamConfig, group: &str,
	) -> Result<(Vec<String>, Option<String>, u64), String> {
		let bin = resolve_ffmpeg()?;
		let windows_codec = None;
		#[cfg(windows)]
		let windows_codec = if group != "held" && cfg.encoder == "hardware" &&
			((cfg.container == "webm" && (!cfg.targets.is_empty() || cfg.feed_held)) ||
				(cfg.record_local && cfg.recording_format != "audio"))
		{
			let bitrate = if cfg.targets.is_empty() && !cfg.feed_held {
				cfg.recording_video_bitrate_kbps
			} else {
				cfg.video_bitrate_kbps
			};
			probe_windows_h264(&bin, cfg.video_size.unwrap_or([1280, 720]), cfg.fps, bitrate)
		} else { windows_codec };
		let mut running = self.running.lock().map_err(|error| error.to_string())?;
		let run_id = self.next_run_id.fetch_add(1, Ordering::Relaxed) + 1;
		for target in &cfg.targets {
			validate_url(&target.url).map_err(|err| format!("{} — {err}", target.name))?;
		}
		let outputs = |hub: &Arc<PacketHub>| {
			cfg.targets.iter().enumerate().map(|(index, target)| {
				hub.start(app.clone(), &bin, target.url.clone(), target.audio_only && cfg.has_audio, group.to_owned(), run_id, index)
			}).collect()
		};
		if group == "held" {
			let run = running.as_mut().ok_or("Aucune capture en cours")?;
			let hub = run.hub.as_ref().ok_or("Aucune sortie en attente au démarrage")?;
			if !run.held.is_empty() || cfg.targets.is_empty() {
				return Err("Impossible de démarrer les destinations en attente".into());
			}
			run.held = outputs(hub);
			return Ok((redact(&publish_args(&cfg.targets[0].url, cfg.targets[0].audio_only && cfg.has_audio)), None, run_id));
		}
		if !matches!(group, "main" | "recording") || running.is_some() {
			return Err("Cette diffusion est déjà en cours".into());
		}
		let mut reserved = None;
		let local_path = if cfg.record_local {
			let dir = app.path().video_dir()
				.map_err(|error| format!("Dossier Vidéos/Films introuvable: {error}"))?
				.join("Missionnaire Studio");
			fs::create_dir_all(&dir).map_err(|error| format!("Dossier d’enregistrement impossible: {error}"))?;
			let purpose = if group == "recording" { "Manual" } else { "Broadcast" };
			let extension = if cfg.recording_format == "audio" { "mp3" } else { "mp4" };
			if cfg.recording_format != "video" {
				if let Some(title) = cfg.recording_title.as_deref() {
					reserved = reserve_session_recording(&dir, title, extension)
						.map_err(|error| format!("Fichier d’enregistrement impossible: {error}"))?;
				}
			}
			let path = reserved.as_ref().map(|files| files.paths[0].clone()).unwrap_or_else(|| dir.join(
				format!("Missionnaire Studio {purpose} {}-{run_id}.{extension}", chrono_stamp())
			));
			Some(path.to_string_lossy().into_owned())
		} else {
			None
		};
		let event_group = group.to_owned();
		let mut args = build_args_with_path(&cfg, local_path.as_deref(), windows_codec)?;
		if reserved.is_some() { args.insert(0, "-y".into()); }
		let mut codecs = video_output_modes(&args);
		let codec = codecs.next().unwrap_or("none");
		let recording_codec = codecs.next().unwrap_or("none");
		let hub = (!cfg.targets.is_empty() || cfg.feed_held).then(|| Arc::new(PacketHub::default()));
		let mut child = ffmpeg_command(&bin).args(&args).stdin(Stdio::piped())
			.stdout(if hub.is_some() { Stdio::piped() } else { Stdio::null() })
			.stderr(Stdio::piped()).spawn()
			.map_err(|error| format!("Lancement de ffmpeg impossible: {error}"))?;
		let _ = app.state::<Logs>().append("ffmpeg", &format!(
			"{group} encoder {codec} (run={run_id}, pid={}, requested={}, capture_container={}, requested_fps={}, requested_stream_video_kbps={}, outputs={}, local_recording={}, separate_recording_encoder={recording_codec})",
			child.id(), if cfg.encoder == "hardware" { "hardware" } else { "software" },
			cfg.container, cfg.fps, cfg.video_bitrate_kbps, cfg.targets.len(), local_path.is_some(),
		));
		if let Some(files) = reserved.as_mut() { files.paths.clear(); }

		let main = if let Some(hub) = &hub {
			let publishers = outputs(hub);
			let stdout = child.stdout.take().unwrap();
			let hub = hub.clone();
			let app = app.clone();
			thread::spawn(move || {
				if let Err(error) = hub.read(stdout) {
					let _ = app.emit("stream://log", format!("FFmpeg packet relay stopped: {error}"));
				}
			});
			publishers
		} else {
			Vec::new()
		};
		let (tx, rx) = sync_channel::<Vec<u8>>(CHUNK_QUEUE);
		let mut stdin = child.stdin.take().unwrap();
		thread::spawn(move || {
			for chunk in rx {
				if stdin.write_all(&chunk).is_err() { break; }
			}
		});
		let stderr = child.stderr.take().unwrap();
		let child = Arc::new(Mutex::new(child));
		let watched_child = child.clone();
		let backpressure = Arc::new(AtomicU64::new(0));
		let watched_backpressure = backpressure.clone();
		let watched_hub = hub.clone();
		let app = app.clone();
		thread::spawn(move || {
			let mut tail = VecDeque::new();
			let mut stats = StreamStats::default();
			let mut next_sample = Instant::now();
			for line in BufReader::new(stderr).lines().map_while(Result::ok) {
				if apply_progress(&mut stats, &line) {
					if line.starts_with("progress=") {
						stats.backpressure_events = watched_backpressure.load(Ordering::Relaxed);
						if let Some(hub) = &watched_hub {
							stats.total_bytes = hub.encoded_bytes();
							if stats.out_time_ms > 0 {
								stats.bitrate_kbps = stats.total_bytes as f64 * 8.0 / stats.out_time_ms as f64;
							}
						}
						let now = Instant::now();
						if now >= next_sample {
							let _ = app.state::<Logs>().append("ffmpeg", &format!(
								"{event_group} encoder progress (run={run_id}, {})", stats.diagnostic_summary(),
							));
							next_sample = now + Duration::from_secs(30);
						}
						let _ = app.emit("stream://stats", serde_json::json!({
							"group": event_group, "runId": run_id, "stats": stats
						}));
					}
					continue;
				}
				let line = redact_stream_urls(&line);
				let _ = app.state::<Logs>().append("ffmpeg", &line);
				let _ = app.emit("stream://log", &line);
				if tail.len() == LOG_TAIL { tail.pop_front(); }
				tail.push_back(line);
			}
			// Poll without holding the child lock while it exits. Stop can still kill it.
			let code = loop {
				match watched_child.lock().map(|mut child| child.try_wait()) {
					Ok(Ok(None)) => thread::sleep(Duration::from_millis(50)),
					Ok(Ok(Some(status))) => break status.code().unwrap_or(-1),
					_ => break -1,
				}
			};
			stats.backpressure_events = watched_backpressure.load(Ordering::Relaxed);
			let _ = app.state::<Logs>().append("ffmpeg", &format!(
				"{event_group} encoder exited (run={run_id}, code={code}, {})", stats.diagnostic_summary(),
			));
			let _ = app.emit("stream://exited", serde_json::json!({
				"group": event_group, "runId": run_id, "code": code, "log": tail
			}));
		});
		*running = Some(Running { run_id, tx, child, backpressure, hub, main, held: Vec::new() });
		Ok((redact(&args), local_path, run_id))
	}

	pub fn push(&self, run_id: u64, bytes: &[u8]) -> Result<(), String> {
		let running = self.running.lock().map_err(|error| error.to_string())?;
		let Some(run) = running.as_ref().filter(|run| run.run_id == run_id) else { return Ok(()); };
		match run.tx.try_send(bytes.to_vec()) {
			Ok(()) => Ok(()),
			Err(TrySendError::Full(_)) => {
				run.backpressure.fetch_add(1, Ordering::Relaxed);
				Err("Capture encoder queue is full".into())
			}
			Err(TrySendError::Disconnected(_)) => Err("Capture encoder stopped".into()),
		}
	}

	pub fn stop_group(&self, group: Option<&str>) -> Result<(), String> {
		self.stop_or_abort(group, false)
	}

	pub fn stop(&self) -> Result<(), String> {
		self.stop_group(None)
	}

	pub fn abort_group(&self, group: Option<&str>) -> Result<(), String> {
		self.stop_or_abort(group, true)
	}

	fn stop_or_abort(&self, group: Option<&str>, abort: bool) -> Result<(), String> {
		let mut running = self.running.lock().map_err(|error| error.to_string())?;
		if group == Some("held") {
			if let Some(run) = running.as_mut() { run.held.clear(); }
			return Ok(());
		}
		let Some(Running { tx, child, main, held, .. }) = running.take() else { return Ok(()); };
		drop(running);
		drop(tx);
		if abort {
			drop((main, held));
			if let Ok(mut child) = child.lock() { let _ = child.kill(); }
			return Ok(());
		}

		// Keep the outputs alive until encoder EOF closes their send queues.
		let deadline = Instant::now() + Duration::from_secs(8);
		let publishers: Vec<_> = main.into_iter().chain(held).collect();
		loop {
			let status = child.lock().map_err(|error| error.to_string())?
				.try_wait().map_err(|error| error.to_string())?;
			if let Some(status) = status {
				if publishers.iter().all(Publisher::finished) {
					let published = publishers.into_iter().all(Publisher::drained);
					return if status.success() && published { Ok(()) } else {
						Err("Studio could not finish sending all queued audio.".into())
					};
				}
			}
			if Instant::now() >= deadline {
				if let Ok(mut child) = child.lock() { let _ = child.kill(); }
				return Err("Studio timed out while sending the final audio.".into());
			}
			thread::sleep(Duration::from_millis(50));
		}
	}
}

// Progress shares stderr with diagnostics because stdout carries encoded media.
fn apply_progress(stats: &mut StreamStats, line: &str) -> bool {
	let Some((key, value)) = line.split_once('=') else { return false; };
	let value = value.trim();
	match key {
		"frame" => stats.frames = value.parse().unwrap_or(stats.frames),
		"fps" => stats.fps = value.parse().unwrap_or(stats.fps),
		"bitrate" => stats.bitrate_kbps = value.trim_end_matches("kbits/s").trim().parse()
			.unwrap_or(stats.bitrate_kbps),
		"out_time_us" => {
			if let Ok(time) = value.parse::<u64>() { stats.out_time_ms = time / 1000; }
		}
		"drop_frames" => stats.dropped_frames = value.parse().unwrap_or(stats.dropped_frames),
		"dup_frames" => stats.duplicated_frames = value.parse().unwrap_or(stats.duplicated_frames),
		"total_size" => stats.total_bytes = value.parse().unwrap_or(stats.total_bytes),
		"speed" => stats.speed = value.trim_end_matches('x').parse().unwrap_or(stats.speed),
		"out_time_ms" | "out_time" | "stream_0_0_q" | "stream_1_0_q" | "progress" => {}
		_ => return false,
	}
	true
}

#[derive(Default)]
struct RecordingReservation {
	paths: Vec<PathBuf>,
}

impl Drop for RecordingReservation {
	fn drop(&mut self) {
		for path in &self.paths { let _ = fs::remove_file(path); }
	}
}

pub(crate) fn recording_name(title: &str) -> Option<String> {
	let mut name = String::new();
	for ch in title.chars() {
		if name.len() + ch.len_utf8() > 220 { break; }
		name.push(if ch.is_control() || r#"<>:"/\|?*"#.contains(ch) { '_' } else { ch });
	}
	let name = name.trim_end_matches([' ', '.']);
	if name.trim().is_empty() { return None; }
	let device = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
	let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
		|| (device.starts_with("COM") || device.starts_with("LPT"))
			&& device[3..].chars().count() == 1
			&& device[3..].contains(|ch: char| matches!(ch, '0'..='9' | '¹' | '²' | '³'));
	Some(if reserved { format!("_{name}") } else { name.to_owned() })
}

fn reserve_session_recording(root: &Path, title: &str, extension: &str) -> std::io::Result<Option<RecordingReservation>> {
	let Some(name) = recording_name(title) else { return Ok(None); };
	// Reserve both outputs before ffmpeg starts so simultaneous takes cannot overwrite them.
	'takes: for take in 1.. {
		let stem = if take == 1 { name.clone() } else { format!("{name} ({take})") };
		let extensions = if extension == "mp4" { &["mp4", "mp3"][..] } else { &["mp3"][..] };
		let mut files = RecordingReservation::default();
		for ext in extensions {
			let path = root.join(format!("{stem}.{ext}"));
			match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
				Ok(_) => files.paths.push(path),
				Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue 'takes,
				Err(err) => return Err(err),
			}
		}
		return Ok(Some(files));
	}
	unreachable!()
}

fn chrono_stamp() -> u64 {
	std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.unwrap_or_default()
		.as_secs()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn cfg(targets: &[&str]) -> StreamConfig {
		StreamConfig {
			container: "webm".into(),
			targets: targets
				.iter()
				.map(|u| Target { name: "t".into(), url: (*u).into(), audio_only: false })
				.collect(),
			fps: 30,
			#[cfg(windows)]
			video_size: None,
			video_bitrate_kbps: 4500,
			audio_bitrate_kbps: 160,
			encoder: "hardware".into(),
			has_audio: true,
			record_local: false,
			feed_held: false,
			recording_format: default_recording_format(),
			recording_title: None,
			recording_video_bitrate_kbps: default_recording_video_bitrate(),
			recording_audio_bitrate_kbps: default_recording_audio_bitrate(),
		}
	}

	#[test]
	fn scheduled_audio_is_saved_in_the_parent_without_overwriting_other_takes() {
		let root = std::env::temp_dir().join(format!("studio-recording-name-{}-{}", std::process::id(), chrono_stamp()));
		fs::create_dir(&root).unwrap();
		let title = "Culte de soirée - Kinyarwanda";
		let first = reserve_session_recording(&root, title, "mp3").unwrap().unwrap();
		fs::write(&first.paths[0], b"first take").unwrap();
		let second = reserve_session_recording(&root, title, "mp4").unwrap().unwrap();
		assert_eq!(first.paths, [root.join(format!("{title}.mp3"))]);
		assert_eq!(second.paths, [root.join(format!("{title} (2).mp4")), root.join(format!("{title} (2).mp3"))]);
		assert!(!root.join(format!("{title}.mp4")).exists());
		assert_eq!(fs::read(&first.paths[0]).unwrap(), b"first take");
		let safe = reserve_session_recording(&root, "Culte 20:30/Replay", "mp3").unwrap().unwrap();
		assert_eq!(safe.paths[0].file_name().unwrap(), "Culte 20_30_Replay.mp3");
		drop((first, second, safe));
		fs::remove_dir_all(root).unwrap();
	}

	#[test]
	fn local_formats_keep_recording_quality_separate_from_stream() {
		for format in ["audio", "video", "both"] {
			for targets in [vec![], vec!["rtmp://localhost:1935/live/test"]] {
				let mut c = cfg(&targets);
				c.recording_format = format.into();
				c.recording_video_bitrate_kbps = 6000;
				c.recording_audio_bitrate_kbps = 192;
				let args = build_args_with_path(&c, Some("/tmp/recording.mp4"), None).unwrap();
				assert_eq!(args.contains(&"libmp3lame".into()), format != "video");
				assert_eq!(args.contains(&"/tmp/recording.mp4".into()), format != "audio");
				assert_eq!(args.contains(&"/tmp/recording.mp3".into()), format != "video");
				assert_eq!(args.contains(&"6000k".into()), format != "audio");
				assert_eq!(args.contains(&"4500k".into()), !targets.is_empty());
				assert!(args.contains(&"192k".into()));
			}
		}
		let mut c = cfg(&[]);
		c.recording_format = "audio".into();
		c.has_audio = false;
		assert!(build_args_with_path(&c, Some("/tmp/recording.mp3"), None).is_err());
		c.recording_format = "unknown".into();
		assert!(build_args_with_path(&c, Some("/tmp/recording.mp3"), None).is_err());
	}

	/// Run explicitly on machines with ffmpeg and ffprobe installed.
	#[test]
	#[ignore = "requires ffmpeg and ffprobe"]
	fn local_files_have_the_requested_codecs_and_audio_quality() {
		let ffmpeg = resolve_ffmpeg().unwrap();
		let ffprobe = ffmpeg.with_file_name("ffprobe");
		let dir = std::env::temp_dir().join(format!("studio-recording-test-{}", chrono_stamp()));
		fs::create_dir_all(&dir).unwrap();
		let source = dir.join("source.webm");
		let generated = Command::new(&ffmpeg).args([
			"-v", "error", "-f", "lavfi", "-i", "color=size=320x180:rate=30",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
			"-t", "1", "-c:v", "libvpx", "-c:a", "libopus",
		]).arg(&source).output().unwrap();
		assert!(generated.status.success(), "{}", String::from_utf8_lossy(&generated.stderr));
		for (streaming, shared) in [(false, false), (true, false), (true, true)] {
			for format in ["audio", "video", "both"] {
				let mut c = cfg(if streaming { &["rtmp://localhost/live/test"] } else { &[] });
				c.encoder = "software".into();
				c.recording_format = format.into();
				c.recording_audio_bitrate_kbps = 192;
				if shared {
					c.video_bitrate_kbps = c.recording_video_bitrate_kbps;
					c.audio_bitrate_kbps = c.recording_audio_bitrate_kbps;
				}
				let mut reservation = None;
				let path = if format == "video" {
					let suffix = if cfg!(windows) { "" } else { " with '|" };
					dir.join(format!("{format}-{streaming}-{shared}{suffix}.mp4"))
				} else {
					let extension = if format == "audio" { "mp3" } else { "mp4" };
					let files = reserve_session_recording(&dir, "Culte de l'Église 20.30", extension).unwrap().unwrap();
					let path = files.paths[0].clone();
					reservation = Some(files);
					path
				};
				let mut args = build_args_with_path(&c, path.to_str(), None).unwrap();
				if reservation.is_some() { args.insert(0, "-y".into()); }
				let out = Command::new(&ffmpeg).args(args)
					.stdin(fs::File::open(&source).unwrap()).output().unwrap();
				assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
				if streaming {
					assert!(out.stdout.starts_with(b"FLV"));
				}
				for extension in ["mp3", "mp4"] {
					let file = path.with_extension(extension);
					let expected = if extension == "mp3" { format != "video" } else { format != "audio" };
					assert_eq!(file.exists(), expected);
					if !expected { continue; }
					let probe = Command::new(&ffprobe).args([
						"-v", "error", "-show_entries", "stream=codec_name,bit_rate", "-of", "json",
					]).arg(file).output().unwrap();
					assert!(probe.status.success());
					let data: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
					let streams = data["streams"].as_array().unwrap();
					if extension == "mp3" {
						assert_eq!(streams.len(), 1);
						assert_eq!(streams[0]["codec_name"], "mp3");
						assert_eq!(streams[0]["bit_rate"], "192000");
					} else {
						assert_eq!(streams.len(), 2);
						assert_eq!(streams[0]["codec_name"], "h264");
						assert_eq!(streams[1]["codec_name"], "aac");
					}
				}
			}
		}
		fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn publisher_remuxes_with_a_network_timeout() {
		let args = publish_args("rtmp://localhost:1935/live/obs", false);
		assert!(args.windows(2).any(|pair| pair == ["-c", "copy"]));
		assert!(args.windows(2).any(|pair| pair == ["-rw_timeout", "4000000"]));
		assert_eq!(&args[args.len() - 3..], ["-f", "flv", "rtmp://localhost:1935/live/obs"]);
	}

	#[test]
	fn copies_h264_and_aac_from_mp4_capture() {
		let mut c = cfg(&["rtmps://localhost:1936/live/studio"]);
		c.container = "mp4".into();
		let args = build_args(&c).unwrap();
		assert!(args.windows(2).any(|pair| pair == ["-c", "copy"]));
		assert!(!args.iter().any(|arg| arg == "-c:v" || arg == "-c:a"));
		assert!(video_output_modes(&args).eq(["copy"]));

		c.encoder = "software".into();
		c.recording_video_bitrate_kbps = c.video_bitrate_kbps + 1000;
		let args = build_args_with_path(&c, Some("/tmp/recording.mp4"), None).unwrap();
		assert!(video_output_modes(&args).eq(["copy", "libx264"]));
	}

	#[test]
	fn equal_profiles_share_one_encode_across_network_and_recording() {
		let mut c = cfg(&["rtmp://localhost/live/one", "rtmps://example.com/live/two"]);
		c.video_bitrate_kbps = c.recording_video_bitrate_kbps;
		let args = build_args_with_path(&c, Some("/tmp/recording.mp4"), None).unwrap();
		assert_eq!(args.iter().filter(|arg| arg.as_str() == "-c:v").count(), 1);
		assert_eq!(args.iter().filter(|arg| arg.as_str() == "-c:a").count(), 1);
		assert!(args.last().unwrap().contains("pipe:1|[f=mp4:"));
		assert!(!args.iter().any(|arg| arg.contains("rtmp")));
	}

	#[test]
	fn recording_can_feed_a_held_output_without_an_immediate_destination() {
		let mut c = cfg(&[]);
		c.feed_held = true;
		assert!(build_args(&c).unwrap().contains(&"pipe:1".to_string()));
		let args = build_args_with_path(&c, Some("/tmp/recording.mp4"), None).unwrap();
		assert!(args.contains(&"pipe:1".to_string()));
		c.feed_held = false;
		let args = build_args_with_path(&c, Some("/tmp/recording.mp4"), None).unwrap();
		assert!(!args.contains(&"pipe:1".to_string()));
	}

	#[test]
	fn rejects_pipe_injection_in_stream_key() {
		// Keep stream keys compatible with the ingest URL format.
		let err = build_args(&cfg(&["rtmp://host/live/key|[f=flv]rtmp://evil/x"])).unwrap_err();
		assert!(err.starts_with("t — "), "target name should identify the bad entry: {err}");
		assert!(err.contains("interdit"));
	}

	#[test]
	fn rejects_non_rtmp_scheme() {
		assert!(build_args(&cfg(&["file:///etc/passwd"])).is_err());
		assert!(build_args(&cfg(&["http://example.com/x"])).is_err());
	}

	#[test]
	fn rejects_empty_targets() {
		assert!(build_args(&cfg(&[])).is_err());
	}

	#[test]
	fn clamps_absurd_bitrate_and_fps() {
		let mut c = cfg(&["rtmp://h/live/k"]);
		c.fps = 500;
		c.video_bitrate_kbps = 999_999;
		let args = build_args(&c).unwrap();
		let pos = args.iter().position(|a| a == "-r").unwrap();
		assert_eq!(args[pos + 1], "60");
		let pos = args.iter().position(|a| a == "-b:v").unwrap();
		assert_eq!(args[pos + 1], "20000k");
	}

	#[test]
	fn reads_progress_without_logging_it_as_an_error() {
		let mut stats = StreamStats::default();
		assert!(apply_progress(&mut stats, "out_time_us=123456"));
		assert_eq!(stats.out_time_ms, 123);
		assert!(apply_progress(&mut stats, "frame=25"));
		assert!(apply_progress(&mut stats, "fps=24.5"));
		assert!(apply_progress(&mut stats, "speed=0.82x"));
		assert!(apply_progress(&mut stats, "drop_frames=3"));
		assert!(apply_progress(&mut stats, "dup_frames=1001"));
		stats.backpressure_events = 2;
		assert_eq!(stats.diagnostic_summary(),
			"frames=25, fps=24.5, speed=0.82, dropped_frames=3, duplicated_frames=1001, capture_backpressure=2, output_ms=123");
		assert!(apply_progress(&mut stats, "progress=continue"));
		assert!(!apply_progress(&mut stats, "[ffmpeg] cannot write recording"));
	}

	#[test]
	fn redact_hides_stream_keys() {
		let args = publish_args("rtmps://a.rtmp.youtube.com/live2/abcd-efgh", false);
		let shown = redact(&args).join(" ");
		assert!(!shown.contains("abcd-efgh"));
		assert!(shown.contains("a.rtmp.youtube.com/live2/***"));
	}

	#[test]
	fn scene_change_threshold_is_x264_only() {
		// VideoToolbox has no such option and ffmpeg warns loudly about it.
		let hw = build_args(&cfg(&["rtmp://h/live/k"])).unwrap();
		assert_eq!(hw.contains(&"-sc_threshold".to_string()), !cfg!(target_os = "macos"));
		let mut c = cfg(&["rtmp://h/live/k"]);
		c.encoder = "software".into();
		assert!(build_args(&c).unwrap().contains(&"-sc_threshold".to_string()));
	}

	#[test]
	fn software_encoder_switches_codec() {
		let mut c = cfg(&["rtmp://h/live/k"]);
		c.encoder = "software".into();
		let args = build_args(&c).unwrap();
		assert!(args.contains(&"libx264".to_string()));
		assert!(!args.contains(&"h264_videotoolbox".to_string()));
	}

	#[test]
	fn hardware_options_match_the_current_platform() {
		let args = build_args(&cfg(&["rtmp://h/live/k"])).unwrap();
		if cfg!(target_os = "macos") {
			assert!(args.contains(&"h264_videotoolbox".to_string()));
			assert!(args.contains(&"-realtime".to_string()));
			assert!(!args.contains(&"-max_ref_frames".to_string()));
		} else {
			assert!(args.contains(&"libx264".to_string()));
			assert!(!args.contains(&"-realtime".to_string()));
			assert!(!args.contains(&"h264_videotoolbox".to_string()));
		}
	}

	#[test]
	fn windows_gpu_options_are_used_only_for_hardware_selection() {
		let mut c = cfg(&["rtmp://h/live/k"]);
		for codec in ["h264_nvenc", "h264_qsv", "h264_amf"] {
			let args = build_args_with_path(&c, None, Some(codec)).unwrap();
			assert!(args.windows(2).any(|pair| pair == ["-c:v", codec]));
			assert!(args.windows(2).any(|pair| pair == ["-pix_fmt", "nv12"]));
			assert!(args.windows(2).any(|pair| pair == ["-g", "60"]));
			assert!(!args.iter().any(|arg| arg == "-x264-params" || arg == "-allow_sw"));
		}
		c.encoder = "software".into();
		let args = build_args_with_path(&c, None, Some("h264_nvenc")).unwrap();
		assert!(args.windows(2).any(|pair| pair == ["-c:v", "libx264"]));
	}

	#[cfg(windows)]
	#[test]
	#[ignore = "requires bundled Windows FFmpeg"]
	fn bundled_windows_encoder_probe() {
		let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/ffmpeg-x86_64.exe");
		assert!(bin.is_file());
		let hw = probe_windows_h264(&bin, [1280, 720], 30, 3500);
		println!("Bundled Windows FFmpeg encoder: {}", hw.unwrap_or("libx264"));
		let args = build_args_with_path(&cfg(&["rtmp://h/live/k"]), None, hw).unwrap();
		assert!(args.windows(2).any(|pair| pair == ["-c:v", hw.unwrap_or("libx264")]));
		assert_eq!(probe_windows_h264(&bin.with_extension("missing"), [1280, 720], 30, 3500), None);
	}

	#[test]
	fn unknown_container_is_refused() {
		let mut c = cfg(&["rtmp://h/live/k"]);
		c.container = "mkv".into();
		assert!(build_args(&c).is_err());
	}
}
