//! Full-length, size-limited sharing copy of a finalized 48 kHz recording.

use crate::ffmpeg::ffmpeg_command;
use std::path::Path;
use std::process::Stdio;

const LIMIT: u64 = 16_000_000;
// Allow for the MP3 headers, encoder delay and final frame padding.
const HEADROOM: u64 = 4_096;
const INPUT_HZ: u64 = 48_000;

// Legal mono CBR rates and sample rates for libmp3lame, best quality first.
const PROFILES: &[(u64, &str)] = &[
	(96, "48000"), (80, "48000"), (64, "32000"), (56, "24000"), (48, "24000"),
	(40, "24000"), (32, "24000"), (24, "16000"), (16, "16000"), (8, "8000"),
];

pub fn valid_lq_kbps(kbps: u64) -> bool {
	PROFILES.iter().any(|&(rate, _)| rate == kbps)
}

#[derive(Debug)]
pub struct EncodedCopy {
	pub bytes: u64,
	pub kbps: u64,
}

fn audio_bytes(frames: u64, kbps: u64) -> u64 {
	frames.saturating_mul(kbps * 1000) / (8 * INPUT_HZ)
}

fn profiles(frames: u64, max_kbps: u64) -> impl Iterator<Item = (u64, &'static str)> {
	PROFILES.iter().copied().filter(move |&(kbps, _)| {
		kbps <= max_kbps && audio_bytes(frames, kbps) < LIMIT - HEADROOM
	})
}

/// `output` is a private, pre-reserved temporary file owned by the caller.
/// Never use a size or time cut-off: retry the entire recording at a lower rate.
pub fn encode_mp3(bin: &Path, master: &Path, output: &Path, frames: u64, max_kbps: u64) -> Result<EncodedCopy, String> {
	if frames == 0 {
		return Err("No audio was recorded for the LQ copy.".into());
	}
	let mut candidates = profiles(frames, max_kbps).peekable();
	if candidates.peek().is_none() {
		return Err("This recording is too long for a full LQ MP3 under 16 MB.".into());
	}
	for (kbps, hz) in candidates {
		let status = ffmpeg_command(bin)
			.args(["-nostdin", "-y", "-xerror", "-abort_on", "empty_output",
				"-err_detect", "crccheck+explode", "-i"])
			.arg(master)
			.args(["-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
				"-c:a", "libmp3lame", "-ac", "1", "-ar", hz, "-b:a", &format!("{kbps}k"),
				"-f", "mp3"])
			.arg(output)
			.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
			.status().map_err(|_| "Could not start FFmpeg for the LQ copy.")?;
		if !status.success() {
			return Err("FFmpeg could not finish the LQ MP3.".into());
		}
		let size = output.metadata().map_err(|_| "Could not verify the LQ MP3.")?.len();
		// A clean EOF can still arrive early if the master was shortened at a frame boundary.
		if size == 0 || size < audio_bytes(frames, kbps) {
			return Err("The LQ MP3 is incomplete.".into());
		}
		if size < LIMIT {
			return Ok(EncodedCopy { bytes: size, kbps });
		}
	}
	Err("The full LQ MP3 could not fit under 16 MB.".into())
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::fs;

	#[test]
	fn respects_each_selected_rate_and_steps_down_only_for_size() {
		for selected in [8, 16, 24, 32, 40, 48, 56, 64, 80, 96] {
			assert!(valid_lq_kbps(selected));
			for (ms, limit) in [(60_000, 96), (3_977_607, 32), (7_200_000, 16), (14_400_000, 8)] {
				let frames = ms * INPUT_HZ / 1000;
				assert_eq!(profiles(frames, selected).next().unwrap().0, selected.min(limit));
				assert!(profiles(frames, selected).all(|(rate, _)| {
					rate <= selected && audio_bytes(frames, rate) + HEADROOM < LIMIT
				}));
			}
		}
		let last = (LIMIT - HEADROOM) * INPUT_HZ / 1000;
		assert_eq!(profiles(last - 1, 8).next(), Some((8, "8000")));
		assert_eq!(profiles(last, 96).next(), None);
		assert_eq!(profiles(u64::MAX, 96).next(), None);
	}

	#[test]
	fn rejects_empty_or_overlong_recordings_before_starting_ffmpeg() {
		let path = Path::new("unused");
		assert!(encode_mp3(path, path, path, 0, 96).unwrap_err().contains("No audio"));
		assert!(encode_mp3(path, path, path, 5 * 3600 * INPUT_HZ, 8).unwrap_err().contains("too long"));
	}

	#[test]
	#[ignore = "requires FFmpeg with libmp3lame"]
	fn encodes_the_complete_master_without_changing_it() {
		let bin = crate::ffmpeg::resolve_ffmpeg().unwrap();
		let dir = tempfile::tempdir().unwrap();
		let master = dir.path().join("HQ-Culte de l’Église.mp3");
		let output = dir.path().join("LQ.tmp");
		fs::File::create(&output).unwrap();
		let source = ffmpeg_command(&bin)
			.args(["-v", "error", "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=2",
				"-ac", "2", "-c:a", "libmp3lame", "-b:a", "320k"])
			.arg(&master).status().unwrap();
		assert!(source.success());
		let original = fs::read(&master).unwrap();
		let copy = encode_mp3(&bin, &master, &output, INPUT_HZ * 2, 96).unwrap();
		assert_eq!(copy.kbps, 96);
		assert_eq!(copy.bytes, output.metadata().unwrap().len());
		assert!((24_000..LIMIT).contains(&copy.bytes));
		let decoded = ffmpeg_command(&bin)
			.args(["-v", "error", "-xerror", "-i"]).arg(&output)
			.args(["-f", "s16le", "pipe:1"]).output().unwrap();
		assert!(decoded.status.success());
		assert_eq!(decoded.stdout.len() as u64, INPUT_HZ * 2 * 2); // two seconds, mono i16
		assert!(encode_mp3(&bin, &master, &output, INPUT_HZ * 3, 96).is_err());
		assert_eq!(fs::read(&master).unwrap(), original);
	}
}
