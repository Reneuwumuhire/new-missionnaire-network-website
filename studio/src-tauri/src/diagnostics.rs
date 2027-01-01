//! Persistent Studio diagnostics. A dated file keeps earlier sessions available
//! after an app restart, and each line records its local timestamp and offset.

use chrono::{DateTime, FixedOffset, Local, NaiveDate};
use serde::Serialize;
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const HISTORY_DAYS: usize = 31;
const HISTORY_BYTES: u64 = 4 * 1024 * 1024;
const HISTORY_EVENTS: usize = 2_000;
pub(crate) const TRANSPORT_ERRORS: [&str; 6] = [
	"Connection reset by peer", "Connection timed out", "Connection refused",
	"Network is unreachable", "No route to host", "Broken pipe",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkHistory {
	dates: Vec<String>,
	date: Option<String>,
	truncated: bool,
	events: Vec<NetworkEvent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkEvent {
	time: String,
	group: &'static str,
	output: u32,
	kind: &'static str,
	reconnect_ms: Option<u64>,
}

// Never return the log line, server error, RTMP address or operator-provided text.
fn network_event(line: &str, date: &str) -> Option<NetworkEvent> {
	let (stamp, message) = line.strip_prefix('[')?.split_once("] [ffmpeg] ")?;
	let (group, target) = message.split_once(" RTMP output ")?;
	let group = match group {
		"main" => "main",
		"held" => "held",
		_ => return None,
	};
	let (target, fields) = target.rsplit_once(" (run=")?;
	let fields = fields.strip_suffix(')')?;
	let (output, kind, reconnect_ms) = if let Some((output, reason)) = target.split_once(": ") {
		let kind = if reason.contains("Server returned 401") || reason.contains("Server returned 403") {
			"auth"
		} else if reason == "RTMP output queue is full" || fields.contains("queue_overflow=true") {
			"overflow"
		} else if reason.contains("End of file") {
			"eof"
		} else if reason.contains("I/O error") || TRANSPORT_ERRORS.iter().any(|error| reason.contains(error)) {
			"io"
		} else if reason == "RTMP output stopped advancing" {
			"stall"
		} else {
			"other"
		};
		(output, kind, None)
	} else if let Some(output) = target.strip_suffix(" congested") {
		(output, "congested", None)
	} else if let Some(output) = target.strip_suffix(" connected") {
		(output, "connected", None)
	} else {
		let output = target.strip_suffix(" resumed")?;
		let ms = fields.split(", ").find_map(|field| field.strip_prefix("reconnect_ms="))?;
		(output, "resumed", Some(ms.parse().ok()?))
	};
	let output = output.parse::<u32>().ok()?;
	if output == 0 || !stamp.starts_with(date) { return None; }
	let time = DateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S%.3f %:z").ok()?;
	Some(NetworkEvent { time: time.format("%H:%M:%S").to_string(), group, output, kind, reconnect_ms })
}

pub struct Logs {
	dir: PathBuf,
	write_lock: Mutex<()>,
}

impl Logs {
	pub fn new(dir: PathBuf) -> Self {
		Self { dir, write_lock: Mutex::new(()) }
	}

	pub fn directory(&self) -> &Path {
		&self.dir
	}

	pub fn network_history(&self, date: Option<&str>) -> io::Result<NetworkHistory> {
		let mut days = BTreeSet::new();
		let entries = match fs::read_dir(&self.dir) {
			Ok(entries) => Some(entries),
			Err(error) if error.kind() == io::ErrorKind::NotFound => None,
			Err(error) => return Err(error),
		};
		for entry in entries.into_iter().flatten() {
			let entry = entry?;
			let name = entry.file_name();
			let Some(day) = name.to_str().and_then(|s| s.strip_prefix("studio-"))
				.and_then(|s| s.strip_suffix(".log")) else { continue };
			if day.len() != 10 || !entry.file_type()?.is_file() { continue; }
			let Ok(parsed) = NaiveDate::parse_from_str(day, "%Y-%m-%d") else { continue };
			if parsed.to_string() != day { continue; }
			days.insert(day.to_owned());
			if days.len() > HISTORY_DAYS { days.pop_first(); }
		}
		if date.is_some_and(|day| !days.contains(day)) {
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unknown Studio log date"));
		}
		let date = date.map(str::to_owned).or_else(|| days.last().cloned());
		let mut history = NetworkHistory {
			dates: days.into_iter().rev().collect(), date, truncated: false, events: Vec::new(),
		};
		let Some(day) = history.date.as_deref() else { return Ok(history) };
		let path = self.dir.join(format!("studio-{day}.log"));
		let mut file = File::open(path)?;
		let len = file.metadata()?.len();
		let start = len.saturating_sub(HISTORY_BYTES);
		history.truncated = start != 0;
		// Include the preceding byte to keep an event starting exactly at the boundary.
		let from = start.saturating_sub(1);
		file.seek(SeekFrom::Start(from))?;
		let mut bytes = Vec::new();
		file.take(len - from).read_to_end(&mut bytes)?;
		// The first line can be cut in the middle of a message or UTF-8 character.
		let mut lines = bytes.split(|&byte| byte == b'\n');
		if history.truncated { lines.next(); }
		for line in lines.rev() {
			let Ok(line) = std::str::from_utf8(line) else { continue };
			let Some(event) = network_event(line.trim_end_matches('\r'), day) else { continue };
			if history.events.len() == HISTORY_EVENTS {
				history.truncated = true;
				break;
			}
			history.events.push(event);
		}
		Ok(history)
	}

	pub fn append(&self, source: &str, message: &str) -> io::Result<()> {
		self.append_at(source, message, Local::now().fixed_offset())
	}

	fn append_at(&self, source: &str, message: &str, at: DateTime<FixedOffset>) -> io::Result<()> {
		let _guard = self.write_lock.lock().map_err(|error| io::Error::other(error.to_string()))?;
		fs::create_dir_all(&self.dir)?;
		let path = self.dir.join(format!("studio-{}.log", at.format("%Y-%m-%d")));
		let mut file = OpenOptions::new().create(true).append(true).open(path)?;
		let stamp = at.format("%Y-%m-%d %H:%M:%S%.3f %:z");
		for line in message.lines() {
			writeln!(file, "[{stamp}] [{source}] {}", line.trim_end_matches('\r'))?;
		}
		Ok(())
	}
}

/** ffmpeg errors sometimes repeat full RTMP URLs. Logs must never retain stream keys. */
pub fn redact_stream_urls(message: &str) -> String {
	let mut output = String::with_capacity(message.len());
	let mut remaining = message;
	while let Some(start) = ["rtmp://", "rtmps://"].iter().filter_map(|scheme| remaining.find(scheme)).min() {
		output.push_str(&remaining[..start]);
		remaining = &remaining[start..];
		let end = remaining.find(|c: char| c.is_whitespace() || "|\"'<>),;".contains(c))
			.unwrap_or(remaining.len());
		let address = &remaining[..end];
		if let Some((head, key)) = address.rsplit_once('/') {
			if !key.is_empty() && head.contains("://") {
				output.push_str(head);
				output.push_str("/***");
			} else {
				output.push_str(address);
			}
		} else {
			output.push_str(address);
		}
		remaining = &remaining[end..];
	}
	output.push_str(remaining);
	output
}

#[cfg(test)]
mod tests {
	use super::*;
	use chrono::{TimeZone, Utc};

	#[test]
	fn reads_only_safe_rtmp_events_in_reverse_order() {
		let temp = tempfile::tempdir().unwrap();
		let dir = temp.path().join("logs");
		let logs = Logs::new(dir.clone());
		assert!(logs.network_history(None).unwrap().date.is_none());
		fs::create_dir_all(dir.join("studio-2026-12-28.log")).unwrap();
		fs::write(dir.join("studio-2026-02-30.log"), "").unwrap();
		fs::write(dir.join("studio-2026-12-29.log.txt"), "").unwrap();
		fs::write(dir.join("studio-2026-12-27.log"), "startup only").unwrap();
		#[cfg(unix)]
		std::os::unix::fs::symlink(
			dir.join("studio-2026-12-27.log"), dir.join("studio-2026-12-30.log")
		).unwrap();
		let log = concat!(
			"[2026-12-26 20:14:11.111 +02:00] [ffmpeg] main RTMP output 1 connected (run=1, audio_only=true)\r\n",
			"[2026-12-26 20:14:12.365 +02:00] [ffmpeg] main RTMP output 1 congested (run=1, skipped_frames=4)\r\n",
			"[2026-12-26 20:14:13.100 +02:00] [studio] main RTMP output 1 connected (run=1)\r\n",
			"[2026-12-26 20:14:14.999 +02:00] [ffmpeg] secret RTMP output 1 connected (run=1)\r\n",
			"[2026-12-26 20:14:15.799 +02:00] [ffmpeg] main RTMP output 1: RTMP output queue is full (run=1, sent_media=false, queue_overflow=true, queued_bytes=625113)\r\n",
			"[2026-12-26 20:15:54.595 +02:00] [ffmpeg] main RTMP output 1 resumed (run=1, reconnect_ms=98795)\r\n",
			"[2026-12-26 20:16:00.123 +02:00] [ffmpeg] held RTMP output 2: rtmp://host/path/secret (run=3, sent_media=false)\r\n",
			"[2026-12-26 20:17:00.123 +02:00] [ffmpeg] held RTMP output 2 resumed (run=3, reconnect_ms=bad)\r\n"
		);
		fs::write(dir.join("studio-2026-12-26.log"), log).unwrap();
		let latest = logs.network_history(None).unwrap();
		assert_eq!(latest.dates, ["2026-12-27", "2026-12-26"]);
		assert_eq!(latest.date.as_deref(), Some("2026-12-27"));
		assert!(latest.events.is_empty());
		for day in ["../2026-12-26", "2026-02-30", "2026-12-28", "2026-12-30"] {
			assert!(logs.network_history(Some(day)).is_err());
		}
		let history = logs.network_history(Some("2026-12-26")).unwrap();
		assert!(!history.truncated);
		let events = serde_json::to_value(history.events).unwrap();
		assert_eq!(events, serde_json::json!([
			{"time":"20:16:00", "group":"held", "output":2, "kind":"other", "reconnectMs":null},
			{"time":"20:15:54", "group":"main", "output":1, "kind":"resumed", "reconnectMs":98795},
			{"time":"20:14:15", "group":"main", "output":1, "kind":"overflow", "reconnectMs":null},
			{"time":"20:14:12", "group":"main", "output":1, "kind":"congested", "reconnectMs":null},
			{"time":"20:14:11", "group":"main", "output":1, "kind":"connected", "reconnectMs":null}
		]));
	}

	#[test]
	fn classifies_ffmpeg_failures() {
		for (reason, kind) in [
			("[out#0/flv @ 123] Error closing file: End of file", "eof"),
			("[out#0/flv @ 123] Error closing file: I/O error", "io"),
			("Connection reset by peer", "io"),
			("Connection timed out", "io"),
			("Connection refused", "io"),
			("Network is unreachable", "io"),
			("No route to host", "io"),
			("Broken pipe", "io"),
			("RTMP output stopped advancing", "stall"),
			("Server returned 403 Forbidden", "auth"),
			("Server returned 401 Unauthorized", "auth"),
			("RTMP connection closed", "other"),
		] {
			let line = format!("[2026-12-26 20:43:44.012 +02:00] [ffmpeg] main RTMP output 1: {reason} (run=1, sent_media=true, queue_overflow=false, queued_bytes=434)");
			assert_eq!(network_event(&line, "2026-12-26").unwrap().kind, kind);
		}
	}

	#[test]
	fn bounds_dates_bytes_and_events() {
		let temp = tempfile::tempdir().unwrap();
		let dir = temp.path();
		let logs = Logs::new(dir.to_owned());
		for day in 1..=31 {
			File::create(dir.join(format!("studio-2026-01-{day:02}.log"))).unwrap();
		}
		let path = dir.join("studio-2026-02-01.log");
		let event = "[2026-02-01 12:00:00.123 +00:00] [ffmpeg] main RTMP output 1 connected (run=1)\n";
		let mut file = File::create(&path).unwrap();
		file.write_all(event.as_bytes()).unwrap();
		file.seek(SeekFrom::Current(HISTORY_BYTES as i64)).unwrap();
		writeln!(file, "\n{event}").unwrap();
		drop(file);
		let history = logs.network_history(None).unwrap();
		assert!(history.truncated);
		assert_eq!(history.dates.len(), HISTORY_DAYS);
		assert_eq!(history.dates.last().unwrap(), "2026-01-02");
		assert_eq!(history.events.len(), 1);
		fs::write(path, event.repeat(HISTORY_EVENTS + 1)).unwrap();
		let history = logs.network_history(None).unwrap();
		assert!(history.truncated);
		assert_eq!(history.events.len(), HISTORY_EVENTS);
	}

	#[test]
	fn keeps_sessions_in_daily_files_with_timestamped_lines() {
		let dir = std::env::temp_dir().join(format!("studio-logs-test-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		let logs = Logs::new(dir.clone());
		let first = Utc.with_ymd_and_hms(2026, 10, 14, 21, 30, 0).unwrap().fixed_offset();
		let next = Utc.with_ymd_and_hms(2026, 10, 15, 0, 0, 0).unwrap().fixed_offset();
		logs.append_at("studio", "Started\nSource restored", first).unwrap();
		logs.append_at("ffmpeg", "encoder warning", first).unwrap();
		logs.append_at("studio", "Started", next).unwrap();
		let day_one = fs::read_to_string(dir.join("studio-2026-10-14.log")).unwrap();
		assert!(day_one.contains("[2026-10-14 21:30:00.000 +00:00] [studio] Source restored"));
		assert!(day_one.contains("[ffmpeg] encoder warning"));
		assert_eq!(day_one.lines().count(), 3);
		assert_eq!(fs::read_to_string(dir.join("studio-2026-10-15.log")).unwrap().lines().count(), 1);
		fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn removes_every_stream_key_from_a_diagnostic_line() {
		let line = "failed rtmp://one/live/secret1 | rtmps://two/live/secret2: rejected";
		let safe = redact_stream_urls(line);
		assert!(!safe.contains("secret1"));
		assert!(!safe.contains("secret2"));
		assert!(safe.contains("rtmp://one/live/***"));
		assert!(safe.contains("rtmps://two/live/***"));
	}
}
