//! Codex's index of session names. It is undocumented, so it is only ever a hint:
//! when it is missing or changes shape, nothing is reported.
use crate::claude;
use serde_json::Value;
use std::{env, fs, path::PathBuf};

pub fn home() -> PathBuf {
    env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".codex"))
}
/// The name the user gave this run's session with /rename.
pub fn session_name(run: &Value) -> Option<String> {
    let index = fs::read_to_string(home().join("session_index.jsonl")).ok()?;
    chosen_name(run["native_session_id"].as_str()?, &index)
}
fn chosen_name(session: &str, index: &str) -> Option<String> {
    // Codex appends a line for every name and does not record who chose it. It only
    // generates one for a session without a name, so a later line is a rename. A
    // single line may summarize the conversation, which stays local.
    let mut names = index
        .lines()
        .filter(|line| line.contains(session))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|entry| entry["id"] == session);
    names.next()?;
    claude::clean_name(names.next_back()?["thread_name"].as_str()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_name_that_replaced_another_is_reported() {
        let line =
            |id: &str, name: &str| format!("{{\"id\":\"{id}\",\"thread_name\":\"{name}\"}}\n");
        let generated = line("s", "Summary of a SECRET prompt") + &line("other", "x");
        assert_eq!(chosen_name("s", ""), None);
        assert_eq!(chosen_name("s", &generated), None);
        let renamed = generated + &line("s", "codex-review");
        assert_eq!(chosen_name("s", &renamed).as_deref(), Some("codex-review"));
        assert_eq!(chosen_name("other", &renamed), None);
        let again = renamed + &line("s", " watch ") + "{\"id\":\"s\",\"thr";
        assert_eq!(chosen_name("s", &again).as_deref(), Some("watch"));
    }
}
