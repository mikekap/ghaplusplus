use crate::parser::{
    backscroll_elements, backscroll_line_number, deduplicate_live_lines, BackscrollLine,
    LiveLogLine, LogLine, LogParser,
};
use serde::Deserialize;
use std::collections::HashSet;

#[cfg(target_arch = "wasm32")]
use chrono::{DateTime, Utc};
#[cfg(target_arch = "wasm32")]
use crate::parser::{render_chunks_from, RenderedChunk, MIN_WRAP_COLUMNS};
#[cfg(target_arch = "wasm32")]
use reqwest::header::{ACCEPT, CONTENT_LENGTH, CONTENT_RANGE, RANGE};
#[cfg(target_arch = "wasm32")]
use serde::Serialize;
#[cfg(target_arch = "wasm32")]
use std::cell::{Cell, RefCell};
#[cfg(target_arch = "wasm32")]
use std::rc::Rc;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
const LOG_RANGE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContentRange {
    pub start: u64,
    pub length: u64,
    pub complete: bool,
}

const MAX_ERROR_BODY_CHARS: usize = 2000;

pub fn format_response_error(context: &str, detail: &str, body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return format!("{context}: {detail}\nResponse body: <empty>");
    }
    let mut snippet = String::new();
    let mut chars = trimmed.chars();
    for _ in 0..MAX_ERROR_BODY_CHARS {
        match chars.next() {
            Some(ch) => snippet.push(ch),
            None => break,
        }
    }
    let suffix = if chars.next().is_some() { "…" } else { "" };
    format!("{context}: {detail}\nResponse body:\n{snippet}{suffix}")
}

/// Parses HTTP `Content-Range` / `Content-Length` metadata into a `ContentRange`.
pub fn parse_content_range(
    content_range_header: Option<&str>,
    content_length_header: Option<&str>,
    is_full_ok: bool,
) -> Result<ContentRange, String> {
    let fallback_length = content_length_header
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);

    let Some(value) = content_range_header else {
        return Ok(ContentRange {
            start: 0,
            length: fallback_length,
            complete: is_full_ok,
        });
    };

    let Some(range) = value.strip_prefix("bytes ") else {
        return Ok(ContentRange {
            start: 0,
            length: fallback_length,
            complete: false,
        });
    };
    let Some((range, total)) = range.split_once('/') else {
        return Ok(ContentRange {
            start: 0,
            length: fallback_length,
            complete: false,
        });
    };
    let Some((start, end)) = range.split_once('-') else {
        return Ok(ContentRange {
            start: 0,
            length: fallback_length,
            complete: false,
        });
    };

    let start = start
        .parse::<u64>()
        .map_err(|error| format!("Invalid range start: {error}"))?;
    let end = end
        .parse::<u64>()
        .map_err(|error| format!("Invalid range end: {error}"))?;
    let total = total
        .parse::<u64>()
        .map_err(|error| format!("Invalid range length: {error}"))?;

    Ok(ContentRange {
        start,
        length: total,
        complete: start == 0 && end.checked_add(1) == Some(total),
    })
}

/// Tracks fetched log lines and any leading partial line that straddles the
/// current range boundary so reverse pagination never drops a line.
pub struct LogData {
    pub elements: Vec<LogLine>,
    leading_partial: Vec<u8>,
    pub start: u64,
    pub line_number_start: Option<u64>,
    pub line_ids: HashSet<String>,
}

impl LogData {
    pub fn empty_backscroll() -> Self {
        Self {
            elements: Vec::new(),
            leading_partial: Vec::new(),
            start: 0,
            line_number_start: None,
            line_ids: HashSet::new(),
        }
    }

    pub fn from_backscroll(lines: &[BackscrollLine]) -> Self {
        let line_ids = lines.iter().map(|line| line.id.clone()).collect();
        Self {
            elements: backscroll_elements(lines, 0),
            leading_partial: Vec::new(),
            start: 0,
            line_number_start: lines.first().and_then(backscroll_line_number),
            line_ids,
        }
    }

