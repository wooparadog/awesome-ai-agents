"""End-to-end tests with fake agents, a temporary home, and a private tmux server."""
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent.parent / "claude-tmux"
CLAUDE_ID = "11111111-1111-4111-8111-111111111111"
CODEX_ID = "22222222-2222-7222-8222-222222222222"
SUBAGENT_ID = "33333333-3333-7333-8333-333333333333"

# Both fakes take the session ID as their last argument, as the resume commands do.
FAKE_CLAUDE = r'''#!/usr/bin/python3 -I
import json, os, re, sys, time
from pathlib import Path
sid, home, cwd = sys.argv[-1], Path.home(), os.getcwd()
with open(home / "calls", "a") as f:
    f.write("claude " + " ".join(sys.argv[1:]) + "\n")
folder = home / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", cwd)
folder.mkdir(parents=True, exist_ok=True)
(folder / f"{sid}.jsonl").touch()
start = Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()[19]
(home / ".claude/sessions").mkdir(exist_ok=True)
(home / f".claude/sessions/{os.getpid()}.json").write_text(json.dumps(
    {"pid": os.getpid(), "sessionId": sid, "cwd": cwd, "kind": "interactive", "procStart": start}))
time.sleep(120)
'''
FAKE_CODEX = r'''#!/usr/bin/python3 -I
import json, os, sys, time
from pathlib import Path
sid, home, cwd = sys.argv[-1], Path.home(), os.getcwd()
with open(home / "calls", "a") as f:
    f.write("codex " + " ".join(sys.argv[1:]) + "\n")
folder = home / ".codex/sessions/2026/01/01"
folder.mkdir(parents=True, exist_ok=True)
def rollout(id, source):
    f = open(folder / f"rollout-2026-01-01T00-00-00-{id}.jsonl", "w")
    f.write(json.dumps({"type": "session_meta", "payload":
            {"id": id, "session_id": sid, "cwd": cwd, "source": source}}) + "\n")
    f.flush()
    return f
main = rollout(sid, "cli")
sub = rollout("SUBAGENT", {"subagent": {"thread_spawn": {"parent_thread_id": sid}}})
time.sleep(120)
'''.replace("SUBAGENT", SUBAGENT_ID)


@unittest.skipUnless(shutil.which("tmux") and shutil.which("bash"), "needs tmux and bash")
class ClaudeTmuxTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home"
        self.work = self.home / "my project"
        bin = self.home / "bin"
        for d in (self.work, bin):
            d.mkdir(parents=True)
        for name, body in (("claude", FAKE_CLAUDE), ("codex", FAKE_CODEX)):
            (bin / name).write_text(body)
            (bin / name).chmod(0o755)
        (self.home / ".bashrc").write_text("alias claude='claude --from-alias'\n")
        self.state = self.home / "state"
        self.env = {k: v for k, v in os.environ.items()
                    if k not in ("TMUX", "TMUX_PANE") and not k.startswith("CLAUDE_TMUX_")}
        self.env |= {"HOME": str(self.home), "SHELL": shutil.which("bash"), "TMUX_TMPDIR": tmp.name,
                     "PATH": f"{bin}:{os.environ['PATH']}", "CLAUDE_TMUX_STATE": str(self.state),
                     "CLAUDE_TMUX_SOCKET": "test"}
        self.addCleanup(self.tmux, "kill-server")

    def tmux(self, *args):
        return subprocess.run(["tmux", "-L", "test", "-f", "/dev/null", *args], env=self.env,
                              capture_output=True, text=True).stdout.strip()

    def tool(self, *args, check=True):
        r = subprocess.run([str(TOOL), *args], env=self.env, capture_output=True, text=True, timeout=30)
        if check:
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def wait(self, what, condition):
        end = time.time() + 10
        while time.time() < end:
            if condition():
                return
            time.sleep(0.1)
        self.fail(f"timed out waiting for {what}")

    def start(self):
        """work: a Claude window with a fixed name, and an automatically named Codex window."""
        self.tmux("new-session", "-d", "-s", "work", "-n", "my watch", "-c", str(self.work),
                  f"claude {CLAUDE_ID}")
        self.tmux("new-window", "-d", "-t", "work:", "-c", str(self.work), f"codex {CODEX_ID}")
        self.running(2)

    def running(self, count):
        def ready():
            self.tool("save")
            return self.entries() is not None and len(self.entries()) == count
        self.wait(f"{count} saved sessions", ready)

    def entries(self):
        snaps = [json.loads(p.read_text()) for p in self.state.glob("*.json")]
        return max(snaps, key=lambda s: s["last_seen"])["entries"] if snaps else None

    def test_save_kill_restore(self):
        self.start()
        claude, codex = self.entries()
        self.assertEqual((claude["agent"], claude["session_id"], claude["window_name"], claude["auto_name"]),
                         ("claude", CLAUDE_ID, "my watch", False))
        # The main thread, not the subagent whose transcript is also open.
        self.assertEqual((codex["agent"], codex["session_id"], codex["auto_name"]), ("codex", CODEX_ID, True))
        self.assertEqual({claude["cwd"], codex["cwd"]}, {str(self.work)})

        self.tmux("kill-server")
        self.wait("agents to stop", lambda: "restore work: my watch" in self.tool("restore", "work", "--dry-run")
                  and "skip" not in self.tool("restore", "work", "--dry-run"))
        (self.home / "calls").unlink()
        self.tool("restore", "work", "--yes", "--delay", "0")
        self.running(2)
        self.assertEqual(sorted((self.home / "calls").read_text().splitlines()),
                         [f"claude --from-alias --resume {CLAUDE_ID}", f"codex resume {CODEX_ID}"])
        self.assertEqual([(e["session_id"], e["auto_name"], e["cwd"]) for e in self.entries()],
                         [(CLAUDE_ID, False, str(self.work)), (CODEX_ID, True, str(self.work))])
        self.assertIn("nothing to restore", self.tool("restore", "work", "--yes"))

    def test_save_without_sessions_keeps_the_last_snapshot(self):
        self.start()
        self.tmux("kill-server")
        before = {p.name: p.read_text() for p in self.state.iterdir()}
        self.assertIn("nothing saved", self.tool("save"))
        self.assertEqual(before, {p.name: p.read_text() for p in self.state.iterdir()})

    def test_automatic_names_do_not_add_snapshots(self):
        self.start()
        count = len(list(self.state.glob("*.json")))
        snap = max(self.state.glob("*.json"), key=lambda p: json.loads(p.read_text())["last_seen"])
        data = json.loads(snap.read_text())
        data["entries"][1]["window_name"] = "an earlier title"
        snap.write_text(json.dumps(data))
        self.tool("save")
        self.assertEqual(len(list(self.state.glob("*.json"))), count)
        self.assertNotEqual(self.entries()[1]["window_name"], "an earlier title")

    def test_restore_needs_a_target_and_a_snapshot(self):
        self.assertIn("name a tmux session", self.tool("restore", check=False))
        self.assertIn("no matching snapshot", self.tool("restore", "work", check=False))


if __name__ == "__main__":
    unittest.main()
