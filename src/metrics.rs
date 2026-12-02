use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

#[derive(Default)]
pub struct StreamUsage {
    pub output_tokens: u64,
    pub generation_ms: u64,
    pub thinking_ms: u64,
}

impl StreamUsage {
    fn add(&mut self, other: &Self) {
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.generation_ms = self.generation_ms.saturating_add(other.generation_ms);
        self.thinking_ms = self.thinking_ms.saturating_add(other.thinking_ms);
    }
}

fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn from_log(line: &str, ids: &HashSet<&str>) -> Option<(String, StreamUsage)> {
    if !line.contains("qua.end") {
        return None;
    }
    let event: Value = serde_json::from_str(line.get(line.find('{')?..=line.rfind('}')?)?).ok()?;
    let id = event["conversation_request_id"].as_str()?;
    if !ids.contains(id) {
        return None;
    }
    let output_tokens = number(&event["completion_tokens"])?;
    let generation_ms = number(&event["total_cost_ms"])?.saturating_sub(number(&event["ttft_ms"])?);
    let thinking_ms = number(&event["think_total_cost_ms"]).unwrap_or_default();
    (output_tokens > 0 && generation_ms > 0).then(|| {
        (
            id.to_owned(),
            StreamUsage {
                output_tokens,
                generation_ms,
                thinking_ms,
            },
        )
    })
}

fn log_usage(ids: &HashSet<&str>, started: u64) -> HashMap<String, StreamUsage> {
    if ids.is_empty() {
        return HashMap::new();
    }
    let earliest = SystemTime::UNIX_EPOCH + Duration::from_millis(started.saturating_sub(1_000));
    let mut files = Vec::new();
    let mut stack = vec![crate::home().join(".codebuddy/logs")];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "log") {
                let Ok(meta) = entry.metadata() else { continue };
                let Ok(modified) = meta.modified() else {
                    continue;
                };
                if modified >= earliest {
                    files.push((modified, path, meta.len()));
                }
            }
        }
    }
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let mut usage: HashMap<String, StreamUsage> = HashMap::new();
    for (_, path, len) in files.into_iter().take(24) {
        let Ok(mut file) = File::open(path) else {
            continue;
        };
        if file
            .seek(SeekFrom::Start(len.saturating_sub(512 * 1024)))
            .is_err()
        {
            continue;
        }
        let mut tail = Vec::new();
        if file.take(512 * 1024).read_to_end(&mut tail).is_err() {
            continue;
        }
        for (id, sample) in String::from_utf8_lossy(&tail)
            .lines()
            .filter_map(|line| from_log(line, ids))
        {
            usage.entry(id).or_default().add(&sample);
        }
    }
    usage
}

pub fn turn_usage(turn_id: &str) -> Option<StreamUsage> {
    let started = u64::from_str_radix(turn_id.get(..12)?, 16).ok()?;
    log_usage(&HashSet::from([turn_id]), started).remove(turn_id)
}

#[derive(Default)]
struct Turn {
    id: String,
    message_id: String,
    output_id: String,
    input: String,
    reply: String,
    model: String,
    start: u64,
    end: u64,
    credit: Option<f64>,
    usage: StreamUsage,
}

fn session_path(cwd: &str, id: &str) -> Option<PathBuf> {
    if !cwd.starts_with('/')
        || id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let root = crate::home()
        .join(".codebuddy/projects")
        .canonicalize()
        .ok()?;
    let path = Path::new(cwd);
    for cwd in [Some(path.to_owned()), path.canonicalize().ok()]
        .into_iter()
        .flatten()
    {
        let project = cwd.to_str()?.replace('/', "-");
        let file = root
            .join(project.trim_start_matches('-'))
            .join(format!("{id}.jsonl"));
        if let Ok(real) = file.canonicalize() {
            if real.starts_with(&root) && real.is_file() {
                return Some(real);
            }
        }
    }
    None
}