    pub fn from_initial_range(range: ContentRange, bytes: &[u8]) -> Self {
        let (leading_partial, elements) = if range.start == 0 {
            let mut parser = LogParser::new(0);
            let mut elements = parser.push_bytes(bytes);
            elements.extend(parser.finish());
            (Vec::new(), elements)
        } else {
            match split_leading_partial(bytes) {
                Some((partial, rest, consumed)) => {
                    let mut parser = LogParser::new(range.start + consumed);
                    let mut elements = parser.push_bytes(rest);
                    elements.extend(parser.finish());
                    (partial.to_vec(), elements)
                }
                None => (bytes.to_vec(), Vec::new()),
            }
        };

        Self {
            elements,
            leading_partial,
            start: range.start,
            line_number_start: None,
            line_ids: HashSet::new(),
        }
    }

    pub fn next_previous_range(&self, chunk_size: u64) -> Option<(u64, u64)> {
        if self.start == 0 {
            return None;
        }
        let range_end = self.start - 1;
        let range_start = range_end.saturating_sub(chunk_size.saturating_sub(1));
        Some((range_start, range_end))
    }

    pub fn prepend_range(&mut self, range: ContentRange, bytes: &[u8]) {
        let (next_leading_partial, body, body_offset) = if range.start == 0 {
            (Vec::new(), bytes, 0)
        } else {
            match split_leading_partial(bytes) {
                Some((partial, rest, consumed)) => {
                    (partial.to_vec(), rest, range.start + consumed)
                }
                None => {
                    // The entire fetched chunk sits inside one line that spans
                    // more than a single range request; keep buffering it until
                    // an earlier chunk provides the line start.
                    let mut combined =
                        Vec::with_capacity(bytes.len() + self.leading_partial.len());
                    combined.extend_from_slice(bytes);
                    combined.extend_from_slice(&self.leading_partial);
                    self.leading_partial = combined;
                    self.start = range.start;
                    return;
                }
            }
        };

        let mut parser = LogParser::new(body_offset);
        let mut prepended = parser.push_bytes(body);
        prepended.extend(parser.push_bytes(&self.leading_partial));
        prepended.extend(parser.finish());

        self.elements.splice(0..0, prepended);
        self.leading_partial = next_leading_partial;
        self.start = range.start;
    }

    pub fn append_live(&mut self, lines: Vec<LiveLogLine>) -> bool {
        let lines = deduplicate_live_lines(&mut self.line_ids, lines);
        if lines.is_empty() {
            return false;
        }
        if self.line_number_start.is_none() {
            self.line_number_start = lines.first().and_then(backscroll_line_number);
        }
        let base_offset = self.elements.len() as u64;
        self.elements.extend(backscroll_elements(&lines, base_offset));
        true
    }
}

/// Splits `bytes` at its first newline (inclusive) into `(leading_partial, rest, consumed)`.
/// Returns `None` if `bytes` contains no newline.
fn split_leading_partial(bytes: &[u8]) -> Option<(&[u8], &[u8], u64)> {
    let newline_pos = bytes.iter().position(|byte| *byte == b'\n')?;
    let consumed = newline_pos + 1;
    Some((&bytes[..consumed], &bytes[consumed..], consumed as u64))
}

#[derive(Deserialize)]
struct BackscrollResponse {
    #[serde(default)]
    lines: Option<Vec<BackscrollLine>>,
}

/// Parses a GitHub Actions backscroll response body. GitHub returns HTTP 200
/// with an empty body or `{}` when a live step has not emitted backscroll yet.
pub fn parse_backscroll_body(body: &str) -> Result<Vec<BackscrollLine>, String> {
    if body.trim().is_empty() {
        return Ok(Vec::new());
    }
    let response = serde_json::from_str::<BackscrollResponse>(body).map_err(|error| {
        format_response_error("Backscroll response decode failed", &error.to_string(), body)
    })?;
    Ok(response.lines.unwrap_or_default())
}

#[cfg(target_arch = "wasm32")]
#[derive(Serialize)]
struct RenderedLog {
    chunks: Vec<RenderedChunk>,
    complete: bool,
    #[serde(rename = "wrapColumns")]
    wrap_columns: u32,
}

