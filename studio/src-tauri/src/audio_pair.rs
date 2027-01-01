//! Record Program directly to a stereo HQ MP3, independent of MediaRecorder and
//! RTMP recovery. The selected LQ rate is a ceiling for the full-length copy.
use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::Mutex;
use std::thread;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::diagnostics::Logs;
use crate::ffmpeg::{ffmpeg_command, recording_name, resolve_ffmpeg};
use crate::share_copy::{encode_mp3, valid_lq_kbps, EncodedCopy};

struct Take {
	bin: PathBuf,
	master: PathBuf,
	share: PathBuf,
	lq_kbps: u64,
	input: SyncSender<Vec<u8>>,
	writer: thread::JoinHandle<io::Result<u64>>,
}

enum Saved {
	Pair { path: PathBuf, copy: EncodedCopy },
	MasterOnly(String),
}

#[derive(Default)]
pub struct AudioPairs {
	next_id: AtomicU64,
	// A manual recording can overlap an automatic one. Keep each slot through
	// finalization (None) to prevent closing Studio in the middle of an export.
	takes: Mutex<HashMap<u64, Option<Take>>>,
}

impl AudioPairs {
	pub fn busy(&self) -> bool {
		!self.takes.lock().unwrap().is_empty()
	}
}

fn reserve(dir: &Path, title: Option<&str>) -> io::Result<(PathBuf, PathBuf)> {
	fs::create_dir_all(dir)?;
	let name = title.map(str::trim).and_then(recording_name)
		.unwrap_or_else(|| format!("Missionnaire Studio {}", chrono::Local::now().format("%Y-%m-%d %H-%M-%S")));
	for number in 1.. {
		let stem = if number == 1 { name.clone() } else { format!("{name} ({number})") };
		let master = dir.join(format!("HQ-{stem}.mp3"));
		let share = dir.join(format!("LQ-{stem}.mp3"));
		if share.try_exists()? { continue; }
		match fs::File::create_new(&master) {
			Ok(_) => return Ok((master, share)),
			Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
			Err(err) => return Err(err),
		}
	}
	unreachable!()
}

impl Take {
	fn start(bin: PathBuf, dir: &Path, title: Option<&str>, hq_kbps: u64, lq_kbps: u64) -> io::Result<Self> {
		if !matches!(hq_kbps, 128 | 160 | 192 | 224 | 256 | 320) {
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unsupported HQ MP3 bitrate"));
		}
		if !valid_lq_kbps(lq_kbps) {
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unsupported LQ MP3 bitrate"));
		}
		let (master, share) = reserve(dir, title)?;
		let mut child = ffmpeg_command(&bin)
			.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-xerror",
				"-f", "f32le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
				"-c:a", "libmp3lame", "-b:a", &format!("{hq_kbps}k"), "-ar", "48000", "-ac", "2",
				"-abort_on", "empty_output", "-f", "mp3"])
			.arg(&master)
			.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
			.spawn().map_err(|err| {
				let _ = fs::remove_file(&master);
				err
			})?;
		// Never block stream IPC on a slow recording disk. Each block is 100 ms.
		let (input, rx) = sync_channel::<Vec<u8>>(40);
		let writer = thread::spawn(move || {
			let mut pipe = child.stdin.take().unwrap();
			let mut frames = 0;
			let written = rx.into_iter().try_for_each(|block| {
				pipe.write_all(&block)?;
				frames += block.len() as u64 / 8;
				Ok::<_, io::Error>(())
			});
			drop(pipe);
			let status = child.wait()?;
			written?;
			if !status.success() || frames == 0 {
				return Err(io::Error::other("HQ MP3 recording failed"));
			}
			Ok(frames)
		});
		Ok(Self { bin, master, share, lq_kbps, input, writer })
	}

	fn finish(self, complete: bool) -> Result<Saved, String> {
		drop(self.input);
		let frames = self.writer.join().map_err(|_| "Recording worker stopped")?
			.map_err(|err| err.to_string())?;
		if !complete { return Err("Incomplete audio capture".into()); }
		// The verified copy appears all at once. Never replace an operator's
		// file, even if they added one while the service was in progress.
		let temp = tempfile::NamedTempFile::new_in(self.share.parent().unwrap())
			.map(|file| file.into_temp_path());
		let Ok(temp) = temp else {
			return Ok(Saved::MasterOnly("Could not create temporary MP3".into()));
		};
		let copy = match encode_mp3(&self.bin, &self.master, &temp, frames, self.lq_kbps) {
			Ok(copy) => copy,
			Err(reason) => return Ok(Saved::MasterOnly(reason)),
		};
		if temp.persist_noclobber(&self.share).is_err() {
			return Ok(Saved::MasterOnly("Could not move MP3 into recording folder".into()));
		}
		Ok(Saved::Pair { path: self.share, copy })
	}
}

