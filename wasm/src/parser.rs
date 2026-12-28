use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt::Write;

pub const LOG_CHUNK_ROWS: usize = 200;
pub const MIN_WRAP_COLUMNS: usize = 40;
pub const LINE_HEIGHT_PX: usize = 18;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLineKind {
    Normal,
    GroupStart,
    GroupEnd,
    Command,
    Error,
    Warning,
    Notice,
    Debug,
    Section,
    Info,
    Verbose,
}

impl LogLineKind {
    fn css_class(self) -> &'static str {
        match self {
            Self::Command => " gha-log-line--command",
            Self::Error => " gha-log-line--error",
            Self::Warning => " gha-log-line--warning",
            Self::Notice => " gha-log-line--notice",
            Self::Debug => " gha-log-line--debug",
            Self::Section => " gha-log-line--section",
            Self::Info => " gha-log-line--info",
            Self::Verbose => " gha-log-line--verbose",
            Self::Normal | Self::GroupStart | Self::GroupEnd => "",
        }
    }
}

fn parse_directive(raw_text: &str) -> (LogLineKind, &str) {
    let (double_hash, after_open) = if let Some(rest) = raw_text.strip_prefix("##[") {
        (true, rest)
    } else if let Some(rest) = raw_text.strip_prefix('[') {
        (false, rest)
    } else {
        return (LogLineKind::Normal, raw_text);
    };

    let Some((tag, content)) = after_open.split_once(']') else {
        return (LogLineKind::Normal, raw_text);
    };

    let kind = if tag.eq_ignore_ascii_case("group") {
        Some(LogLineKind::GroupStart)
    } else if tag.eq_ignore_ascii_case("endgroup") {
        Some(LogLineKind::GroupEnd)
    } else if tag.eq_ignore_ascii_case("command") {
        Some(LogLineKind::Command)
    } else if tag.eq_ignore_ascii_case("section") {
        Some(LogLineKind::Section)
    } else if tag.eq_ignore_ascii_case("verbose") {
        Some(LogLineKind::Verbose)
    } else if double_hash && tag.eq_ignore_ascii_case("error") {
        Some(LogLineKind::Error)
    } else if double_hash && tag.eq_ignore_ascii_case("warning") {
        Some(LogLineKind::Warning)
    } else if double_hash && tag.eq_ignore_ascii_case("notice") {
        Some(LogLineKind::Notice)
    } else if double_hash && tag.eq_ignore_ascii_case("debug") {
        Some(LogLineKind::Debug)
    } else if double_hash && tag.eq_ignore_ascii_case("info") {
        Some(LogLineKind::Info)
    } else {
        None
    };

    match kind {
        Some(kind) => (kind, content),
        None => (LogLineKind::Normal, raw_text),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogLine {
    pub kind: LogLineKind,
    pub timestamp: Option<DateTime<Utc>>,
    pub html: String,
    pub visible_columns: usize,
    pub byte_offset: u64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct RenderedChunk {
    pub html: String,
    pub rows: usize,
    #[serde(rename = "estimatedHeight")]
    pub estimated_height: usize,
}

#[derive(Deserialize)]
pub struct BackscrollLine {
    pub id: String,
    pub line: String,
}

#[derive(Deserialize)]
pub struct LiveLogLine {
    #[serde(rename = "lineID")]
    pub line_id: String,
    pub line: String,
}

pub struct LogParser {
    pending: Vec<u8>,
    pending_offset: u64,
}

impl LogParser {
    pub fn new(pending_offset: u64) -> Self {
        Self {
            pending: Vec::new(),
            pending_offset,
        }
    }

    pub fn parse_line(text: &str, byte_offset: u64) -> LogLine {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let (timestamp, raw_text) = text
            .split_once(char::is_whitespace)
            .and_then(|(raw_date, raw_text)| {
                DateTime::parse_from_rfc3339(raw_date)
                    .ok()
                    // split_once consumed the single timestamp separator.
                    // Everything after it is log content, including spaces.
                    .map(|date| (Some(date.with_timezone(&Utc)), raw_text))
            })
            // Non-timestamped lines are valid GitHub Actions output. Do not
            // log a warning per line: a 2 MiB range can otherwise flood the
            // console and starve the page.
            .unwrap_or((None, text));

        Self::parse_line_with_timestamp(timestamp, raw_text, byte_offset)
    }

    pub fn parse_line_with_timestamp(
        timestamp: Option<DateTime<Utc>>,
        raw_text: &str,
        byte_offset: u64,
    ) -> LogLine {
        let (kind, content) = parse_directive(raw_text);
        if kind == LogLineKind::GroupEnd {
            return LogLine {
                kind,
                timestamp,
                html: String::new(),
                visible_columns: 0,
                byte_offset,
            };
        }

        let html = ansi_to_html::convert(content)
            .unwrap_or_else(|_| html_escape::encode_text(content).to_string());
        let visible_columns = html_visible_columns(&html);

        LogLine {
            kind,
            timestamp,
            html,
            visible_columns,
            byte_offset,
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<LogLine> {
        self.pending.extend_from_slice(chunk);

        let Some(last_newline) = self.pending.iter().rposition(|byte| *byte == b'\n') else {
            return Vec::new();
        };

        let complete = self.pending.drain(..=last_newline).collect::<Vec<_>>();
        let offset = self.pending_offset;
        self.pending_offset += complete.len() as u64;
        Self::convert_lines(&complete, false, offset)
    }

    pub fn finish(&mut self) -> Vec<LogLine> {
        let remaining = std::mem::take(&mut self.pending);
        let offset = self.pending_offset;
        self.pending_offset += remaining.len() as u64;
        Self::convert_lines(&remaining, true, offset)
    }

    fn convert_lines(
        bytes: &[u8],
        include_trailing_line: bool,
        byte_offset: u64,
    ) -> Vec<LogLine> {
        if bytes.is_empty() {
            return Vec::new();
        }

        let mut output = Vec::new();
        let mut consumed = 0_u64;

        for line in bytes.split_inclusive(|byte| *byte == b'\n') {
            if !line.ends_with(b"\n") && !include_trailing_line {
                break;
            }

            let line_offset = byte_offset + consumed;
            consumed += line.len() as u64;
            let raw_line = line.strip_suffix(b"\n").unwrap_or(line);
            let raw_line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
            let text = String::from_utf8_lossy(raw_line);
            output.push(Self::parse_line(&text, line_offset));
        }

        output
    }
}

pub fn backscroll_elements(lines: &[BackscrollLine], base_offset: u64) -> Vec<LogLine> {
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| {
            let offset = base_offset + index as u64;
            let timestamp = line
                .id
                .split_once('-')
                .and_then(|(timestamp, _)| timestamp.parse::<i64>().ok())
                .and_then(DateTime::<Utc>::from_timestamp_millis);
            match timestamp {
                Some(ts) => LogParser::parse_line_with_timestamp(Some(ts), &line.line, offset),
                None => LogParser::parse_line(&line.line, offset),
            }
        })
        .collect()
}

pub fn backscroll_line_number(line: &BackscrollLine) -> Option<u64> {
    line.id
        .split_once('-')
        .and_then(|(_, line_number)| line_number.parse().ok())
}

pub fn deduplicate_live_lines(
    line_ids: &mut HashSet<String>,
    lines: Vec<LiveLogLine>,
) -> Vec<BackscrollLine> {
    let mut lines = lines
        .into_iter()
        .filter_map(|line| {
            line_ids
                .insert(line.line_id.clone())
                .then_some(BackscrollLine {
                    id: line.line_id,
                    line: line.line,
                })
        })
        .collect::<Vec<_>>();
    lines.sort_by_key(backscroll_line_number);
    lines
}

pub fn format_relative_timestamp(elapsed_ms: i64) -> String {
    let total_seconds = (elapsed_ms.max(0) / 1_000) as u64;
    let hours = total_seconds / 3_600;
    let minutes = (total_seconds % 3_600) / 60;
    let seconds = total_seconds % 60;
    if hours > 0 {
        format!("{hours}h {minutes:02}m {seconds:02}s")
    } else if minutes > 0 {
        format!("{minutes}m {seconds:02}s")
    } else {
        format!("{seconds}s")
    }
}

fn write_timestamp_span(
    html: &mut String,
    timestamp: Option<DateTime<Utc>>,
    origin: Option<DateTime<Utc>>,
) {
    let Some(dt) = timestamp else {
        html.push_str("<span class=\"gha-log-timestamp\"></span>");
        return;
    };
    let absolute = dt.to_rfc3339_opts(SecondsFormat::Millis, true);
    let label = match origin {
        Some(start) => format_relative_timestamp(dt.signed_duration_since(start).num_milliseconds()),
        None => absolute.clone(),
    };
    let _ = write!(
        html,
        "<span class=\"gha-log-timestamp\" title=\"{absolute}\">{label}</span>"
    );
}

pub fn render_chunks_from(
    lines: &[LogLine],
    start_offset: u64,
    wrap_columns: usize,
    line_number_start: Option<u64>,
    expanded_groups: &HashSet<u64>,
    timestamp_origin: Option<DateTime<Utc>>,
) -> Vec<RenderedChunk> {
    let mut chunks = Vec::new();
    let mut html = String::new();
    let mut rows = 0;
    let mut estimated_height = 0;
    let wrap_columns = wrap_columns.max(MIN_WRAP_COLUMNS);
    let mut line_number = line_number_start;
    let mut active_group: Option<u64> = None;

    for line in lines {
        if line.byte_offset < start_offset {
            continue;
        }
        let gutter = line_number
            .map(|num| num.to_string())
            .unwrap_or_else(|| format!("B{}", line.byte_offset));
        if let Some(num) = line_number.as_mut() {
            *num += 1;
        }

        match line.kind {
            LogLineKind::GroupEnd => {
                active_group = None;
                continue;
            }
            LogLineKind::GroupStart => {
                let group_id = line.byte_offset;
                active_group = Some(group_id);
                let expanded = expanded_groups.contains(&group_id);
                let estimated_visual_rows = (line.visible_columns + 2).div_ceil(wrap_columns).max(1);
                let wraps = estimated_visual_rows > 1;
                let wrap_class = if wraps { " gha-log-line--wrap" } else { "" };
                let expanded_class = if expanded { " gha-log-group--open" } else { "" };
                let chevron = if expanded { "▾" } else { "▸" };
                let _ = write!(
                    html,
                    "<div class=\"gha-log-line gha-log-group{expanded_class}{wrap_class}\" data-offset=\"{gutter}\" data-gha-group=\"{group_id}\" role=\"button\" tabindex=\"0\" aria-expanded=\"{expanded}\">"
                );
                write_timestamp_span(&mut html, line.timestamp, timestamp_origin);
                let _ = write!(
                    html,
                    "<span class=\"gha-log-content\"><span class=\"gha-log-group-chevron\" aria-hidden=\"true\">{chevron}</span>{}</span></div>",
                    line.html
                );
                rows += 1;
                estimated_height += estimated_visual_rows * LINE_HEIGHT_PX;
            }
            kind => {
                if let Some(group_id) = active_group {
                    if !expanded_groups.contains(&group_id) {
                        continue;
                    }
                }
                let estimated_visual_rows = line.visible_columns.div_ceil(wrap_columns).max(1);
                let wraps = estimated_visual_rows > 1;
                let wrap_class = if wraps { " gha-log-line--wrap" } else { "" };
                let grouped_class = if active_group.is_some() {
                    " gha-log-line--grouped"
                } else {
                    ""
                };
                let level_class = kind.css_class();
                let _ = write!(
                    html,
                    "<div class=\"gha-log-line{level_class}{grouped_class}{wrap_class}\" data-offset=\"{gutter}\">"
                );
                write_timestamp_span(&mut html, line.timestamp, timestamp_origin);
                let _ = write!(
                    html,
                    "<span class=\"gha-log-content\">{}</span></div>",
                    line.html
                );
                rows += 1;
                estimated_height += estimated_visual_rows * LINE_HEIGHT_PX;
            }
        }

        if rows == LOG_CHUNK_ROWS {
            chunks.push(RenderedChunk {
                html: std::mem::take(&mut html),
                rows,
                estimated_height,
            });
            rows = 0;
            estimated_height = 0;
        }
    }

    if rows != 0 {
        chunks.push(RenderedChunk {
            html,
            rows,
            estimated_height,
        });
    }

    chunks
}

/// Counts visible text columns in the controlled inline HTML emitted by
/// `ansi-to-html`. Tags are zero-width and escaped entities occupy one column.
pub fn html_visible_columns(html: &str) -> usize {
    let mut columns = 0;
    let mut cursor = 0;

    while cursor < html.len() {
        let remainder = &html[cursor..];
        if remainder.starts_with('<') {
            let Some(end) = remainder.find('>') else {
                break;
            };
            cursor += end + 1;
            continue;
        }

        let unit_len = if remainder.starts_with('&') {
            remainder.find(';').map_or(1, |end| end + 1)
        } else {
            remainder
                .chars()
                .next()
                .expect("cursor is in bounds")
                .len_utf8()
        };
        columns += 1;
        cursor += unit_len;
    }
    columns
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render_chunks(lines: &[LogLine], wrap_columns: usize) -> Vec<RenderedChunk> {
        let origin = lines.iter().find_map(|line| line.timestamp);
        render_chunks_from(lines, 0, wrap_columns, Some(1), &HashSet::new(), origin)
    }

    #[test]
    fn buffers_partial_lines() {
        let mut parser = LogParser::new(0);
        assert!(parser.push_bytes(b"hel").is_empty());

        let lines = parser.push_bytes(b"lo\nworld");
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].html, "hello");
        assert_eq!(lines[0].byte_offset, 0);
        assert_eq!(lines[0].visible_columns, 5);

        let lines = parser.finish();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].html, "world");
        assert_eq!(lines[0].byte_offset, 6);
    }

    #[test]
    fn parses_bom_prefixed_timestamp() {
        let line = LogParser::parse_line("\u{feff}2026-05-17T06:16:09.07823Z   hello", 42);
        assert_eq!(
            line.timestamp.expect("parsed timestamp").timestamp_millis(),
            1_778_998_569_078
        );
        assert_eq!(line.html, "  hello");
        assert_eq!(line.visible_columns, 7);
        assert_eq!(line.byte_offset, 42);
    }

    #[test]
    fn keeps_non_timestamped_output_without_logging() {
        let line = LogParser::parse_line("plain output", 7);
        assert_eq!(line.timestamp, None);
        assert_eq!(line.html, "plain output");
        assert_eq!(line.visible_columns, 12);
        assert_eq!(line.byte_offset, 7);
    }

    #[test]
    fn preserves_backscroll_timestamp_and_starting_line_number() {
        let response = [
            BackscrollLine {
                id: "1786507993989-417".into(),
                line: "\x1b[36;1mdocker run \\\x1b[0m".into(),
            },
            BackscrollLine {
                id: "invalid".into(),
                line: "plain output".into(),
            },
        ];
        let lines = backscroll_elements(&response, 0);

        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0].timestamp.expect("parsed timestamp").timestamp_millis(),
            1_786_507_993_989
        );
        assert!(lines[0].html.contains("docker run"));
        assert_eq!(lines[1].timestamp, None);
        assert_eq!(lines[1].html, "plain output");
        assert_eq!(backscroll_line_number(&response[0]), Some(417));
        let chunks = render_chunks_from(&lines, 0, 80, Some(417), &HashSet::new(), lines[0].timestamp);
        assert!(chunks[0].html.contains("data-offset=\"417\""));
        assert!(chunks[0].html.contains("data-offset=\"418\""));
    }

    #[test]
    fn deduplicates_and_orders_live_lines() {
        let mut line_ids = HashSet::from(["1786507993989-41".into()]);
        let lines = deduplicate_live_lines(
            &mut line_ids,
            vec![
                LiveLogLine {
                    line_id: "1786507993989-43".into(),
                    line: "third".into(),
                },
                LiveLogLine {
                    line_id: "1786507993989-41".into(),
                    line: "duplicate".into(),
                },
                LiveLogLine {
                    line_id: "1786507993989-42".into(),
                    line: "second".into(),
                },
            ],
        );

        assert_eq!(lines.len(), 2);
        assert_eq!(backscroll_line_number(&lines[0]), Some(42));
        assert_eq!(backscroll_line_number(&lines[1]), Some(43));
        assert!(line_ids.contains("1786507993989-41"));
        assert!(line_ids.contains("1786507993989-42"));
        assert!(line_ids.contains("1786507993989-43"));
    }

    #[test]
    fn counts_visible_html_columns() {
        assert_eq!(
            html_visible_columns("<span style='color:var(--red,#a00)'>&lt;abc&gt;</span>"),
            5,
        );
    }

    #[test]
    fn marks_long_lines_for_browser_wrapping() {
        let line = LogLine {
            kind: LogLineKind::Normal,
            timestamp: Some(DateTime::from_timestamp_millis(1).unwrap()),
            html: "a".repeat(41),
            visible_columns: 41,
            byte_offset: 99,
        };
        let chunks = render_chunks(&[line], 40);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].rows, 1);
        assert_eq!(chunks[0].estimated_height, 36);
        assert!(chunks[0].html.contains("data-offset=\"1\""));
        assert!(chunks[0].html.contains("gha-log-line--wrap"));
    }

    #[test]
    fn numbers_lines_across_render_chunks() {
        let timestamp = DateTime::from_timestamp_millis(1).unwrap();
        let lines = (0..LOG_CHUNK_ROWS as u64 + 1)
            .map(|offset| LogLine {
                kind: LogLineKind::Normal,
                timestamp: Some(timestamp),
                html: "line".into(),
                visible_columns: 4,
                byte_offset: offset,
            })
            .collect::<Vec<_>>();

        let chunks = render_chunks_from(&lines, 0, 80, Some(417), &HashSet::new(), Some(timestamp));
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].html.contains("data-offset=\"616\""));
        assert!(chunks[1].html.contains("data-offset=\"617\""));
    }

    #[test]
    fn renders_only_the_view_window() {
        let timestamp = DateTime::from_timestamp_millis(1).unwrap();
        let lines = vec![
            LogLine {
                kind: LogLineKind::Normal,
                timestamp: Some(timestamp),
                html: "old".into(),
                visible_columns: 3,
                byte_offset: 10,
            },
            LogLine {
                kind: LogLineKind::Normal,
                timestamp: Some(timestamp),
                html: "current".into(),
                visible_columns: 7,
                byte_offset: 20,
            },
        ];

        let chunks = render_chunks_from(&lines, 20, 80, None, &HashSet::new(), Some(timestamp));
        assert_eq!(chunks.len(), 1);
        assert!(!chunks[0].html.contains("old"));
        assert!(chunks[0].html.contains("current"));
        assert!(chunks[0].html.contains("data-offset=\"B20\""));
    }

    #[test]
    fn collapses_and_expands_groups_while_preserving_line_numbers() {
        let raw = concat!(
            "2026-05-17T06:16:09.000Z ##[group]Run build\n",
            "2026-05-17T06:16:09.100Z inside line 1\n",
            "2026-05-17T06:16:09.200Z inside line 2\n",
            "2026-05-17T06:16:09.300Z ##[endgroup]\n",
            "2026-05-17T06:16:09.400Z after group\n",
        );
        let mut parser = LogParser::new(0);
        let lines = parser.push_bytes(raw.as_bytes());
        assert_eq!(lines[0].kind, LogLineKind::GroupStart);
        assert_eq!(lines[0].html, "Run build");
        assert_eq!(lines[3].kind, LogLineKind::GroupEnd);
        let group_id = lines[0].byte_offset;

        // Collapsed by default: hides inner lines and endgroup, preserves line 5 on "after group".
        let collapsed = render_chunks_from(&lines, 0, 80, Some(1), &HashSet::new(), lines[0].timestamp);
        assert_eq!(collapsed.len(), 1);
        assert_eq!(collapsed[0].rows, 2);
        assert!(collapsed[0].html.contains("data-gha-group=\"0\""));
        assert!(collapsed[0].html.contains("aria-expanded=\"false\""));
        assert!(collapsed[0].html.contains("Run build"));
        assert!(!collapsed[0].html.contains("inside line 1"));
        assert!(!collapsed[0].html.contains("##[endgroup]"));
        assert!(collapsed[0].html.contains("data-offset=\"5\""));
        assert!(collapsed[0].html.contains("after group"));

        // Expanded: shows inner lines with grouped class, still hides endgroup.
        let expanded = render_chunks_from(&lines, 0, 80, Some(1), &HashSet::from([group_id]), lines[0].timestamp);
        assert_eq!(expanded.len(), 1);
        assert_eq!(expanded[0].rows, 4);
        assert!(expanded[0].html.contains("aria-expanded=\"true\""));
        assert!(expanded[0].html.contains("gha-log-line--grouped"));
        assert!(expanded[0].html.contains("inside line 1"));
        assert!(expanded[0].html.contains("inside line 2"));
        assert!(!expanded[0].html.contains("##[endgroup]"));
        assert!(expanded[0].html.contains("data-offset=\"5\""));
    }

    #[test]
    fn renders_orphan_endgroup_tail_lines_visibly() {
        let mut parser = LogParser::new(100);
        let lines = parser.push_bytes(b"mid group line\n##[endgroup]\nafter\n");
        let chunks = render_chunks_from(&lines, 100, 80, None, &HashSet::new(), None);
        assert_eq!(chunks[0].rows, 2);
        assert!(chunks[0].html.contains("mid group line"));
        assert!(chunks[0].html.contains("after"));
        assert!(!chunks[0].html.contains("##[endgroup]"));
    }

    #[test]
    fn renders_relative_timestamps_with_absolute_hover_title() {
        assert_eq!(format_relative_timestamp(-500), "0s");
        assert_eq!(format_relative_timestamp(0), "0s");
        assert_eq!(format_relative_timestamp(5_400), "5s");
        assert_eq!(format_relative_timestamp(65_000), "1m 05s");
        assert_eq!(format_relative_timestamp(3_665_000), "1h 01m 05s");

        let start = DateTime::parse_from_rfc3339("2026-05-17T06:16:00.000Z")
            .unwrap()
            .with_timezone(&Utc);
        let lines = vec![
            LogParser::parse_line("2026-05-17T06:16:00.000Z first", 0),
            LogParser::parse_line("2026-05-17T06:17:05.250Z second", 31),
        ];
        let chunks = render_chunks_from(&lines, 0, 80, Some(1), &HashSet::new(), Some(start));
        assert!(chunks[0].html.contains(
            "<span class=\"gha-log-timestamp\" title=\"2026-05-17T06:16:00.000Z\">0s</span>"
        ));
        assert!(chunks[0].html.contains(
            "<span class=\"gha-log-timestamp\" title=\"2026-05-17T06:17:05.250Z\">1m 05s</span>"
        ));
    }

    #[test]
    fn parses_and_styles_command_and_level_directives() {
        let lines = vec![
            LogParser::parse_line("2026-05-17T06:16:00Z [command]/usr/bin/git version", 0),
            LogParser::parse_line("2026-05-17T06:16:01Z ##[error]boom", 48),
            LogParser::parse_line("2026-05-17T06:16:02Z ##[warning]careful", 80),
            LogParser::parse_line("2026-05-17T06:16:03Z ##[notice]fyi", 116),
            LogParser::parse_line("2026-05-17T06:16:04Z ##[debug]trace", 148),
            LogParser::parse_line("2026-05-17T06:16:05Z [error]plain app log", 182),
        ];

        assert_eq!(lines[0].kind, LogLineKind::Command);
        assert_eq!(lines[0].html, "/usr/bin/git version");
        assert_eq!(lines[1].kind, LogLineKind::Error);
        assert_eq!(lines[1].html, "boom");
        assert_eq!(lines[2].kind, LogLineKind::Warning);
        assert_eq!(lines[3].kind, LogLineKind::Notice);
        assert_eq!(lines[4].kind, LogLineKind::Debug);
        assert_eq!(lines[5].kind, LogLineKind::Normal);
        assert_eq!(lines[5].html, "[error]plain app log");

        let chunks = render_chunks(&lines, 80);
        assert!(chunks[0].html.contains("gha-log-line--command"));
        assert!(chunks[0].html.contains("gha-log-line--error"));
        assert!(chunks[0].html.contains("gha-log-line--warning"));
        assert!(chunks[0].html.contains("gha-log-line--notice"));
        assert!(chunks[0].html.contains("gha-log-line--debug"));
        assert!(!chunks[0].html.contains("[command]"));
        assert!(chunks[0].html.contains("[error]plain app log"));
    }
}
