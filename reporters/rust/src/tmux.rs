//! Marks the tmux pane an agent runs in, so a status line can show which window
//! needs the user. The marks are entirely local and separate from reporting, and
//! every failure leaves the agent unaffected. `Panes` only looks up where an agent
//! runs; its session and window are reported with presence.
use crate::{
    claude, hooks,
    store::{self, Paths},
};
use anyhow::{Context, Result, bail};
use rustix::fs::inotify;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read},
    os::{
        fd::OwnedFd,
        unix::fs::{DirBuilderExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};
use tokio::io::unix::AsyncFd;

const OPTION: &str = "@ai_agent";
const PERMISSION: &str = "permission";
const FINISHED: &str = "finished";
// Together these stay well inside the shortest hook timeout (3 seconds).
const LOCK_WAIT: Duration = Duration::from_millis(500);
const TMUX_WAIT: Duration = Duration::from_millis(800);
const MAX_PENDING: usize = 64;
// Claude runs the hook a moment before its status says that it is waiting.
const STATUS_LAG: u64 = 2000;
// Fallback for a change that nothing announced.
const CHECK: Duration = Duration::from_secs(60);

/// One unanswered permission request.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Request {
    session: String,
    /// The Claude subagent or Codex turn that asked; empty for Claude's main thread.
    scope: String,
    /// Digest of the tool call. The call itself is never stored.
    call: String,
    /// When Claude asked, and the file where it keeps its own status. No hook
    /// reports an approval, or a prompt that closed because its subagent stopped.
    #[serde(default)]
    at: u64,
    #[serde(default)]
    status: PathBuf,
}
impl Request {
    /// Whether Claude itself says that it no longer waits for the user. Unknown
    /// or missing status leaves the request to the hooks.
    fn answered(&self, fingerprint: &str) -> bool {
        if self.status.as_os_str().is_empty() || store::now() < self.at + STATUS_LAG {
            return false;
        }
        let Ok(status) = store::read(&self.status) else {
            return false;
        };
        // A process ID can be reused, so its start time has to match as well.
        let process = format!(":{}:{}", status["pid"], text(&status, "procStart"));
        let status = text(&status, "status");
        fingerprint.ends_with(&process) && !status.is_empty() && status != "waiting"
    }
}
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
struct Agent {
    pending: Vec<Request>,
    /// The session whose turn ended and which now waits for a prompt.
    finished: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
struct Pane {
    socket: String,
    pane: String,
    /// The option value tmux last accepted.
    shown: String,
    /// Keyed by process fingerprint: agents can be nested within one pane.
    agents: BTreeMap<String, Agent>,
}
#[derive(Debug, PartialEq)]
struct Signal {
    claude: bool,
    event: String,
    session: String,
    subagent: String,
    scope: String,
    call: String,
    source: String,
    status: PathBuf,
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload[key].as_str().unwrap_or("")
}
// A request and its completion carry the same call but not the same metadata:
// Codex adds a description and sandbox request only when it asks.
fn call(payload: &Value) -> String {
    let input = &payload["tool_input"];
    let input = if input["command"].is_string() {
        input["command"].to_string()
    } else if let Some(fields) = input.as_object() {
        let fields: BTreeMap<_, _> = fields
            .iter()
            .filter(|(key, _)| !["description", "sandbox_permissions"].contains(&key.as_str()))
            .collect();
        serde_json::to_string(&fields).unwrap_or_default()
    } else {
        input.to_string()
    };
    store::hash(&format!("{}\n{input}", text(payload, "tool_name")))
}
impl Signal {
    fn new(agent: &str, event: &str, payload: &Value) -> Result<Self> {
        let session = text(payload, "session_id");
        if !["claude", "codex"].contains(&agent) || session.is_empty() || session.len() > 200 {
            bail!("unsupported hook")
        }
        let claude = agent == "claude";
        let subagent = text(payload, "agent_id");
        Ok(Self {
            claude,
            event: event.to_owned(),
            session: session.to_owned(),
            subagent: subagent.to_owned(),
            scope: if claude || !subagent.is_empty() {
                subagent.to_owned()
            } else {
                text(payload, "turn_id").to_owned()
            },
            call: if ["PermissionRequest", "PostToolUse"].contains(&event) {
                call(payload)
            } else {
                String::new()
            },
            source: text(payload, "source").to_owned(),
            status: PathBuf::new(),
        })
    }
}
impl Agent {
    fn clear_scope(&mut self, signal: &Signal) {
        self.pending
            .retain(|r| r.session != signal.session || r.scope != signal.scope);
    }
    fn clear_session(&mut self, signal: &Signal) {
        self.pending.retain(|r| r.session != signal.session);
    }
    fn apply(&mut self, signal: &Signal) {
        match signal.event.as_str() {
            "PermissionRequest" => {
                if self.pending.len() < MAX_PENDING {
                    self.pending.push(Request {
                        session: signal.session.clone(),
                        scope: signal.scope.clone(),
                        call: signal.call.clone(),
                        at: store::now(),
                        status: signal.status.clone(),
                    })
                }
            }
            // An approved call completed. Others may still be waiting.
            "PostToolUse" => {
                if let Some(found) = self.pending.iter().position(|r| {
                    r.session == signal.session && r.scope == signal.scope && r.call == signal.call
                }) {
                    self.pending.remove(found);
                }
            }
            // Every call of this Claude thread is settled, including refusals
            // that let it continue and answers that changed the tool input.
            "PostToolBatch" | "SubagentStop" => self.clear_scope(signal),
            // Claude's main thread can stop, be interrupted, or be prompted while
            // a background subagent still waits for permission.
            "UserPromptSubmit" | "Interrupt" => {
                if signal.claude {
                    self.clear_scope(signal)
                } else {
                    self.clear_session(signal)
                }
                if signal.subagent.is_empty() {
                    self.finished = None
                }
            }
            "Stop" | "StopFailure" => {
                self.clear_scope(signal);
                if signal.subagent.is_empty() {
                    self.finished = Some(signal.session.clone())
                }
            }
            // Compaction restarts the context, not the conversation.
            "SessionStart" if signal.source != "compact" => {
                self.clear_session(signal);
                self.finished = None
            }
            "SessionEnd" => {
                self.clear_session(signal);
                if self.finished.as_ref() == Some(&signal.session) {
                    self.finished = None
                }
            }
            _ => {}
        }
    }
}
impl Pane {
    fn value(&self) -> &'static str {
        if self.agents.values().any(|a| !a.pending.is_empty()) {
            PERMISSION
        } else if self.agents.values().any(|a| a.finished.is_some()) {
            FINISHED
        } else {
            ""
        }
    }
    /// Open requests that Claude's status can settle.
    fn watched(&self) -> impl Iterator<Item = &Request> {
        self.agents
            .values()
            .flat_map(|a| &a.pending)
            .filter(|r| !r.status.as_os_str().is_empty())
    }
    fn settle(&mut self) {
        for (print, agent) in &mut self.agents {
            agent.pending.retain(|r| !r.answered(print));
        }
    }
    fn prune(&mut self) {
        self.agents
            .retain(|print, agent| *agent != Agent::default() && running(print));
    }
    /// Shows the current value, then saves the state or removes it once empty.
    fn publish(&mut self, path: &Path) -> Result<()> {
        let value = self.value();
        if value != self.shown {
            let args: &[&str] = if value.is_empty() {
                &["set-option", "-pu", "-t", &self.pane, OPTION]
            } else {
                &["set-option", "-p", "-t", &self.pane, OPTION, value]
            };
            match tmux(&self.socket, args) {
                Ok(Some(_)) => value.clone_into(&mut self.shown),
                // The pane or its server is gone, and the option with it.
                Ok(None) => return store::remove(path),
                // tmux did not answer; the daemon retries from the saved state.
                Err(_) => {}
            }
        }
        if self.agents.is_empty() && self.shown.is_empty() {
            store::remove(path)
        } else {
            store::write(path, &serde_json::to_value(&*self)?)
        }
    }
}
fn running(fingerprint: &str) -> bool {
    fingerprint
        .split(':')
        .nth(1)
        .and_then(|pid| pid.parse().ok())
        .and_then(hooks::process)
        .is_some_and(|(current, _)| current == fingerprint)
}
/// Output of a tmux command, None if tmux refused it, or an error without an answer.
fn tmux(socket: &str, args: &[&str]) -> Result<Option<String>> {
    let mut child = Command::new("tmux")
        // Without -u, tmux replaces other characters than ASCII if the daemon's
        // locale is not UTF-8.
        .args(["-u", "-S", socket])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + TMUX_WAIT;
    loop {
        if let Some(status) = child.try_wait()? {
            let mut output = String::new();
            if let Some(mut stdout) = child.stdout.take() {
                stdout.read_to_string(&mut output)?;
            }
            return Ok(status.success().then(|| output.trim().to_owned()));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("tmux did not answer")
        }
        sleep(Duration::from_millis(2));
    }
}
fn directory(paths: &Paths) -> PathBuf {
    paths.state.join("tmux")
}
fn lock(dir: &Path, wait: Duration) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join("lock"))?;
    let deadline = Instant::now() + wait;
    while file.try_lock().is_err() {
        if Instant::now() >= deadline {
            bail!("tmux state is busy")
        }
        sleep(Duration::from_millis(5));
    }
    Ok(file)
}
// A hook inherits TMUX_PANE from whatever started its agent. For an agent hosted
// by a shared background server that is an unrelated pane, so require the pane's
// own process among the ancestors of the agent.
fn owns(socket: &str, pane: &str, agent: u64) -> bool {
    let Ok(Some(root)) = tmux(
        socket,
        &["display-message", "-p", "-t", pane, "#{pane_pid}"],
    ) else {
        return false;
    };
    root.parse().is_ok_and(|root| descends(agent, root))
}
fn descends(agent: u64, root: u64) -> bool {
    let mut pid = agent;
    for _ in 0..32 {
        if pid == root {
            return true;
        }
        match hooks::process(pid) {
            Some((_, parent)) if parent > 1 => pid = parent,
            _ => return false,
        }
    }
    false
}
// TMUX is "socket,server pid,session"; only the socket may contain commas.
fn socket(server: &str) -> Option<&str> {
    server.rsplitn(3, ',').nth(2)
}
struct Place {
    pane: String,
    root: u64,
    window: u64,
    session: String,
}
/// Where agents run in tmux. Asks each server once, so keep it for one check only.
#[derive(Default)]
pub struct Panes(BTreeMap<String, Option<Vec<Place>>>);
impl Panes {
    /// The session and window of an agent, null outside tmux, or None if tmux did
    /// not answer.
    pub fn locate(&mut self, pid: u64) -> Option<Value> {
        let Ok(environ) = fs::read(format!("/proc/{pid}/environ")) else {
            return Some(Value::Null);
        };
        let variable = |name: &str| {
            environ.split(|b| *b == 0).find_map(|v| {
                str::from_utf8(v)
                    .ok()?
                    .strip_prefix(name)?
                    .strip_prefix('=')
            })
        };
        let (Some(server), Some(pane)) = (variable("TMUX"), variable("TMUX_PANE")) else {
            return Some(Value::Null);
        };
        let Some(socket) = socket(server) else {
            return Some(Value::Null);
        };
        let places = self
            .0
            .entry(socket.to_owned())
            .or_insert_with(|| places(socket))
            .as_ref()?;
        Some(
            places
                .iter()
                .filter(|p| p.pane == pane && descends(pid, p.root))
                // A window can be linked to several sessions: always name the same one.
                .min_by_key(|p| (&p.session, p.window))
                .map_or(
                    Value::Null,
                    |p| json!({"session":p.session,"window":p.window}),
                ),
        )
    }
}
fn places(socket: &str) -> Option<Vec<Place>> {
    let format = "#{pane_id} #{pane_pid} #{window_index} #{session_name}";
    let output = tmux(socket, &["list-panes", "-a", "-F", format]).ok()?;
    Some(
        output
            .unwrap_or_default()
            .lines()
            .filter_map(|line| {
                let mut fields = line.splitn(4, ' ');
                Some(Place {
                    pane: fields.next()?.to_owned(),
                    root: fields.next()?.parse().ok()?,
                    window: fields.next()?.parse().ok()?,
                    session: claude::clean_name(fields.next()?)?,
                })
            })
            .collect(),
    )
}
pub fn hook(paths: &Paths, agent: &str, event: &str) -> Result<()> {
    // Outside tmux there is nothing to mark.
    let (Ok(server), Ok(pane)) = (env::var("TMUX"), env::var("TMUX_PANE")) else {
        return Ok(());
    };
    let socket = socket(&server).context("invalid TMUX")?;
    if !pane
        .strip_prefix('%')
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
    {
        bail!("invalid TMUX_PANE")
    }
    let payload: Value = serde_json::from_reader(io::stdin().lock())?;
    let mut signal = Signal::new(agent, event, &payload)?;
    let (pid, _) = hooks::ancestor();
    if signal.claude {
        signal.status = claude::status_file(pid);
    }
    let (fingerprint, _) = hooks::process(pid).context("agent process not identified")?;

    let dir = directory(paths);
    DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
    // Pane IDs restart with the server, so its PID is part of the key.
    let key = server.rsplit_once(',').map_or(server.as_str(), |v| v.0);
    let path = dir.join(format!("{}.json", store::hash(&format!("{key},{pane}"))));
    let _lock = lock(&dir, LOCK_WAIT)?;
    let mut state = store::read(&path)
        .and_then(|value| Ok(serde_json::from_value::<Pane>(value)?))
        .unwrap_or(Pane {
            socket: socket.to_owned(),
            pane: pane.clone(),
            shown: String::new(),
            agents: BTreeMap::new(),
        });
    let before = serde_json::to_value(&state)?;
    let known = state.agents.contains_key(&fingerprint);
    state
        .agents
        .entry(fingerprint.clone())
        .or_default()
        .apply(&signal);
    state.prune();
    // Most tool calls never asked for anything: finish without running tmux.
    if serde_json::to_value(&state)? == before {
        return Ok(());
    }
    if !known && state.agents.contains_key(&fingerprint) && !owns(socket, &pane, pid) {
        return Ok(());
    }
    state.publish(&path)?;
    if state.watched().next().is_some() {
        hooks::wake(paths, b"tmux");
    }
    Ok(())
}
/// Announces changes to the status files of agents with an open request, so that
/// an answer shows at once without polling.
pub struct Watcher {
    fd: AsyncFd<OwnedFd>,
    dirs: BTreeMap<PathBuf, i32>,
}
impl Watcher {
    pub fn new() -> Result<Self> {
        let flags = inotify::CreateFlags::NONBLOCK | inotify::CreateFlags::CLOEXEC;
        Ok(Self {
            fd: AsyncFd::new(inotify::init(flags)?)?,
            dirs: BTreeMap::new(),
        })
    }
    // Watch directories: a file that is replaced would lose its own watch.
    fn add(&mut self, dir: &Path) {
        let flags = inotify::WatchFlags::CLOSE_WRITE | inotify::WatchFlags::MOVED_TO;
        if !self.dirs.contains_key(dir)
            && let Ok(id) = inotify::add_watch(&self.fd, dir, flags)
        {
            self.dirs.insert(dir.to_owned(), id);
        }
    }
    fn keep(&mut self, wanted: &BTreeSet<PathBuf>) {
        let fd = &self.fd;
        self.dirs.retain(|dir, id| {
            wanted.contains(dir) || {
                let _ = inotify::remove_watch(fd, *id);
                false
            }
        });
    }
    /// Waits for a change. Which file changed does not matter to the caller.
    pub async fn changed(&self) {
        let mut buffer = [0; 4096];
        loop {
            let Ok(mut ready) = self.fd.readable().await else {
                return std::future::pending().await;
            };
            let mut seen = false;
            while rustix::io::read(&self.fd, &mut buffer).is_ok_and(|n| n > 0) {
                seen = true;
            }
            ready.clear_ready();
            if seen {
                return;
            }
        }
    }
}
/// Clears requests that Claude no longer waits on and panes whose agent exited
/// without a SessionEnd hook, and retries updates tmux did not answer. Reads only
/// local files unless something changed. Returns when to check again.
pub fn reconcile(paths: &Paths, watcher: &mut Option<Watcher>) -> Result<Duration> {
    let dir = directory(paths);
    let mut wanted = BTreeSet::new();
    let mut next = CHECK;
    if !dir.is_dir() || store::files(&dir)?.is_empty() {
        if let Some(watcher) = watcher {
            watcher.keep(&wanted);
        }
        return Ok(next);
    }
    let _lock = lock(&dir, Duration::from_millis(50))?;
    for path in store::files(&dir)? {
        let Ok(mut state) =
            store::read(&path).and_then(|value| Ok(serde_json::from_value::<Pane>(value)?))
        else {
            fs::remove_file(&path)?;
            continue;
        };
        let before = serde_json::to_value(&state)?;
        // Watch before reading, so that no change falls in between.
        if let Some(watcher) = watcher {
            for dir in state.watched().filter_map(|r| r.status.parent()) {
                watcher.add(dir);
            }
        }
        state.settle();
        state.prune();
        if serde_json::to_value(&state)? != before || state.value() != state.shown {
            state.publish(&path)?;
        }
        let now = store::now();
        for request in state.watched() {
            wanted.extend(request.status.parent().map(Path::to_owned));
            // An answer given before the status could be believed.
            let early = (request.at + STATUS_LAG).saturating_sub(now);
            if early > 0 {
                next = next.min(Duration::from_millis(early));
            }
        }
    }
    if let Some(watcher) = watcher {
        watcher.keep(&wanted);
    }
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn send(agent: &mut Agent, name: &str, event: &str, mut payload: Value) {
        if payload["session_id"].is_null() {
            payload["session_id"] = json!("s");
        }
        agent.apply(&Signal::new(name, event, &payload).unwrap());
    }
    fn value(agent: Agent) -> &'static str {
        Pane {
            socket: String::new(),
            pane: String::new(),
            shown: String::new(),
            agents: BTreeMap::from([("a".into(), agent)]),
        }
        .value()
    }
    fn bash(command: &str) -> Value {
        json!({"tool_name":"Bash","tool_input":{"command":command}})
    }
    fn with(mut payload: Value, key: &str, v: &str) -> Value {
        payload[key] = json!(v);
        payload
    }

    #[test]
    fn turn_finishes_and_next_prompt_clears_it() {
        for name in ["claude", "codex"] {
            let mut a = Agent::default();
            send(&mut a, name, "SessionStart", json!({"source":"startup"}));
            send(&mut a, name, "UserPromptSubmit", json!({}));
            assert_eq!(a, Agent::default());
            send(&mut a, name, "Stop", json!({}));
            send(&mut a, name, "SessionStart", json!({"source":"compact"}));
            assert!(a.finished.is_some());
            send(&mut a, name, "UserPromptSubmit", json!({}));
            assert_eq!(a, Agent::default());
            send(&mut a, name, "Stop", json!({}));
            send(&mut a, name, "SessionEnd", json!({}));
            assert_eq!(a, Agent::default());
        }
        let mut a = Agent::default();
        send(&mut a, "claude", "StopFailure", json!({}));
        assert_eq!(value(a), FINISHED);
    }
    #[test]
    fn approval_clears_only_the_completed_call() {
        let mut a = Agent::default();
        send(&mut a, "claude", "PermissionRequest", bash("one"));
        send(&mut a, "claude", "PermissionRequest", bash("two"));
        send(&mut a, "claude", "PostToolUse", bash("unrelated"));
        assert_eq!(a.pending.len(), 2);
        send(&mut a, "claude", "PostToolUse", bash("one"));
        assert_eq!(a.pending.len(), 1);
        send(&mut a, "claude", "PostToolUse", bash("two"));
        assert_eq!(a, Agent::default());
    }
    #[test]
    fn codex_request_matches_its_completion_despite_extra_fields() {
        let mut a = Agent::default();
        let request = json!({"turn_id":"t","tool_name":"Bash","tool_input":{"command":"x","description":"why","sandbox_permissions":"require_escalated"}});
        send(&mut a, "codex", "PermissionRequest", request);
        send(
            &mut a,
            "codex",
            "PostToolUse",
            with(bash("x"), "turn_id", "t"),
        );
        assert_eq!(a, Agent::default());
        let tool = |input| json!({"tool_name":"mcp__a__b","tool_input":input});
        assert_eq!(
            call(&tool(json!({"b":1,"a":2,"description":"why"}))),
            call(&tool(json!({"a":2,"b":1})))
        );
    }
    #[test]
    fn refusal_clears_the_request() {
        for name in ["claude", "codex"] {
            let mut a = Agent::default();
            send(&mut a, name, "PermissionRequest", bash("x"));
            send(&mut a, name, "Interrupt", json!({}));
            assert_eq!(a, Agent::default());
        }
        // Refusing with feedback lets Claude continue without an interrupt.
        let mut a = Agent::default();
        send(&mut a, "claude", "PermissionRequest", bash("x"));
        send(&mut a, "claude", "PostToolBatch", json!({}));
        assert_eq!(a, Agent::default());
    }
    #[test]
    fn subagent_request_outlives_the_main_turn() {
        let mut a = Agent::default();
        let sub = |payload| with(payload, "agent_id", "sub");
        send(&mut a, "claude", "PermissionRequest", sub(bash("x")));
        for event in ["PostToolBatch", "Stop", "UserPromptSubmit", "Stop"] {
            send(&mut a, "claude", event, json!({}));
        }
        send(
            &mut a,
            "claude",
            "SubagentStop",
            json!({"agent_id":"other"}),
        );
        assert_eq!(a.pending.len(), 1);
        send(&mut a, "claude", "PostToolBatch", sub(json!({})));
        assert!(a.pending.is_empty());
        assert_eq!(value(a), FINISHED);
    }
    #[test]
    fn permission_outranks_finished_across_agents() {
        let mut done = Agent::default();
        send(&mut done, "codex", "Stop", json!({}));
        let mut asking = Agent::default();
        send(&mut asking, "claude", "PermissionRequest", bash("x"));
        let mut pane = Pane {
            socket: String::new(),
            pane: String::new(),
            shown: String::new(),
            agents: BTreeMap::from([("a".into(), done), ("b".into(), asking)]),
        };
        assert_eq!(pane.value(), PERMISSION);
        pane.agents.remove("b");
        assert_eq!(pane.value(), FINISHED);
        pane.agents.remove("a");
        assert_eq!(pane.value(), "");
    }
    #[test]
    fn another_session_of_the_same_process_keeps_its_request() {
        let mut a = Agent::default();
        send(&mut a, "codex", "PermissionRequest", bash("x"));
        for event in ["SessionStart", "UserPromptSubmit", "Interrupt"] {
            send(&mut a, "codex", event, json!({"session_id":"other"}));
        }
        assert_eq!(a.pending.len(), 1);
    }
    #[test]
    fn only_a_matching_status_that_no_longer_waits_answers_a_request() {
        let path = env::temp_dir().join(format!("ai-agents-status-{}", store::id()));
        let request = |at| Request {
            session: "s".into(),
            scope: "sub".into(),
            call: "c".into(),
            at,
            status: path.clone(),
        };
        let old = store::now() - STATUS_LAG;
        assert!(!request(old).answered("boot:7:99"), "no status file");
        for (status, start, answered) in [
            (json!("waiting"), "99", false),
            (json!("busy"), "99", true),
            (json!("idle"), "99", true),
            (json!("idle"), "98", false),
            (json!(null), "99", false),
        ] {
            let value = json!({"pid":7,"procStart":start,"status":status});
            fs::write(&path, value.to_string()).unwrap();
            assert_eq!(request(old).answered("boot:7:99"), answered, "{value}");
            assert!(!request(old).answered("boot:17:99"));
            assert!(!request(store::now()).answered("boot:7:99"), "too early");
        }
        fs::write(&path, "{").unwrap();
        assert!(!request(old).answered("boot:7:99"), "half-written");
        fs::remove_file(&path).unwrap();
        // Requests saved by an older build have neither field.
        let saved = json!({"session":"s","scope":"","call":"c"});
        let saved: Request = serde_json::from_value(saved).unwrap();
        assert!(!saved.answered("boot:7:99"));
    }
}
