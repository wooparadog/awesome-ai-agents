//! Claude Code's own status file for a running process. It is undocumented, so it
//! is only ever a hint: when it is missing or changes shape, nothing is reported.
use crate::store;
use serde_json::Value;
use std::{env, path::PathBuf};

const NAME_CHARS: usize = 100;

pub fn status_file(pid: u64) -> PathBuf {
    env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude")))
        .map(|dir| dir.join(format!("sessions/{pid}.json")))
        .unwrap_or_default()
}
/// The name the user gave this run's session with /rename.
pub fn session_name(run: &Value) -> Option<String> {
    let status = store::read(&status_file(run["pid"].as_u64()?)).ok()?;
    chosen_name(run, &status)
}
fn chosen_name(run: &Value, status: &Value) -> Option<String> {
    // A process ID can be reused, and one process can switch sessions.
    let process = format!(":{}:{}", status["pid"], status["procStart"].as_str()?);
    if !run["fingerprint"].as_str()?.ends_with(&process)
        || run["native_session_id"] != status["sessionId"]
    {
        return None;
    }
    // Names that Claude generates summarize the conversation, which stays local.
    if status["nameSource"] != "user" {
        return None;
    }
    clean_name(status["name"].as_str()?)
}
pub fn clean_name(name: &str) -> Option<String> {
    let name: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_CHARS)
        .collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_a_name_the_user_chose_for_this_session_is_reported() {
        let run = json!({"fingerprint":"boot:12:345","native_session_id":"s"});
        let status = |changes: Value| {
            let mut value = json!({"pid":12,"procStart":"345","sessionId":"s","name":"prod-watch","nameSource":"user"});
            for (key, change) in changes.as_object().unwrap() {
                value[key] = change.clone();
            }
            value
        };
        let name = |changes| chosen_name(&run, &status(changes));
        assert_eq!(name(json!({})).as_deref(), Some("prod-watch"));
        for hidden in [
            json!({"nameSource":"auto"}),
            json!({"nameSource":"derived"}),
            json!({"nameSource":null}),
            json!({"sessionId":"other"}),
            json!({"procStart":"346"}),
            json!({"pid":2}),
            json!({"name":" \n"}),
            json!({"name":null}),
        ] {
            assert_eq!(name(hidden.clone()), None, "{hidden}");
        }
        assert_eq!(name(json!({"name":" a\u{7}b\n"})).as_deref(), Some("ab"));
        assert_eq!(
            name(json!({"name":"é".repeat(300)}))
                .unwrap()
                .chars()
                .count(),
            NAME_CHARS
        );
    }
}
