use crate::store::{self, Paths};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read},
    os::unix::net::UnixDatagram,
    path::Path,
};

pub fn process(pid: u64) -> Option<(String, u64)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<_> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
    let parent = fields.get(1)?.parse().ok()?;
    let start = fields.get(19)?;
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some((format!("{}:{pid}:{start}", boot.trim()), parent))
}
// Claude background sessions execute .../claude/versions/<version> directly, so
// the kernel names the process after the version, for example "2.1.345".
fn versioned_claude(exe: &Path) -> bool {
    exe.parent()
        .is_some_and(|dir| dir.ends_with("claude/versions"))
}
fn is_agent(pid: u64, comm: &str) -> bool {
    comm.starts_with("codex")
        || comm.starts_with("claude")
        || fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|exe| versioned_claude(&exe))
}
// Returns the nearest agent ancestor, or 0 with the command names that were
// walked so an unidentified hook can be diagnosed locally.
pub fn ancestor() -> (u64, Vec<String>) {
    let mut pid = u64::from(std::process::id());
    let mut chain = Vec::new();
    for _ in 0..16 {
        let Some((_, parent)) = process(pid) else {
            break;
        };
        pid = parent;
        if pid <= 1 {
            break;
        }
        let comm = fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
        if is_agent(pid, &comm) {
            return (pid, chain);
        }
        chain.push(comm.trim_end().to_owned());
    }
    (0, chain)
}
// Without a process, the session itself keys one placeholder execution.
pub fn unidentified(agent: &str, sid: &str) -> String {
    format!("unknown:{agent}:{sid}")
}
pub fn live(run: &Value) -> bool {
    !run["closed"].as_bool().unwrap_or(false)
        && process(run["pid"].as_u64().unwrap_or(0))
            .is_some_and(|(fp, _)| Some(fp.as_str()) == run["fingerprint"].as_str())
}
pub fn envelope(agent: &str, event: &str, payload: &Value) -> Result<Value> {
    if !["claude", "codex"].contains(&agent)
        || ![
            "SessionStart",
            "UserPromptSubmit",
            "PermissionRequest",
            "Notification",
            "Stop",
            "SessionEnd",
        ]
        .contains(&event)
    {
        bail!("unsupported hook")
    }
    let sid = payload["session_id"]
        .as_str()
        .or_else(|| payload["sessionId"].as_str())
        .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
        .ok_or_else(|| anyhow::anyhow!("missing session ID"))?;
    let (pid, chain) = ancestor();
    let fingerprint = process(pid)
        .map(|v| v.0)
        .unwrap_or_else(|| unidentified(agent, sid));
    let message = payload["message"].as_str().unwrap_or("").to_lowercase();
    let notification = payload["notification_type"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
        .or_else(|| {
            if ["permission", "approve", "confirm"]
                .iter()
                .any(|v| message.contains(v))
            {
                Some("permission_prompt")
            } else if ["waiting", "input", "idle"]
                .iter()
                .any(|v| message.contains(v))
            {
                Some("idle_prompt")
            } else {
                None
            }
        });
    let mut data = json!({"pid":pid,"notification_type":notification});
    for (key, max) in [("cwd", 2048), ("model", 200), ("source", 200)] {
        if let Some(s) = payload[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
        {
            data[key] = json!(s)
        }
    }
    let transcript = payload["transcript_path"]
        .as_str()
        .filter(|s| s.len() <= 4096);
    Ok(
        json!({"id":store::id(),"observed_at":store::now(),"agent":agent,"source_event":event,"native_session_id":sid,"pid":pid,"fingerprint":fingerprint,"transcript":transcript,"ancestry":(pid == 0).then_some(chain),"data":data}),
    )
}
pub fn report(paths: &Paths, agent: &str, event: &str) -> Result<()> {
    let mut bytes = Vec::new();
    io::stdin().take(1_048_577).read_to_end(&mut bytes)?;
    if bytes.len() > 1_048_576 {
        bail!("hook payload too large")
    }
    let value = envelope(agent, event, &serde_json::from_slice(&bytes)?)?;
    paths.prepare()?;
    // Persist only allowlisted metadata before waking the daemon. If it is down,
    // startup consumes this same inbox without losing the event.
    let name = format!(
        "{:020}-{}.json",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        value["id"].as_str().unwrap()
    );
    store::write(&paths.state.join("inbox").join(name), &value)?;
    wake(paths, b"wake");
    Ok(())
}
pub fn wake(paths: &Paths, reason: &[u8]) {
    if let Ok(socket) = UnixDatagram::unbound() {
        let _ = socket.set_nonblocking(true);
        let _ = socket.send_to(reason, paths.socket());
    }
}