fn read_turns(path: &Path) -> Vec<Turn> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut turns: Vec<Turn> = Vec::new();
    let mut positions = HashMap::new();
    let mut metered_steps = HashSet::new();
    for line in BufReader::new(file.take(32 * 1024 * 1024))
        .lines()
        .map_while(Result::ok)
    {
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let provider = &entry["providerData"];
        let Some(id) = provider["conversationRequestId"].as_str() else {
            continue;
        };
        let timestamp = number(&entry["timestamp"]).unwrap_or_default();
        let contents = entry["content"].as_array().into_iter().flatten();
        if entry["role"] == "user" && entry["type"] == "message" && provider["skipRun"] != true {
            if positions.contains_key(id) {
                continue;
            }
            positions.insert(id.to_owned(), turns.len());
            turns.push(Turn {
                id: id.to_owned(),
                input: contents
                    .filter(|b| b["type"] == "input_text")
                    .find_map(|b| b["text"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
                start: timestamp,
                ..Turn::default()
            });
            continue;
        }
        let Some(&position) = positions.get(id) else {
            continue;
        };
        let turn = &mut turns[position];
        if entry["role"] == "assistant" && entry["type"] == "message" {
            let reply: String = contents
                .filter(|b| b["type"] == "output_text")
                .filter_map(|b| b["text"].as_str())
                .collect();
            if !reply.is_empty() {
                turn.reply = reply;
                turn.message_id = entry["id"].as_str().unwrap_or_default().into();
                turn.output_id = provider["messageId"].as_str().unwrap_or_default().into();
                turn.end = timestamp;
                turn.model = provider["requestModelId"]
                    .as_str()
                    .or_else(|| provider["model"].as_str())
                    .unwrap_or_default()
                    .into();
            }
        } else if entry["type"] != "function_call" {
            continue;
        }
        let raw = &provider["rawUsage"];
        let step = provider["messageId"]
            .as_str()
            .or_else(|| entry["id"].as_str());
        if !raw.is_object()
            || step.is_some_and(|step| !metered_steps.insert((position, step.to_owned())))
        {
            continue;
        }
        if let Some(credit) = raw["credit"].as_f64().filter(|&credit| credit >= 0.0) {
            *turn.credit.get_or_insert(0.0) += credit;
        }
        for call in raw["model_calls"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|call| call["result"] == "success")
        {
            let ms = number(&call["duration_ms"])
                .unwrap_or_default()
                .saturating_sub(number(&call["time_to_first_token_ms"]).unwrap_or(u64::MAX));
            let tokens = number(&call["output_tokens"]).unwrap_or_default();
            if ms > 0 && tokens > 0 {
                turn.usage.add(&StreamUsage {
                    output_tokens: tokens,
                    generation_ms: ms,
                    thinking_ms: 0,
                });
            }
        }
    }
    turns
}

fn matching_turns<'a>(turns: &'a [Turn], requests: &[Value]) -> Vec<Option<&'a Turn>> {
    let mut next = 0;
    requests
        .iter()
        .map(|request| {
            let reply = request["reply"].as_str()?.trim();
            if reply.is_empty() {
                return None;
            }
            let id = request["id"].as_str().filter(|id| !id.is_empty());
            let user = request["user"].as_str().map(str::trim);
            let offset = turns[next..].iter().position(|turn| {
                turn.reply.trim() == reply
                    && match id {
                        Some(id) => id == turn.message_id || id == turn.output_id,
                        None => user.is_some_and(|user| user == turn.input.trim()),
                    }
            })?;
            next += offset + 1;
            Some(&turns[next - 1])
        })
        .collect()
}

pub fn history_metrics(body: &[u8]) -> Option<Value> {
    let request: Value = serde_json::from_slice(body).ok()?;
    let requests = request["turns"].as_array()?;
    let path = session_path(request["cwd"].as_str()?, request["session"].as_str()?)?;
    let turns = read_turns(&path);
    let matches = matching_turns(&turns, requests);
    let ids = matches
        .iter()
        .flatten()
        .map(|turn| turn.id.as_str())
        .collect();
    let start = matches
        .iter()
        .flatten()
        .map(|turn| turn.start)
        .min()
        .unwrap_or_default();
    let logs = log_usage(&ids, start);
    let result: Vec<_> = matches
        .into_iter()
        .map(|entry| {
            entry.map(|turn| {
                let log = logs.get(&turn.id);
                let usage = if turn.usage.generation_ms > 0 {
                    &turn.usage
                } else {
                    log.unwrap_or(&turn.usage)
                };
                json!({
                    "started_at": turn.start,
                    "total_ms": turn.end.saturating_sub(turn.start),
                    "model": turn.model,
                    "credit": turn.credit,
                    "output_tokens": usage.output_tokens,
                    "generation_ms": usage.generation_ms,
                    "thinking_ms": log.map(|usage| usage.thinking_ms).unwrap_or_default()
                })
            })
        })
        .collect();
    Some(json!({ "turns": result }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_requested_log_and_thinking_time() {
        let line = r#"INFO qua.end {"conversation_request_id":"turn","completion_tokens":"50","total_cost_ms":"3044","ttft_ms":"2378","think_total_cost_ms":"234"}"#;
        assert!(from_log(line, &HashSet::from(["other"])).is_none());
        let (_, sample) = from_log(line, &HashSet::from(["turn"])).unwrap();
        assert_eq!(
            (
                sample.output_tokens,
                sample.generation_ms,
                sample.thinking_ms
            ),
            (50, 666, 234)
        );
    }

    #[test]
    fn matches_identical_replies_in_order_and_leaves_unknown_rows_empty() {
        let turn = |id: &str, input: &str| Turn {
            id: id.into(),
            input: input.into(),
            reply: "好".into(),
            ..Turn::default()
        };
        let turns = [turn("first", "测试"), turn("second", "测试")];
        let requests = [
            json!({"user":"测试", "reply":"好"}),
            json!({"user":"其他", "reply":"好"}),
            json!({"user":"测试", "reply":"好"}),
        ];
        let found: Vec<_> = matching_turns(&turns, &requests)
            .into_iter()
            .map(|turn| turn.map(|t| t.id.as_str()))
            .collect();
        assert_eq!(found, [Some("first"), None, Some("second")]);
    }
}