#[derive(Serialize)]
pub struct StartedPair {
	id: u64,
	path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedPair {
	path: String,
	lq_kbps: u64,
}

#[tauri::command(async)]
pub fn start_audio_pair(
	app: AppHandle, pairs: State<'_, AudioPairs>, title: Option<String>, hq_kbps: u64, lq_kbps: u64,
) -> Result<StartedPair, String> {
	let dir = app.path().video_dir().map_err(|e| e.to_string())?.join("Missionnaire Studio");
	let mut takes = pairs.takes.lock().unwrap();
	if takes.values().flatten().count() >= 2 { return Err("Two audio recordings are already active".into()); }
	let take = Take::start(resolve_ffmpeg()?, &dir, title.as_deref(), hq_kbps, lq_kbps)
		.map_err(|e| e.to_string())?;
	let path = take.master.to_string_lossy().into_owned();
	let id = pairs.next_id.fetch_add(1, Ordering::Relaxed) + 1;
	takes.insert(id, Some(take));
	let _ = app.state::<Logs>().append("studio", &format!(
		"Recording HQ MP3 (take={id}, hq_kbps={hq_kbps}, channels=2, lq_max_kbps={lq_kbps})"
	));
	Ok(StartedPair { id, path })
}

#[tauri::command(async)]
pub fn push_audio_pair(pairs: State<'_, AudioPairs>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
	let id: u64 = request.headers().get("x-studio-run-id")
		.and_then(|v| v.to_str().ok()?.parse().ok()).ok_or("Missing recording ID")?;
	let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("Expected PCM".into()); };
	if bytes.is_empty() || bytes.len() % 8 != 0 || bytes.len() > 4800 * 8 {
		return Err("Invalid stereo PCM block".into());
	}
	let takes = pairs.takes.lock().unwrap();
	let take = takes.get(&id).and_then(Option::as_ref).ok_or("Recording stopped")?;
	take.input.try_send(bytes.clone()).map_err(|_| "Could not write HQ audio".into())
}

