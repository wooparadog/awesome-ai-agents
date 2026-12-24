use crate::store::{self, Paths};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
const CHUNK: usize = 1024 * 1024;
const MAX_LINE: usize = 16 * 1024 * 1024;
// Each stored record costs the collector many row writes, and subagents make most
// requests, so their usage is combined and sent at most this often per session.
const SUBAGENT_INTERVAL: u64 = 10 * 60 * 1000;
const SUBAGENT_SEEN: usize = 4000;
fn n(v: &Value, k: &str) -> u64 {
    v[k].as_u64().unwrap_or(0)
}

fn pricing_metadata(usage: &Value, response: &Value) -> Value {
    let mut result = json!({});
    for key in ["service_tier", "speed", "inference_geo", "billing_provider"] {
        // Returned billing metadata takes precedence over request preferences.
        let value = usage
            .get(key)
            .filter(|v| v.is_string())
            .or_else(|| response.get(key));
        if let Some(value) = value.filter(|v| v.is_string()) {
            result[key] = value.clone();
        }
    }
    result
}

// Preserve provider IDs and the shell reporter's cumulative ID serialization.
// Content/tool text is never copied into records.
pub fn parse(
    line: &Value,
    agent: &str,
    sid: &str,
    rid: &str,
    model: &mut Value,
    responses: bool,
) -> Option<Value> {
    if agent == "codex" && line["type"] == "turn_context" {
        if line["payload"]["model"].is_string() {
            *model = line["payload"]["model"].clone()
        };
        return None;
    }
    let (provider, id, stream, epoch, kind, record_model, u, counters) = if agent == "claude"
        && line["type"] == "assistant"
        && line["message"]["usage"].is_object()
    {
        let m = &line["message"];
        let id = m["id"].as_str()?;
        let u = &m["usage"];
        let id = format!("{id}|{}", line["requestId"].as_str().unwrap_or(""));
        (
            "anthropic",
            id.clone(),
            id,
            "0",
            "delta",
            m["model"].clone(),
            u,
            json!({"input":n(u,"input_tokens"),"output":n(u,"output_tokens"),"cache_read":n(u,"cache_read_input_tokens"),"cache_write_5m":u["cache_creation"]["ephemeral_5m_input_tokens"].as_u64().unwrap_or(n(u,"cache_creation_input_tokens").saturating_sub(n(&u["cache_creation"],"ephemeral_1h_input_tokens"))),"cache_write_1h":n(&u["cache_creation"],"ephemeral_1h_input_tokens")}),
        )
    } else if agent == "codex"
        && line["type"] == "token_usage_record"
        && line["payload"]["usage"].is_object()
    {
        let p = &line["payload"];
        let u = &p["usage"];
        let id = p["response_id"].as_str()?.to_owned();
        let cached = u["cached_input_tokens"]
            .as_u64()
            .unwrap_or(n(&u["input_tokens_details"], "cached_tokens"));
        let written = u["cache_write_input_tokens"]
            .as_u64()
            .unwrap_or(n(&u["input_tokens_details"], "cache_write_tokens"));
        (
            "openai",
            id,
            p["thread_id"].as_str().unwrap_or(sid).to_owned(),
            "responses-v1",
            "delta",
            p.get("model")
                .filter(|m| m.is_string())
                .unwrap_or(model)
                .clone(),
            u,
            json!({"input":n(u,"input_tokens").saturating_sub(cached).saturating_sub(written),"output":n(u,"output_tokens"),"cache_read":cached,"cache_write_5m":written,"cache_write_1h":0}),
        )
    } else if agent == "codex"
        && !responses
        && line["type"] == "event_msg"
        && line["payload"]["type"] == "token_count"
        && line["payload"]["info"]["total_token_usage"].is_object()
    {
        let u = &line["payload"]["info"]["total_token_usage"];
        let id = format!("{sid}|{}|{}", line["timestamp"].as_str()?, u);
        (
            "openai",
            id,
            sid.to_owned(),
            "0",
            "cumulative",
            model.clone(),
            u,
            json!({"input":n(u,"input_tokens"),"output":n(u,"output_tokens"),"cache_read":n(u,"cached_input_tokens"),"cache_write_5m":0,"cache_write_1h":0}),
        )
    } else {
        return None;
    };
    if record_model == "<synthetic>" || line["timestamp"].is_null() {
        return None;
    }
    let mut record = json!({"agent":agent,"provider":provider,"run_id":rid,"native_record_id":id,"stream_id":stream,"counter_epoch":epoch,"model":record_model,"occurred_at":line["timestamp"],"measurement_kind":kind,"counters":counters});
    if kind == "delta" {
        let metadata = pricing_metadata(
            u,
            if agent == "claude" {
                &line["message"]
            } else {
                &line["payload"]
            },
        );
        if metadata.as_object().is_some_and(|m| !m.is_empty()) {
            record["pricing"] = metadata;
        }
    }
    Some(record)
}
fn codex_directories() -> Vec<PathBuf> {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".codex")
        });
    vec![home.join("archived_sessions"), home.join("sessions")]
}
/// Codex subagents write their own transcripts, which name the session they belong to.
#[derive(Default)]
pub struct CodexSubagents {
    known: HashMap<PathBuf, Option<(String, String)>>,
}
impl CodexSubagents {
    /// Reads the first line of transcripts that are new since the last call.
    pub fn refresh(&mut self, horizon: u64) {
        let mut dirs = codex_directories();
        while let Some(dir) = dirs.pop() {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let path = entry.path();
                if kind.is_dir() {
                    dirs.push(path);
                } else if kind.is_file()
                    && path.extension().is_some_and(|e| e == "jsonl")
                    && !self.known.contains_key(&path)
                    && entry.metadata().is_ok_and(|m| {
                        m.modified()
                            .ok()
                            .and_then(|t| t.elapsed().ok())
                            .is_none_or(|age| age.as_millis() as u64 <= horizon)
                    })
                    && let Some(owner) = subagent_owner(&path)
                {
                    self.known.insert(path, owner);
                }
            }
        }
    }
    /// Thread IDs and transcripts of a session's subagents, at any depth.
    pub fn of(&self, session: &str) -> Vec<(String, PathBuf)> {
        self.known
            .iter()
            .filter_map(|(path, owner)| {
                let (thread, root) = owner.as_ref()?;
                (root == session).then(|| (thread.clone(), path.clone()))
            })
            .collect()
    }
}
/// None while the first line is incomplete; Some(None) for an ordinary session.
fn subagent_owner(path: &Path) -> Option<Option<(String, String)>> {
    let mut line = Vec::new();
    BufReader::new(File::open(path).ok()?)
        .take(CHUNK as u64)
        .read_until(b'\n', &mut line)
        .ok()?;
    if line.last() != Some(&b'\n') && line.len() < CHUNK {
        return None;
    }
    let meta = serde_json::from_slice::<Value>(&line).unwrap_or_default();
    let meta = &meta["payload"];
    Some((|| {
        meta["source"]["subagent"].as_object()?;
        let thread = meta["id"].as_str()?;
        let root = meta["session_id"].as_str().filter(|root| *root != thread)?;
        Some((thread.to_owned(), root.to_owned()))
    })())
}
pub fn discover(sid: &str) -> Option<PathBuf> {
    let mut dirs = codex_directories();
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                dirs.push(entry.path())
            } else if kind.is_file()
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|s| s.ends_with(".jsonl") && s.contains(sid))
            {
                return Some(entry.path());
            }
        }
    }
    None
}
/// Read at most 1 MiB per run per pass. Partial lines stay unconsumed; an
/// exceptionally long line uses bounded reads up to the legacy 16 MiB limit.
/// Outbox writes reach disk before cursor advancement, so crashes only replay IDs.
pub fn collect(paths: &Paths, run: &Value, path: &Path) -> Result<(bool, bool)> {
    let rid = run["run_id"].as_str().unwrap_or("");
    let sid = run["native_session_id"].as_str().unwrap_or("");
    let agent = run["agent"].as_str().unwrap_or("");
    let key = store::hash(&format!("{rid}\n{}", path.display()));
    let cursor_path = paths.state.join("cursors").join(format!("{key}.json"));
    let mut cursor = if cursor_path.exists() {
        store::read(&cursor_path)?
    } else {
        json!({"offset":0,"model":null})
    };
    let closed = run["closed"].as_bool().unwrap_or(false);
    if closed && cursor["finalized"] == true && cursor["version"].as_u64().unwrap_or(0) >= 3 {
        return Ok((true, false));
    }
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let inode = format!("{}:{}", meta.dev(), meta.ino());
    let size = meta.len();
    let mut offset = cursor["offset"].as_u64().unwrap_or(0);
    if size < offset
        || cursor["inode"].as_str() != Some(&inode)
        || cursor["version"].as_u64().unwrap_or(0) < 3
    {
        offset = 0;
        cursor = json!({"model":null,"mode":"cumulative"});
    }
    if size <= offset {
        if closed {
            cursor["finalized"] = json!(true);
            store::write(&cursor_path, &cursor)?
        }
        return Ok((true, false));
    }
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::with_capacity(CHUNK);
    (&mut file).take(CHUNK as u64).read_to_end(&mut bytes)?;
    while !bytes.contains(&b'\n') && bytes.len() < MAX_LINE && offset + (bytes.len() as u64) < size
    {
        (&mut file).take(CHUNK as u64).read_to_end(&mut bytes)?;
    }
    let Some(last) = bytes.iter().rposition(|&b| b == b'\n') else {
        if bytes.len() >= MAX_LINE {
            store::atomic(&paths.state.join(format!("dropped.oversized-{key}")), b"")?;
            cursor["offset"] = json!(offset + bytes.len() as u64);
            cursor["inode"] = json!(inode);
            cursor["discard"] = json!(true);
            cursor["version"] = json!(3);
            store::write(&cursor_path, &cursor)?;
        }
        return Ok((
            false,
            bytes.len() >= MAX_LINE && offset + (bytes.len() as u64) < size,
        ));
    };
    let more = offset + (bytes.len() as u64) < size;
    let consumed = last + 1;
    bytes.truncate(consumed);
    let mut lines = bytes.split(|&b| b == b'\n').filter(|s| !s.is_empty());
    if cursor["discard"] == true {
        lines.next();
    }
    // Two passes avoid retaining parsed transcript text. Matching the legacy
    // adapter suppresses cumulative counters in chunks with exact responses.
    let responses = cursor["mode"] == "responses"
        || lines.clone().any(|raw| {
            serde_json::from_slice::<Value>(raw).is_ok_and(|v| {
                v["type"] == "token_usage_record" && v["payload"]["response_id"].is_string()
            })
        });
    let mut model = cursor["model"].clone();
    if model == "" {
        model = Value::Null
    }
    let mut records = Vec::new();
    let mut record_bytes = 0;
    for raw in lines {
        match serde_json::from_slice::<Value>(raw) {
            Ok(line) => {
                if let Some(record) = parse(&line, agent, sid, rid, &mut model, responses) {
                    let len = serde_json::to_vec(&record)?.len();
                    if len > 200_000 {
                        store::atomic(&paths.state.join(format!("dropped.invalid-{key}")), b"")?;
                        continue;
                    }
                    if records.len() == 64 || record_bytes + len > 200_000 {
                        queue(paths, &records)?;
                        records.clear();
                        record_bytes = 0;
                    }
                    // Claude content blocks repeat message usage with a new timestamp.
                    let mut comparison = record.clone();
                    comparison.as_object_mut().unwrap().remove("occurred_at");
                    let duplicate = agent == "claude"
                        && records.iter().any(|r: &Value| {
                            let mut r = r.clone();
                            r.as_object_mut().unwrap().remove("occurred_at");
                            r == comparison
                        });
                    if !duplicate {
                        record_bytes += len;
                        records.push(record)
                    }
                }
            }
            Err(_) => store::atomic(&paths.state.join(format!("dropped.invalid-{key}")), b"")?,
        }
    }
    queue(paths, &records)?;
    let offset = offset + consumed as u64;
    store::write(
        &cursor_path,
        &json!({"offset":offset,"model":model,"inode":inode,"mode":if responses{"responses"}else{"cumulative"},"version":3,"finalized":closed && offset>=size,"discard":false}),
    )?;
    Ok((offset >= size, more))
}
fn queue(paths: &Paths, records: &[Value]) -> Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    let (path, value) = outbox(paths, records);
    store::write(&path, &value)
}
fn outbox(paths: &Paths, records: &[Value]) -> (PathBuf, Value) {
    let value = json!({"kind":"usage","records":records});
    let name = format!("usage-{}.json", store::hash(&value.to_string()));
    (paths.state.join("outbox").join(name), value)
}
fn subagent_files(dir: &Path, depth: u8, found: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if kind.is_dir() && depth > 0 {
            subagent_files(&entry.path(), depth - 1, found);
        } else if kind.is_file() && name.starts_with("agent-") && name.ends_with(".jsonl") {
            found.push(entry.path());
        }
    }
}
/// Complete lines after `offset`, at most `limit` bytes unless one line is longer, and
/// whether the file goes on beyond what was read.
fn complete_lines(path: &Path, offset: u64, limit: usize) -> Result<(Vec<u8>, bool)> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    loop {
        let read = (&mut file).take(limit as u64).read_to_end(&mut bytes)?;
        if let Some(last) = bytes.iter().rposition(|&b| b == b'\n') {
            bytes.truncate(last + 1);
            return Ok((bytes, read == limit));
        }
        if read < limit {
            bytes.clear(); // The agent is still writing this line.
            return Ok((bytes, false));
        }
        if bytes.len() >= MAX_LINE {
            return Ok((bytes, true)); // Skipped as an invalid record.
        }
    }
}
/// Claude writes each subagent to its own transcript beside the session's. Combine
/// their requests by hour, model, billing metadata and prompt size. The combined
/// records have no provider ID, so progress is kept per session rather than per run
/// and is saved in the same transaction as the records it produced.
/// Returns whether more input is ready, and whether everything has been sent.
pub fn collect_subagents(paths: &Paths, run: &Value, transcript: &Path) -> Result<(bool, bool)> {
    let dir = transcript.with_extension("").join("subagents");
    let mut files = Vec::new();
    subagent_files(&dir, 3, &mut files);
    if files.is_empty() {
        return Ok((false, true));
    }
    files.sort();
    let rid = run["run_id"].as_str().unwrap_or("");
    let session = transcript.file_stem().unwrap_or_default().to_string_lossy();
    let key = store::hash(&format!("subagents\n{}", dir.display()));
    let state_path = paths.state.join("cursors").join(format!("{key}.json"));
    let mut state = if state_path.exists() {
        store::read(&state_path)?
    } else {
        json!({"version":1,"files":{},"seen":[],"groups":{},"since":null})
    };
    let mut order: Vec<String> = serde_json::from_value(state["seen"].take())?;
    let mut seen: HashSet<String> = order.iter().cloned().collect();
    let (mut budget, mut more, mut changed) = (CHUNK, false, false);
    for path in &files {
        let name = path.strip_prefix(&dir)?.to_string_lossy().into_owned();
        let Ok(size) = fs::metadata(path).map(|m| m.len()) else {
            continue;
        };
        let offset = state["files"][&name].as_u64().unwrap_or(0);
        if size == offset {
            continue;
        }
        if size < offset {
            // Reading a rewritten file again would count its requests twice.
            state["files"][&name] = json!(size);
            changed = true;
            continue;
        }
        if budget == 0 {
            more = true;
            break;
        }
        let (bytes, unread) = complete_lines(path, offset, budget)?;
        more |= unread;
        if bytes.is_empty() {
            continue;
        }
        budget = budget.saturating_sub(bytes.len());
        let offset = offset + bytes.len() as u64;
        state["files"][&name] = json!(offset);
        changed = true;
        for raw in bytes.split(|&b| b == b'\n').filter(|s| !s.is_empty()) {
            let Ok(line) = serde_json::from_slice::<Value>(raw) else {
                store::atomic(&paths.state.join(format!("dropped.invalid-{key}")), b"")?;
                continue;
            };
            // A forked session copies the original's files, which are counted there.
            if line["sessionId"].as_str().is_some_and(|id| id != session) {
                continue;
            }
            let Some(record) = parse(&line, "claude", &session, rid, &mut Value::Null, false)
            else {
                continue;
            };
            // Content blocks repeat a message; forked subagents copy earlier ones.
            let id =
                store::hash(record["native_record_id"].as_str().unwrap_or(""))[..16].to_owned();
            if !seen.insert(id.clone()) {
                continue;
            }
            order.push(id);
            add_to_group(&mut state["groups"], &record);
            if state["since"].is_null() {
                state["since"] = json!(store::now());
            }
        }
    }
    let due = state["since"]
        .as_u64()
        .is_some_and(|since| store::now().saturating_sub(since) >= SUBAGENT_INTERVAL);
    let mut writes = Vec::new();
    if due || (run["closed"] == true && !more && !state["since"].is_null()) {
        let groups = std::mem::replace(&mut state["groups"], json!({}));
        let records: Vec<Value> = groups
            .as_object()
            .into_iter()
            .flat_map(|groups| groups.values())
            .map(|group| {
                let mut record = group.clone();
                record["run_id"] = json!(rid);
                record["native_record_id"] = json!(format!("subagents|{}", store::id()));
                record["stream_id"] = json!(format!("subagents|{session}"));
                record["counter_epoch"] = json!("subagents-v1");
                record
            })
            .collect();
        for batch in records.chunks(64) {
            writes.push(outbox(paths, batch));
        }
        state["since"] = Value::Null;
        changed = true;
    }
    let settled = !more && state["since"].is_null();
    if changed {
        order.drain(..order.len().saturating_sub(SUBAGENT_SEEN));
        state["seen"] = json!(order);
        if writes.is_empty() {
            store::write(&state_path, &state)?;
        } else {
            writes.push((state_path, state));
            paths.transaction(writes, None)?;
        }
    }
    Ok((more, settled))
}
fn add_to_group(groups: &mut Value, record: &Value) {
    let counters = &record["counters"];
    let prompt: u64 = ["input", "cache_read", "cache_write_5m", "cache_write_1h"]
        .iter()
        .map(|k| n(counters, k))
        .sum();
    // Claude's prompt-length prices change above 100,000 or 200,000 tokens.
    let size = (prompt > 100_000) as u8 + (prompt > 200_000) as u8;
    let time = record["occurred_at"].as_str().unwrap_or("");
    let hour = time.get(..13).unwrap_or(time);
    let key = format!("{hour}|{}|{}|{size}", record["model"], record["pricing"]);
    let group = &mut groups[&key];
    if group.is_null() {
        *group = record.clone();
        group["pricing"]["prompt_tokens"] = json!(prompt);
        return;
    }
    for (metric, value) in counters.as_object().into_iter().flatten() {
        group["counters"][metric] =
            json!(n(&group["counters"], metric) + value.as_u64().unwrap_or(0));
    }
    group["pricing"]["prompt_tokens"] = json!(n(&group["pricing"], "prompt_tokens").max(prompt));
    if group["occurred_at"].as_str().unwrap_or("") < time {
        group["occurred_at"] = json!(time);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn response_billing_metadata_and_nested_cache_counters_are_preserved() {
        let line = json!({"type":"token_usage_record","timestamp":"2026-09-11T00:00:00Z",
            "payload":{"response_id":"r","model":"gpt-5.6-sol","service_tier":"fast",
                "usage":{"input_tokens":300000,"output_tokens":1000,
                    "input_tokens_details":{"cached_tokens":200000,"cache_write_tokens":10000}},
                "content":"PRIVATE"}});
        let record = parse(&line, "codex", "s", "run", &mut json!("gpt-5"), false).unwrap();
        assert_eq!(record["model"], "gpt-5.6-sol");
        assert_eq!(
            record["counters"],
            json!({"input":90000,"cache_read":200000,"cache_write_5m":10000,"cache_write_1h":0,"output":1000})
        );
        assert_eq!(record["pricing"], json!({"service_tier":"fast"}));
        assert!(!record.to_string().contains("PRIVATE"));
    }
    #[test]
    fn claude_cache_fallback_does_not_count_hour_writes_twice() {
        let line = json!({"type":"assistant","timestamp":"2026-09-11T00:00:00Z",
            "message":{"id":"msg","model":"claude-opus-5","usage":{
                "input_tokens":10,"output_tokens":20,"cache_creation_input_tokens":100,
                "cache_creation":{"ephemeral_1h_input_tokens":60},
                "service_tier":"standard","speed":"fast","inference_geo":"us"}}});
        let record = parse(&line, "claude", "s", "r", &mut Value::Null, false).unwrap();
        assert_eq!(record["counters"]["cache_write_5m"], 40);
        assert_eq!(record["counters"]["cache_write_1h"], 60);
        assert_eq!(
            record["pricing"],
            json!({"service_tier":"standard","speed":"fast","inference_geo":"us"})
        );
    }
    #[test]
    fn cumulative_identity_preserves_transcript_key_order() {
        let line:Value=serde_json::from_str(r#"{"type":"event_msg","timestamp":"2026-09-10T00:00:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"output_tokens":5,"input_tokens":100,"cached_input_tokens":20}}}}"#).unwrap();
        let record = parse(&line, "codex", "session", "run", &mut json!("model"), false).unwrap();
        assert_eq!(
            record["native_record_id"],
            "session|2026-09-10T00:00:00Z|{\"output_tokens\":5,\"input_tokens\":100,\"cached_input_tokens\":20}"
        );
        assert!(parse(&line, "codex", "session", "run", &mut Value::Null, true).is_none());
    }
    #[test]
    fn malformed_and_oversized_lines_do_not_stall_following_usage() {
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config: temp.path().join("config"),
            state: temp.path().join("state"),
        };
        paths.prepare().unwrap();
        let path = temp.path().join("transcript");
        let mut bytes = vec![b'x'; MAX_LINE + 30];
        bytes.extend_from_slice(b"\ninvalid-json\n");
        let line = json!({"type":"assistant","timestamp":"2026-09-10T00:00:00Z","message":{"id":"good","model":"claude","usage":{"input_tokens":5}}});
        bytes.extend_from_slice(line.to_string().as_bytes());
        bytes.push(b'\n');
        fs::write(&path, bytes).unwrap();
        let run = json!({"run_id":"run","native_session_id":"session","agent":"claude"});
        assert_eq!(collect(&paths, &run, &path).unwrap(), (false, true));
        assert_eq!(collect(&paths, &run, &path).unwrap(), (true, false));
        let queued = store::files(&paths.state.join("outbox")).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(
            store::read(&queued[0]).unwrap()["records"][0]["native_record_id"],
            "good|"
        );
        assert_eq!(
            fs::read_dir(&paths.state)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("dropped."))
                .count(),
            2
        );
    }
    fn message(id: &str, time: &str, model: &str, cache_read: u64) -> String {
        json!({"type":"assistant","sessionId":"session","timestamp":time,"requestId":"r",
            "message":{"id":id,"model":model,"content":"PRIVATE","usage":{
                "input_tokens":1,"output_tokens":10,"cache_read_input_tokens":cache_read,
                "service_tier":"standard"}}})
        .to_string()
            + "\n"
    }
    fn outbox_records(paths: &Paths) -> Vec<Value> {
        store::files(&paths.state.join("outbox"))
            .unwrap()
            .iter()
            .flat_map(|p| {
                store::read(p).unwrap()["records"]
                    .as_array()
                    .unwrap()
                    .clone()
            })
            .collect()
    }
    #[test]
    fn subagent_requests_are_combined_once_without_mixing_prices() {
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config: temp.path().join("config"),
            state: temp.path().join("state"),
        };
        paths.prepare().unwrap();
        let transcript = temp.path().join("session.jsonl");
        let dir = temp.path().join("session/subagents");
        fs::create_dir_all(dir.join("workflows/wf_1")).unwrap();
        let first = message("a", "2026-12-24T08:10:00Z", "opus", 10);
        let copied = first
            .replace("\"session\"", "\"original\"")
            .replace("\"a\"", "\"z\"");
        fs::write(
            dir.join("agent-1.jsonl"),
            [
                first.as_str(),
                // Another content block of the same message.
                &message("a", "2026-12-24T08:10:01Z", "opus", 10),
                &message("b", "2026-12-24T08:50:00Z", "opus", 20),
                &message("c", "2026-12-24T09:00:00Z", "opus", 30),
                &message("d", "2026-12-24T08:20:00Z", "opus", 100_000),
                &copied,
            ]
            .concat(),
        )
        .unwrap();
        // A forked subagent starts with a copy of an earlier message.
        fs::write(
            dir.join("workflows/wf_1/agent-2.jsonl"),
            first.clone() + &message("e", "2026-12-24T08:30:00Z", "haiku", 5),
        )
        .unwrap();
        fs::write(
            dir.join("notes.jsonl"),
            message("f", "2026-12-24T08:30:00Z", "x", 1),
        )
        .unwrap();
        let mut run = json!({"run_id":"run","agent":"claude","closed":false});
        // Recent usage waits, so that it can be combined.
        assert_eq!(
            collect_subagents(&paths, &run, &transcript).unwrap(),
            (false, false)
        );
        assert!(outbox_records(&paths).is_empty());
        run["closed"] = json!(true);
        assert_eq!(
            collect_subagents(&paths, &run, &transcript).unwrap(),
            (false, true)
        );
        let mut found: Vec<_> = outbox_records(&paths)
            .iter()
            .map(|r| {
                (
                    r["model"].as_str().unwrap().to_owned(),
                    r["occurred_at"].as_str().unwrap().to_owned(),
                    n(&r["counters"], "output"),
                    n(&r["counters"], "cache_read"),
                    n(&r["pricing"], "prompt_tokens"),
                )
            })
            .collect();
        found.sort();
        let expected = |model: &str, time: &str, output, read, prompt| {
            (model.to_owned(), time.to_owned(), output, read, prompt)
        };
        assert_eq!(
            found,
            [
                expected("haiku", "2026-12-24T08:30:00Z", 10, 5, 6),
                expected("opus", "2026-12-24T08:20:00Z", 10, 100_000, 100_001),
                expected("opus", "2026-12-24T08:50:00Z", 20, 30, 21),
                expected("opus", "2026-12-24T09:00:00Z", 10, 30, 31),
            ]
        );
        assert!(
            !json!(outbox_records(&paths))
                .to_string()
                .contains("PRIVATE")
        );
        // Another run of the same session sends only what is new.
        let resumed = json!({"run_id":"resumed","agent":"claude","closed":true});
        assert_eq!(
            collect_subagents(&paths, &resumed, &transcript).unwrap(),
            (false, true)
        );
        assert_eq!(outbox_records(&paths).len(), 4);
        let mut bytes = fs::read(dir.join("agent-1.jsonl")).unwrap();
        bytes.extend(message("g", "2026-12-24T10:00:00Z", "opus", 1).bytes());
        bytes.extend(b"{\"partial\":");
        fs::write(dir.join("agent-1.jsonl"), bytes).unwrap();
        collect_subagents(&paths, &resumed, &transcript).unwrap();
        let records = outbox_records(&paths);
        assert_eq!(records.len(), 5);
        assert_eq!(
            records.iter().filter(|r| r["run_id"] == "resumed").count(),
            1
        );
    }
    #[test]
    fn long_subagent_transcripts_are_read_to_the_end_before_a_run_is_settled() {
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config: temp.path().join("config"),
            state: temp.path().join("state"),
        };
        paths.prepare().unwrap();
        let transcript = temp.path().join("session.jsonl");
        let dir = temp.path().join("session/subagents");
        fs::create_dir_all(&dir).unwrap();
        let padding = "x".repeat(CHUNK / 3);
        for file in 0..3 {
            let text: String = (0..8)
                .map(|i| {
                    message(&format!("{file}-{i}"), "2026-12-24T08:00:00Z", "opus", 1)
                        + &json!({"type":"user","text":padding}).to_string()
                        + "\n"
                })
                .collect();
            fs::write(dir.join(format!("agent-{file}.jsonl")), text).unwrap();
        }
        let run = json!({"run_id":"run","agent":"claude","closed":true});
        let mut passes = 1;
        loop {
            let (more, settled) = collect_subagents(&paths, &run, &transcript).unwrap();
            assert_ne!(more, settled);
            if settled {
                break;
            }
            passes += 1;
            assert!(passes < 50);
        }
        let output: u64 = outbox_records(&paths)
            .iter()
            .map(|r| n(&r["counters"], "output"))
            .sum();
        assert_eq!(output, 24 * 10);
    }
}