#[cfg(target_arch = "wasm32")]
#[derive(Deserialize)]
struct LiveLogEvent {
    lines: Vec<LiveLogLine>,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub struct LogSource {
    client: reqwest::Client,
    source_url: String,
    backscroll: bool,
    step_started_at: Option<DateTime<Utc>>,
    fetched: Rc<RefCell<Option<LogData>>>,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub struct LogView {
    fetched: Rc<RefCell<Option<LogData>>>,
    step_started_at: Option<DateTime<Utc>>,
    start: Cell<Option<u64>>,
    wrap_columns: Cell<u32>,
    expanded_groups: RefCell<HashSet<u64>>,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl LogSource {
    #[wasm_bindgen(constructor)]
    pub fn new(source_url: String, backscroll: bool, started_at_ms: Option<f64>) -> Self {
        let fetched = backscroll.then(LogData::empty_backscroll);
        let step_started_at = started_at_ms
            .filter(|value| value.is_finite())
            .and_then(|value| DateTime::<Utc>::from_timestamp_millis(value as i64));
        Self {
            client: reqwest::Client::new(),
            source_url,
            backscroll,
            step_started_at,
            fetched: Rc::new(RefCell::new(fetched)),
        }
    }

    pub fn create_view(&self, wrap_columns: u32) -> LogView {
        LogView {
            fetched: Rc::clone(&self.fetched),
            step_started_at: self.step_started_at,
            start: Cell::new(None),
            wrap_columns: Cell::new(wrap_columns.max(MIN_WRAP_COLUMNS as u32)),
            expanded_groups: RefCell::new(HashSet::new()),
        }
    }

    pub async fn fetch(&self) -> Result<(), JsValue> {
        if self.backscroll {
            return self.fetch_backscroll().await;
        }

        // Azure's Actions log endpoint does not reliably honor suffix ranges.
        // Probe from byte zero for the total length, then fetch an explicit tail.
        let (front_range, front_bytes) = fetch_log_range(
            &self.client,
            &self.source_url,
            format!("bytes=0-{}", LOG_RANGE_BYTES - 1),
        )
        .await?;
        let length = if front_range.length == 0 {
            front_bytes.len() as u64
        } else {
            front_range.length
        };

        let (range, bytes) = if front_range.complete {
            (front_range, front_bytes)
        } else {
            if length == 0 {
                return Err(JsValue::from_str(
                    "Log range response did not provide a total length",
                ));
            }
            fetch_log_range(
                &self.client,
                &self.source_url,
                format!(
                    "bytes={}-{}",
                    length.saturating_sub(LOG_RANGE_BYTES),
                    length - 1
                ),
            )
            .await?
        };

        *self.fetched.borrow_mut() = Some(LogData::from_initial_range(range, &bytes));
        Ok(())
    }

    pub async fn fetch_previous(&self) -> Result<(), JsValue> {
        if self.backscroll {
            return Ok(());
        }
        let next_range = self
            .fetched
            .borrow()
            .as_ref()
            .ok_or_else(|| JsValue::from_str("Log source has not fetched a range"))?
            .next_previous_range(LOG_RANGE_BYTES);

        let Some((range_start, range_end)) = next_range else {
            return Ok(());
        };

        let (range, bytes) = fetch_log_range(
            &self.client,
            &self.source_url,
            format!("bytes={range_start}-{range_end}"),
        )
        .await?;

        let mut fetched_ref = self.fetched.borrow_mut();
        let fetched = fetched_ref.as_mut().expect("checked above");
        fetched.prepend_range(range, &bytes);
        Ok(())
    }

    async fn fetch_backscroll(&self) -> Result<(), JsValue> {
        let response = self
            .client
            .get(&self.source_url)
            .header(ACCEPT, "application/json")
            .fetch_credentials_include()
            .send()
            .await
            .map_err(request_error)?;
        let status = response.status();
        let body = response.text().await.map_err(request_error)?;
        if !status.is_success() {
            return Err(JsValue::from_str(&format_response_error(
                "Backscroll request failed",
                &format!("HTTP {status}"),
                &body,
            )));
        }

        let lines = parse_backscroll_body(&body).map_err(|error| JsValue::from_str(&error))?;
        if !lines.is_empty() {
            *self.fetched.borrow_mut() = Some(LogData::from_backscroll(&lines));
        }
        Ok(())
    }

    pub fn append_live(&self, event: JsValue) -> Result<bool, JsValue> {
        let event = serde_wasm_bindgen::from_value::<LiveLogEvent>(event)
            .map_err(|error| JsValue::from_str(&format!("Invalid live log event: {error}")))?;
        let mut fetched_ref = self.fetched.borrow_mut();
        let fetched = fetched_ref
            .as_mut()
            .expect("live events are appended after the initial fetch");
        Ok(fetched.append_live(event.lines))
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl LogView {
    pub fn initialize_window(&self) -> Result<JsValue, JsValue> {
        if self.start.get().is_none() {
            let fetched = self.fetched.borrow();
            let start = fetched
                .as_ref()
                .ok_or_else(|| JsValue::from_str("Log source has not fetched a range"))?
                .start;
            self.start.set(Some(start));
        }
        self.render()
    }

    pub fn expand_to_source_start(&self) -> Result<JsValue, JsValue> {
        let fetched = self.fetched.borrow();
        let start = fetched
            .as_ref()
            .ok_or_else(|| JsValue::from_str("Log source has not fetched a range"))?
            .start;
        self.start.set(Some(start));
        drop(fetched);
        self.render()
    }

    pub fn set_wrap_columns(&self, wrap_columns: u32) -> Result<JsValue, JsValue> {
        self.wrap_columns.set(wrap_columns.max(MIN_WRAP_COLUMNS as u32));
        self.render()
    }

    pub fn toggle_group(&self, group_id: f64) -> Result<JsValue, JsValue> {
        if group_id.is_finite() && group_id >= 0.0 {
            let id = group_id as u64;
            let mut expanded = self.expanded_groups.borrow_mut();
            if !expanded.remove(&id) {
                expanded.insert(id);
            }
        }
        self.render()
    }

    pub fn render_current(&self) -> Result<JsValue, JsValue> {
        self.render()
    }
}

#[cfg(target_arch = "wasm32")]
impl LogView {
    fn render(&self) -> Result<JsValue, JsValue> {
        let fetched_ref = self.fetched.borrow();
        let fetched = fetched_ref
            .as_ref()
            .ok_or_else(|| JsValue::from_str("Log source has not fetched a range"))?;
        let start = self.start.get().unwrap_or(fetched.start);
        let wrap_columns = self.wrap_columns.get();
        let complete = fetched
            .line_number_start
            .map_or(start == 0, |line_number| line_number == 1);
        let line_number_start = fetched.line_number_start.or_else(|| complete.then_some(1));
        let expanded_groups = self.expanded_groups.borrow();
        let first_line_ts = fetched.elements.iter().find_map(|line| line.timestamp);
        let timestamp_origin = if complete {
            first_line_ts.or(self.step_started_at)
        } else {
            self.step_started_at.or(first_line_ts)
        };
        serde_wasm_bindgen::to_value(&RenderedLog {
            chunks: render_chunks_from(
                &fetched.elements,
                start,
                wrap_columns as usize,
                line_number_start,
                &expanded_groups,
                timestamp_origin,
            ),
            complete,
            wrap_columns,
        })
        .map_err(|error| JsValue::from_str(&format!("Failed to serialize rendered log: {error}")))
    }
}

#[cfg(target_arch = "wasm32")]
async fn fetch_log_range(
    client: &reqwest::Client,
    log_url: &str,
    range_value: String,
) -> Result<(ContentRange, Vec<u8>), JsValue> {
    let response = client
        .get(log_url)
        .header(RANGE, range_value)
        .fetch_credentials_include()
        .send()
        .await
        .map_err(request_error)?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(JsValue::from_str(&format_response_error(
            "Log request failed",
            &format!("HTTP {status}"),
            &body,
        )));
    }

    let content_range_header = response
        .headers()
        .get(CONTENT_RANGE)
        .map(|value| {
            value
                .to_str()
                .map_err(|error| JsValue::from_str(&format!("Invalid Content-Range header: {error}")))
        })
        .transpose()?;
    let content_length_header = response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok());

    let range = parse_content_range(
        content_range_header,
        content_length_header,
        response.status() == reqwest::StatusCode::OK,
    )
    .map_err(|error| JsValue::from_str(&error))?;

    let bytes = response.bytes().await.map_err(request_error)?.to_vec();
    Ok((range, bytes))
}

#[cfg(target_arch = "wasm32")]
fn request_error(error: reqwest::Error) -> JsValue {
    let mut message = format!("Log request failed: {error}");
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message.push_str(&format!("\nCaused by: {cause}"));
        source = cause.source();
    }
    JsValue::from_str(&message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::render_chunks_from;

    fn slice_range(full: &[u8], start: usize, end_inclusive: usize) -> (ContentRange, &[u8]) {
        let total = full.len() as u64;
        let complete = start == 0 && end_inclusive + 1 == full.len();
        (
            ContentRange {
                start: start as u64,
                length: total,
                complete,
            },
            &full[start..=end_inclusive],
        )
    }

    fn paginate_backwards(full: &[u8], chunk_size: u64) -> LogData {
        let total = full.len() as u64;
        let tail_start = total.saturating_sub(chunk_size) as usize;
        let (range, bytes) = slice_range(full, tail_start, full.len() - 1);
        let mut data = LogData::from_initial_range(range, bytes);
        while let Some((start, end)) = data.next_previous_range(chunk_size) {
            let (prev_range, prev_bytes) = slice_range(full, start as usize, end as usize);
            data.prepend_range(prev_range, prev_bytes);
        }
        data
    }

    fn parse_all(full: &[u8]) -> Vec<LogLine> {
        let mut parser = LogParser::new(0);
        let mut lines = parser.push_bytes(full);
        lines.extend(parser.finish());
        lines
    }

    #[test]
    fn parses_complete_partial_content_range() {
        let range = parse_content_range(Some("bytes 0-1023/1024"), None, false).unwrap();
        assert_eq!(
            range,
            ContentRange {
                start: 0,
                length: 1024,
                complete: true,
            }
        );
    }

    #[test]
    fn parses_partial_tail_range() {
        let range = parse_content_range(Some("bytes 1000-1999/2000"), None, false).unwrap();
        assert_eq!(
            range,
            ContentRange {
                start: 1000,
                length: 2000,
                complete: false,
            }
        );
    }

    #[test]
    fn falls_back_to_content_length_for_full_ok_response() {
        let range = parse_content_range(None, Some("4096"), true).unwrap();
        assert_eq!(
            range,
            ContentRange {
                start: 0,
                length: 4096,
                complete: true,
            }
        );
    }

    #[test]
    fn rejects_invalid_numeric_components() {
        assert!(parse_content_range(Some("bytes abc-10/20"), None, false).is_err());
        assert!(parse_content_range(Some("bytes 0-xyz/20"), None, false).is_err());
        assert!(parse_content_range(Some("bytes 0-10/*"), None, false).is_err());
    }

    #[test]
    fn stitches_lines_split_across_range_boundaries() {
        let full = b"first line\nsecond boundary line\nthird line\nfourth line\n";
        let data = paginate_backwards(full, 18);

        assert_eq!(data.start, 0);
        assert_eq!(data.elements, parse_all(full));
    }

    #[test]
    fn handles_boundary_aligned_exactly_on_newline() {
        let full = b"line00001\nline00002\nline00003\n";
        let data = paginate_backwards(full, 10);

        assert_eq!(data.start, 0);
        assert_eq!(data.elements, parse_all(full));
    }

    #[test]
    fn handles_crlf_split_across_boundary() {
        let full = b"alpha\r\nbeta\n";
        let data = paginate_backwards(full, 6);

        assert_eq!(data.start, 0);
        assert_eq!(data.elements, parse_all(full));
    }

    #[test]
    fn handles_single_line_spanning_multiple_chunks() {
        let full = b"short\nthis_is_a_very_long_single_line_spanning_many_chunks\ntail";
        let data = paginate_backwards(full, 10);

        assert_eq!(data.start, 0);
        assert_eq!(data.elements, parse_all(full));
    }

    #[test]
    fn handles_complete_single_chunk_file() {
        let full = b"only\ntwo\nlines";
        let data = paginate_backwards(full, 1024);

        assert_eq!(data.start, 0);
        assert_eq!(data.next_previous_range(1024), None);
        assert_eq!(data.elements, parse_all(full));
    }

    #[test]
    fn preserves_unexpanded_view_window_after_prepend() {
        let full = b"first line\nsecond boundary line\nthird line\n";
        let (tail_range, tail_bytes) = slice_range(full, 20, full.len() - 1);
        let mut data = LogData::from_initial_range(tail_range, tail_bytes);
        let view_start = data.start;

        let (prev_start, prev_end) = data.next_previous_range(20).unwrap();
        let (prev_range, prev_bytes) = slice_range(full, prev_start as usize, prev_end as usize);
        data.prepend_range(prev_range, prev_bytes);

        let unexpanded = render_chunks_from(&data.elements, view_start, 80, None, &HashSet::new(), None);
        assert_eq!(unexpanded.len(), 1);
        assert!(!unexpanded[0].html.contains("first line"));
        assert!(!unexpanded[0].html.contains("second boundary line"));
        assert!(unexpanded[0].html.contains("third line"));

        let expanded = render_chunks_from(&data.elements, data.start, 80, Some(1), &HashSet::new(), None);
        assert!(expanded[0].html.contains("first line"));
        assert!(expanded[0].html.contains("second boundary line"));
        assert!(expanded[0].html.contains("third line"));
    }

    #[test]
    fn appends_live_lines_onto_empty_backscroll() {
        let mut data = LogData::empty_backscroll();
        assert_eq!(data.line_number_start, None);
        assert!(data.append_live(vec![LiveLogLine {
            line_id: "1786507993989-41".into(),
            line: "first".into(),
        }]));
        assert_eq!(data.line_number_start, Some(41));
        assert_eq!(data.elements[0].byte_offset, 0);
        assert!(!data.append_live(vec![LiveLogLine {
            line_id: "1786507993989-41".into(),
            line: "duplicate".into(),
        }]));
        assert!(data.append_live(vec![LiveLogLine {
            line_id: "1786507993989-42".into(),
            line: "second".into(),
        }]));
        assert_eq!(data.elements[1].byte_offset, 1);

        let backscroll = LogData::from_backscroll(&[BackscrollLine {
            id: "1786507993989-10".into(),
            line: "seed".into(),
        }]);
        assert_eq!(backscroll.line_number_start, Some(10));
        assert!(backscroll.line_ids.contains("1786507993989-10"));
    }

    #[test]
    fn formats_response_errors_with_body_snippet() {
        assert_eq!(
            format_response_error("Backscroll failed", "EOF", "   "),
            "Backscroll failed: EOF\nResponse body: <empty>",
        );
        assert_eq!(
            format_response_error("Backscroll failed", "missing field", "{\"error\":\"nope\"}"),
            "Backscroll failed: missing field\nResponse body:\n{\"error\":\"nope\"}",
        );
        let huge = "x".repeat(MAX_ERROR_BODY_CHARS + 50);
        let formatted = format_response_error("Backscroll failed", "bad json", &huge);
        assert!(formatted.ends_with('…'));
        assert!(formatted.len() < huge.len());
    }

    #[test]
    fn parses_empty_and_populated_backscroll_bodies() {
        assert!(parse_backscroll_body("").unwrap().is_empty());
        assert!(parse_backscroll_body("   ").unwrap().is_empty());
        assert!(parse_backscroll_body("{}").unwrap().is_empty());
        assert!(parse_backscroll_body("{\"lines\":null}").unwrap().is_empty());
        let lines = parse_backscroll_body(r#"{"lines":[{"id":"1-1","line":"hi"}]}"#).unwrap();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].id, "1-1");
        assert_eq!(lines[0].line, "hi");
        assert!(parse_backscroll_body("not json").is_err());
    }
}
