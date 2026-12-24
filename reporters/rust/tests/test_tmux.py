"""Black-box tests: real tmux server on a private socket, shells named like agents."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("AI_AGENTS_TEST_BINARY", ROOT / "target/debug/ai-agents"))
PERMISSION = '#[fg=yellow,bold,blink]'
FINISHED = '#[fg=green]'


@unittest.skipUnless(shutil.which('tmux'), 'tmux is not installed')
class TmuxTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.socket = self.dir/'tmux,socket'
        self.env = {k: v for k, v in os.environ.items() if k not in ('TMUX', 'TMUX_PANE')}
        self.env.update(AI_AGENTS_CONFIG_DIR=str(self.dir/'config'), AI_AGENTS_STATE_DIR=str(self.dir/'state'),
                        CLAUDE_CONFIG_DIR=str(self.dir/'claude-config'))
        (self.dir/'claude-config/sessions').mkdir(parents=True)
        self.agents = {}
        self.daemon = None
        self.count = 0
        self.tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'test', '-n', 'idle', 'cat')
        self.tmux('set-option', '-g', 'default-shell', shutil.which('sh'))
        self.tmux('source-file', str(ROOT/'tmux/ai-agents.conf'))
    def tearDown(self):
        if self.daemon:
            self.daemon.terminate(); self.daemon.wait(timeout=5)
        subprocess.run(['tmux', '-S', str(self.socket), 'kill-server'], env=self.env, capture_output=True)
        self.temp.cleanup()
    def tmux(self, *args):
        return subprocess.run(['tmux', '-S', str(self.socket), *args], env=self.env, text=True, capture_output=True, check=True, timeout=5).stdout.strip()
    def agent(self, name, kind='claude', split=False):
        """Open a pane whose process is a shell the reporter takes for an agent."""
        binary = self.dir/kind
        if not binary.exists():
            shutil.copy(shutil.which('sh'), binary)
        fifo = self.dir/f'{name}.fifo'; os.mkfifo(fifo)
        script = self.dir/f'{name}.sh'
        script.write_text(f'exec 3<>"{fifo}"\nwhile IFS= read -r line <&3; do eval "$line"; done\n')
        # An enclosing shell stands in for the prompt the agent was started from.
        # Job control makes the agent the foreground program, as tmux reports it.
        run = f'set -m; "{binary}" "{script}"; cat'
        where = ['split-window', '-d', '-t', f'test:{split}'] if split else ['new-window', '-d', '-t', 'test', '-n', name]
        pane = self.tmux(*where, '-P', '-F', '#{pane_id}', run)
        self.agents[name] = (kind, fifo, pane)
        return pane
    def shell(self, name, line):
        self.count += 1
        marker = self.dir/f'done.{self.count}'
        with open(self.agents[name][1], 'w') as fifo:
            fifo.write(f'{line}; echo $? >"{marker}.new"; mv "{marker}.new" "{marker}"\n')
        self.wait(marker.exists)
        return marker.read_text().strip()
    def hook(self, name, event, env='', **payload):
        path = self.dir/'payload.json'
        path.write_text(json.dumps({'session_id': name, **payload}))
        out = self.dir/'output'
        status = self.shell(name, f'{env} "{BIN}" tmux-hook {self.agents[name][0]} {event} <"{path}" >"{out}" 2>&1')
        # Output or a failure status could influence the agent.
        self.assertEqual((status, out.read_text()), ('0', ''))
    def ask(self, name, command, **extra):
        self.hook(name, 'PermissionRequest', tool_name='Bash', tool_input={'command': command}, **extra)
    def style(self, window):
        return self.tmux('display-message', '-p', '-t', f'test:{window}', '#{E:@ai_agents_style}')
    def state(self):
        return list((self.dir/'state/tmux').glob('*.json'))
    def wait(self, condition, timeout=5):
        deadline = time.monotonic()+timeout
        while time.monotonic() < deadline:
            if condition(): return
            time.sleep(.01)
        self.fail('condition timed out')

    def test_lifecycle_in_a_background_window(self):
        for kind in ('claude', 'codex'):
            with self.subTest(kind):
                self.agent(kind, kind)
                self.hook(kind, 'SessionStart', source='startup')
                self.hook(kind, 'UserPromptSubmit')
                self.assertEqual(self.style(kind), '')
                self.ask(kind, 'SECRET')
                self.assertEqual(self.style(kind), PERMISSION)
                self.assertNotIn('SECRET', ''.join(p.read_text() for p in self.state()))
                # Looking at the window does not answer the request.
                self.tmux('select-window', '-t', f'test:{kind}'); self.tmux('select-window', '-t', 'test:idle')
                self.assertEqual(self.style(kind), PERMISSION)
                self.assertEqual(self.style('idle'), '')
                self.hook(kind, 'PostToolUse', tool_name='Bash', tool_input={'command': 'SECRET'})
                self.assertEqual(self.style(kind), '')
                self.ask(kind, 'other')
                self.hook(kind, 'Interrupt')
                self.assertEqual(self.style(kind), '')
                self.hook(kind, 'Stop')
                self.assertEqual(self.style(kind), FINISHED)
                self.hook(kind, 'UserPromptSubmit')
                self.assertEqual(self.style(kind), '')
                self.hook(kind, 'Stop')
                self.hook(kind, 'SessionEnd')
                self.assertEqual(self.style(kind), '')
                self.assertEqual(self.state(), [])
        # Local presentation never enters the reporting queue.
        self.assertFalse((self.dir/'state/inbox').exists())

    def test_panes_share_a_window_label_by_priority(self):
        self.agent('one'); self.agent('two', 'codex', split='one'); closing = self.agent('three', split='one')
        self.ask('one', 'x'); self.ask('two', 'y'); self.hook('three', 'Stop')
        self.assertEqual(self.style('one'), PERMISSION)
        self.hook('one', 'Interrupt')
        self.assertEqual(self.style('one'), PERMISSION, 'the other pane still waits')
        self.hook('two', 'Interrupt')
        self.assertEqual(self.style('one'), FINISHED)
        # The status line itself, not only an expanded format.
        self.tmux('set', '-g', 'window-status-format', '#{E:@ai_agents_style}#W')
        self.assertIn(FINISHED+'one', self.tmux('display-message', '-p', '#{E:status-format[0]}'))
        self.tmux('kill-pane', '-t', closing)
        self.assertEqual(self.style('one'), '')

    def test_windows_are_named_after_the_session(self):
        self.tmux('source-file', str(ROOT/'tmux/ai-agents-names.conf'))
        name = lambda pane: self.tmux('display-message', '-p', '-t', pane, '#{window_name}')
        def titled(agent, title, expected):
            (self.dir/'title').write_text(f'\033]2;{title}\033\\')
            self.shell(agent, f'cat "{self.dir}/title"')
            self.wait(lambda: name(self.agents[agent][2]) == expected)
        for kind in ('claude', 'codex'):
            pane = self.agent(kind, kind)
            # new-window -n counts as a name of the user's own.
            titled(kind, 'ignored', kind)
            self.tmux('set-option', '-w', '-t', pane, 'automatic-rename', 'on')
            titled(kind, 'prod-watch', 'prod-watch')
            titled(kind, '\u2733 one', 'one')
            titled(kind, '\u280f two words', 'two words')
            titled(kind, '\u2733 修复 登录 bug', '修复 登录 bug')
            titled(kind, '\u2733 a, b: #1 {c}', 'a, b: #1 {c}')
            titled(kind, '\u2733 '+'x'*30, 'x'*24+'…')
            titled(kind, self.tmux('display-message', '-p', '#{host}'), kind)
        titled('claude', '\u2733 a | b', 'a | b')
        titled('codex', '\u280f Explain trees | folder', 'Explain trees')
        # Codex leaves its title behind, so the name must follow the program.
        with open(self.agents['codex'][1], 'w') as fifo: fifo.write('exit\n')
        # tmux re-evaluates names on output, which a returning prompt produces.
        codex = self.agents['codex'][2]
        self.wait(lambda: self.tmux('display-message', '-p', '-t', codex, '#{pane_current_command}') == 'cat')
        self.tmux('send-keys', '-t', codex, 'prompt', 'Enter')
        self.wait(lambda: name(codex) == 'cat')

    def init(self):
        token = self.dir/'token'; token.write_text('id.'+'a'*43)
        subprocess.run([BIN, 'init', 'http://127.0.0.1:9', 'test', token], env=self.env, check=True, capture_output=True)
    def status(self, name, status, replace=False):
        """What Claude records about itself, for the process in this pane."""
        out = self.dir/'pid'; self.shell(name, f'echo $$ >"{out}"'); pid = int(out.read_text())
        start = Path(f'/proc/{pid}/stat').read_text().rsplit(') ', 1)[1].split()[19]
        path = self.dir/f'claude-config/sessions/{pid}.json'
        target = path.with_suffix('.new') if replace else path
        target.write_text(json.dumps({'pid': pid, 'procStart': start, 'status': status}))
        target.rename(path)

    def test_prompt_answered_without_a_hook_is_cleared_by_the_daemon(self):
        self.init()
        self.daemon = subprocess.Popen([BIN, 'daemon'], env=self.env, stderr=subprocess.DEVNULL)
        self.wait((self.dir/'state/daemon.sock').exists)
        self.agent('answered'); self.agent('open'); self.agent('unknown')
        # A subagent asked after its parent's turn ended.
        self.hook('answered', 'Stop')
        for name in ('answered', 'open'):
            self.status(name, 'waiting')
        for name in ('answered', 'open', 'unknown'):
            self.ask(name, 'x', agent_id='sub')
        # Past the point where a status is believed.
        time.sleep(2.5)
        for name in ('answered', 'open', 'unknown'):
            self.assertEqual(self.style(name), PERMISSION, name)
        self.status('answered', 'idle')
        # Announced by the file itself: the fallback check is a minute away.
        self.wait(lambda: self.style('answered') == FINISHED, timeout=1)
        self.assertEqual((self.style('open'), self.style('unknown')), (PERMISSION, PERMISSION))
        # A later prompt is highlighted again.
        self.status('answered', 'waiting'); self.ask('answered', 'y')
        self.assertEqual(self.style('answered'), PERMISSION)
        # Answered before a status is believed, and with the file replaced.
        self.status('answered', 'busy', replace=True)
        self.wait(lambda: self.style('answered') == FINISHED, timeout=3)
        self.assertEqual((self.style('open'), self.style('unknown')), (PERMISSION, PERMISSION))
        # The daemon must not spin while a prompt stays open.
        ticks = lambda: sum(map(int, Path(f'/proc/{self.daemon.pid}/stat').read_text().rsplit(') ', 1)[1].split()[11:13]))
        before = ticks(); time.sleep(2)
        self.assertLessEqual(ticks()-before, 5)

    def test_killed_agent_is_cleared_by_the_daemon(self):
        self.init()
        self.agent('killed'); self.agent('alive')
        self.ask('killed', 'x'); self.ask('alive', 'x')
        with open(self.agents['killed'][1], 'w') as fifo: fifo.write('kill -9 $$\n')
        self.daemon = subprocess.Popen([BIN, 'daemon'], env=self.env, stderr=subprocess.DEVNULL)
        def cleared():
            if (self.dir/'state/daemon.sock').exists():
                subprocess.run([BIN, 'reconcile'], env=self.env, capture_output=True)
            return self.style('killed') == ''
        self.wait(cleared)
        self.assertEqual(self.style('alive'), PERMISSION)
        # A vanished server leaves nothing behind either.
        self.tmux('kill-server')
        self.wait(lambda: subprocess.run([BIN, 'reconcile'], env=self.env, capture_output=True) and not self.state())

    def test_only_the_pane_that_hosts_the_agent_is_marked(self):
        self.agent('one'); other = self.agent('two')
        self.ask('one', 'x', env=f"TMUX_PANE='{other}'")
        self.assertEqual((self.style('one'), self.style('two')), ('', ''))
        self.assertEqual(self.state(), [])

    def test_hooks_succeed_without_a_usable_tmux(self):
        self.agent('one')
        self.ask('one', 'x', env='TMUX= TMUX_PANE=')
        self.ask('one', 'x', env='env -u TMUX -u TMUX_PANE')
        self.ask('one', 'x', env='TMUX=/nonexistent,1,0')
        self.ask('one', 'x', env='PATH=/nonexistent')
        self.assertEqual(self.state(), [])
        fake = self.dir/'bin'; fake.mkdir(); (fake/'tmux').write_text('#!/bin/sh\nexec sleep 30\n'); (fake/'tmux').chmod(0o755)
        started = time.monotonic()
        self.ask('one', 'x', env=f'PATH="{fake}:$PATH"')
        self.assertLess(time.monotonic()-started, 2.5, 'an unresponsive tmux must not hold up a prompt')
        self.assertEqual(self.style('one'), '')


if __name__ == '__main__':
    unittest.main()