#[tauri::command]
pub async fn finish_audio_pair(app: AppHandle, pairs: State<'_, AudioPairs>, id: u64, complete: bool) -> Result<Option<FinishedPair>, String> {
	let take = pairs.takes.lock().unwrap().get_mut(&id).and_then(Option::take)
		.ok_or("Recording already stopped")?;
	let result = tauri::async_runtime::spawn_blocking(move || take.finish(complete)).await
		.map_err(|err| err.to_string()).and_then(|result| result);
	pairs.takes.lock().unwrap().remove(&id);
	let (status, copy) = match result {
		Ok(Saved::Pair { path, copy }) => (
			format!("Saved HQ and LQ MP3s (take={id}, lq_kbps={}, lq_bytes={})", copy.kbps, copy.bytes),
			Ok(Some(FinishedPair { path: path.to_string_lossy().into_owned(), lq_kbps: copy.kbps })),
		),
		Ok(Saved::MasterOnly(reason)) => (format!("Saved HQ audio only (take={id}) {reason}"), Ok(None)),
		Err(error) => (format!("HQ audio incomplete (take={id})"), Err(error)),
	};
	let _ = app.state::<Logs>().append("studio", &status);
	copy
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn prefixes_the_admin_title_and_keeps_both_filenames_windows_safe() {
		let dir = tempfile::tempdir().unwrap();
		let (hq, lq) = reserve(dir.path(), Some("Sermon Title")).unwrap();
		assert_eq!(hq, dir.path().join("HQ-Sermon Title.mp3"));
		assert_eq!(lq, dir.path().join("LQ-Sermon Title.mp3"));
		let (hq, lq) = reserve(dir.path(), Some("  L’espérance: foi/amour? ...  ")).unwrap();
		assert_eq!(hq, dir.path().join("HQ-L’espérance_ foi_amour_.mp3"));
		assert_eq!(lq, dir.path().join("LQ-L’espérance_ foi_amour_.mp3"));
		for title in [None, Some("  ... ")] {
			let (hq, lq) = reserve(dir.path(), title).unwrap();
			let name = hq.file_name().unwrap().to_str().unwrap();
			assert!(name.starts_with("HQ-Missionnaire Studio "));
			assert_eq!(lq, dir.path().join(name.replacen("HQ-", "LQ-", 1)));
		}
	}

	#[test]
	fn reserves_both_names_across_takes_and_missing_masters() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("LQ-Sunday.mp3"), b"older copy").unwrap();
		let first = reserve(dir.path(), Some("Sunday")).unwrap();
		let second = reserve(dir.path(), Some("Sunday")).unwrap();
		assert_eq!(first.0, dir.path().join("HQ-Sunday (2).mp3"));
		assert_eq!(first.1, dir.path().join("LQ-Sunday (2).mp3"));
		assert_eq!(second.0, dir.path().join("HQ-Sunday (3).mp3"));
		assert_eq!(second.1, dir.path().join("LQ-Sunday (3).mp3"));
		assert_eq!(fs::read(dir.path().join("LQ-Sunday.mp3")).unwrap(), b"older copy");
	}

	#[test]
	fn rejects_unsupported_rates_before_creating_the_recording_folder() {
		let dir = tempfile::tempdir().unwrap();
		let folder = dir.path().join("Recordings");
		for (hq, lq) in [(96, 96), (200, 96), (321, 96), (320, 0), (320, 28), (128, 128)] {
			let result = Take::start(PathBuf::from("unused"), &folder, None, hq, lq);
			assert!(matches!(result, Err(e) if e.kind() == io::ErrorKind::InvalidInput));
			assert!(!folder.exists());
		}
	}

	#[test]
	fn reports_the_effective_lq_rate_in_the_studio_response() {
		let copy = FinishedPair { path: "LQ-Sunday.mp3".into(), lq_kbps: 32 };
		assert_eq!(serde_json::to_value(copy).unwrap(), serde_json::json!({
			"path": "LQ-Sunday.mp3", "lqKbps": 32
		}));
	}

	fn check_mp3(bin: &Path, path: &Path, channels: usize, kbps: u64, hz: usize, frames: usize) {
		// Installers bundle FFmpeg, not ffprobe. Verify the stream it reads
		// and count decoded samples so MP3 padding cannot mask a lost tail.
		let decoded = ffmpeg_command(bin).args(["-hide_banner", "-xerror", "-i"]).arg(path)
			.args(["-f", "s16le", "pipe:1"]).output().unwrap();
		let info = String::from_utf8_lossy(&decoded.stderr);
		assert!(decoded.status.success(), "{info}");
		let layout = if channels == 2 { "stereo" } else { "mono" };
		assert!(info.lines().any(|line|
			line.contains("Audio: mp3") && line.contains(&format!(", {hz} Hz, {layout},")) &&
			line.contains(&format!(", {kbps} kb/s"))
		), "{info}");
		assert_eq!(decoded.stdout.len(), frames * channels * 2);
	}

	#[test]
	#[ignore = "requires FFmpeg"]
	fn saves_two_complete_mp3s_and_keeps_hq_if_sharing_fails() {
		let dir = tempfile::tempdir().unwrap();
		let bin = resolve_ffmpeg().unwrap();
		let samples: Vec<u8> = (0..4800 * 2).flat_map(|n| ((n % 64) as f32 / 128.0).to_le_bytes()).collect();
		let rates = [
			(128, 8, 8000), (160, 16, 16000), (192, 24, 16000), (224, 32, 24000),
			(256, 40, 24000), (320, 48, 24000), (128, 56, 24000), (160, 64, 32000),
			(192, 80, 48000), (320, 96, 48000),
		];
		for (hq, lq, hz) in rates {
			let take = Take::start(bin.clone(), dir.path(), Some("Culte de l'Église"), hq, lq).unwrap();
			let master = take.master.clone();
			let share = take.share.clone();
			for _ in 0..10 { take.input.send(samples.clone()).unwrap(); }
			// A short tail of 12 frames converts exactly at every LQ sample rate.
			take.input.send(samples[..12 * 8].to_vec()).unwrap();
			let saved = take.finish(true).unwrap();
			check_mp3(&bin, &master, 2, hq, 48000, 48_012);
			assert!(matches!(saved, Saved::Pair { path, copy } if path == share && copy.kbps == lq));
			check_mp3(&bin, &share, 1, lq, hz, 48_012 * hz / 48000);
			assert!((1..16_000_000).contains(&fs::metadata(share).unwrap().len()));
		}

		let take = Take::start(bin.clone(), dir.path(), Some("Sunday"), 224, 48).unwrap();
		let master = take.master.clone();
		let share = take.share.clone();
		take.input.send(samples).unwrap();
		fs::write(&share, b"keep").unwrap();
		assert!(matches!(take.finish(true).unwrap(), Saved::MasterOnly(_)));
		check_mp3(&bin, &master, 2, 224, 48000, 4800);
		assert_eq!(fs::read(share).unwrap(), b"keep");
		assert_eq!(fs::read_dir(dir.path()).unwrap().count(), (rates.len() + 1) * 2);
	}
}
