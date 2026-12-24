"""Black-box tests: real daemon, Unix wakeups, durable state, fake collector."""
import ctypes
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("AI_AGENTS_TEST_BINARY", ROOT / "target/debug/ai-agents"))

class DaemonTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)
        self.requests = []
        self.http_status = 200
        self.delay = 0
        self.retry_after = None
        self.ack = True
        self.reject_sid = None
        self.daemon = None
        self.log = open(self.dir / "daemon.log", "w+")
        test = self
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                test.requests.append((self.path, body))
                if self.path == '/v1/events':
                    time.sleep(test.delay)
                status = test.http_status
                if any(e['native_session_id'] == test.reject_sid for e in body.get('events', [])):
                    status = 409
                self.send_response(status)
                if test.retry_after:
                    self.send_header('Retry-After', str(test.retry_after))
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                accepted = [e['event_id'] for e in body.get('events', [])] + [r['native_record_id'] for r in body.get('records', [])]
                try:
                    self.wfile.write(json.dumps({'accepted': accepted if test.ack else []}).encode())
                except (BrokenPipeError, ConnectionResetError):
                    pass
            def log_message(self, *args): pass
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.env = dict(os.environ, AI_AGENTS_CONFIG_DIR=str(self.dir/'config'), AI_AGENTS_STATE_DIR=str(self.dir/'state'), CODEX_HOME=str(self.dir/'codex'), CLAUDE_CONFIG_DIR=str(self.dir/'claude'), NO_PROXY='127.0.0.1', no_proxy='127.0.0.1')
        token = self.dir/'source.token'
        token.write_text('id.'+'a'*43)
        self.command('init', f'http://127.0.0.1:{self.server.server_port}', 'test', str(token))
        ctypes.CDLL(None).prctl(15, b'codex-test', 0, 0, 0)
    def tearDown(self):
        self.stop()
        self.log.close()
        self.server.shutdown()
        self.server.server_close()
        self.temp.cleanup()
    def command(self, *args, payload=None):
        return subprocess.run([str(BIN), *args], env=self.env, input=json.dumps(payload) if payload else None, text=True, capture_output=True, check=True, timeout=3)
    def hook(self, event='Stop', agent='codex', sid='session', **extra):
        return self.command('hook', agent, event, payload={'session_id':sid, **extra})
    def orphan_hook(self, event='Stop', agent='codex', sid='session', **extra):
        """Run a hook reparented away from its agent, so its process is unidentified."""
        stdin_r,stdin_w=os.pipe();pid_r,pid_w=os.pipe()
        if os.fork()==0:
            if os.fork()==0:
                os.write(pid_w,str(os.getpid()).encode());os.dup2(stdin_r,0);os.close(stdin_w)
                os.execve(str(BIN),[str(BIN),'hook',agent,event],self.env)
            os._exit(0)
        os.wait();os.close(stdin_r);os.close(pid_w)
        os.write(stdin_w,json.dumps({'session_id':sid,**extra}).encode());os.close(stdin_w)
        pid=os.read(pid_r,32).decode();os.close(pid_r)
        self.wait(lambda:not Path('/proc/'+pid).exists())
    def start(self):
        self.daemon = subprocess.Popen([str(BIN), 'daemon'], env=self.env, stdout=self.log, stderr=self.log)
        self.wait(lambda: (self.dir/'state/daemon.sock').exists())
    def stop(self, kill=False):
        if self.daemon:
            if kill: self.daemon.kill()
            else: self.daemon.terminate()
            self.daemon.wait(timeout=3)
            self.daemon = None
    def wait(self, condition, timeout=5):
        deadline = time.monotonic()+timeout
        while time.monotonic()<deadline:
            if condition(): return
            if self.daemon and self.daemon.poll() is not None:
                self.log.seek(0)
                self.fail(self.log.read())
            time.sleep(.02)
        self.log.seek(0)
        self.fail('condition timed out: '+self.log.read())
    def events(self):
        return [e for path,body in self.requests if path=='/v1/events' for e in body['events']]
    def usage(self):
        return [r for path,body in self.requests if path=='/v1/usage' for r in body['records']]
    def drain(self):
        self.wait(lambda: not list((self.dir/'state/inbox').glob('*.json')) and not list((self.dir/'state/outbox').glob('*.json')))
    def test_offline_intake_privacy_batching_and_resume(self):
        for event in ['SessionStart','UserPromptSubmit','Stop']:
            result = self.hook(event, prompt='SECRET', message='SECRET', tool_input={'password':'SECRET'})
            self.assertEqual(result.stdout,'')
        self.assertEqual(len(list((self.dir/'state/inbox').glob('*.json'))),3)
        self.assertNotIn('SECRET',''.join(p.read_text() for p in (self.dir/'state/inbox').glob('*.json')))
        self.start()
        self.drain()
        events = self.events()
        self.assertEqual([e['source_event'] for e in events],['SessionStart','UserPromptSubmit','Stop'])
        self.assertEqual(len({e['run_id'] for e in events}),1)
        self.assertEqual(sum(p=='/v1/events' for p,_ in self.requests),1)
        self.hook('SessionEnd')
        self.drain()
        self.hook('SessionStart')
        self.drain()
        self.assertNotEqual(self.events()[-1]['run_id'],events[0]['run_id'])
        self.assertEqual(self.events()[-1]['execution_id'],events[0]['execution_id'])
        self.assertEqual((self.dir/'config/write.token').stat().st_mode & 0o777,0o600)
    def test_empty_reporter_stays_silent_across_reconciliation_and_restart(self):
        self.start()
        self.wait(lambda:(self.dir/'state/presence-last.json').exists())
        self.assertEqual([b for p,b in self.requests if p=='/v1/presence'][-1]['runs'],[])
        count=len(self.requests)
        for _ in range(4):
            self.command('reconcile'); time.sleep(.08)
        self.assertEqual(len(self.requests),count)
        self.stop(); self.start()
        self.command('reconcile'); time.sleep(.2)
        self.assertEqual(len(self.requests),count)
        self.hook('UserPromptSubmit')
        self.drain()
        self.wait(lambda:any(b['runs'] for p,b in self.requests if p=='/v1/presence'))
        self.hook('SessionEnd')
        self.drain()
        self.wait(lambda:[b for p,b in self.requests if p=='/v1/presence'][-1]['runs']==[])
        count=len(self.requests)
        self.command('reconcile'); time.sleep(.2)
        self.assertEqual(len(self.requests),count)

    def test_reports_only_names_chosen_with_rename(self):
        status=self.dir/f'claude/sessions/{os.getpid()}.json'
        status.parent.mkdir(parents=True)
        start=Path('/proc/self/stat').read_text().rsplit(') ',1)[1].split()[19]
        def name(value, source):
            status.write_text(json.dumps({'pid':os.getpid(),'procStart':start,'sessionId':'session','name':value,'nameSource':source}))
        def presence():
            return [b for p,b in self.requests if p=='/v1/presence' and b['runs']]
        name('Summary of a SECRET prompt','auto')
        self.start()
        self.hook('UserPromptSubmit',agent='claude')
        self.drain()
        self.wait(lambda:presence())
        self.assertIsNone(presence()[-1]['runs'][0]['name'])
        # A rename runs no hook; the next local check notices it, once.
        self.command('reconcile'); time.sleep(.3)
        name('prod-watch','user')
        self.command('reconcile')
        self.wait(lambda:presence()[-1]['runs'][0]['name']=='prod-watch')
        self.wait(lambda:json.loads((self.dir/'state/presence-last.json').read_text())['summary']['runs'][0].get('name')=='prod-watch')
        count,events=len(self.requests),len(self.events())
        for _ in range(3):
            self.command('reconcile'); time.sleep(.08)
        self.assertEqual(len(self.requests),count)
        status.unlink()
        self.command('reconcile')
        self.wait(lambda:presence()[-1]['runs'][0]['name'] is None)
        self.assertEqual(len(self.events()),events)
        self.assertNotIn('SECRET',json.dumps(self.requests))

    def test_reports_codex_names_only_after_a_rename(self):
        index=self.dir/'codex/session_index.jsonl'; index.parent.mkdir(parents=True,exist_ok=True)
        def name(value):
            with index.open('a') as f: f.write(json.dumps({'id':'session','thread_name':value})+'\n')
        def presence():
            return [b for p,b in self.requests if p=='/v1/presence' and b['runs']]
        name('Summary of a SECRET prompt')
        self.start()
        self.hook('UserPromptSubmit')
        self.drain()
        self.wait(lambda:presence())
        self.assertIsNone(presence()[-1]['runs'][0]['name'])
        self.command('reconcile'); time.sleep(.3)
        name('codex-review')
        self.command('reconcile')
        self.wait(lambda:presence()[-1]['runs'][0]['name']=='codex-review')
        self.assertNotIn('SECRET',json.dumps(self.requests))

    def test_slow_network_does_not_block_hooks(self):
        self.delay = 1.5
        self.start()
        self.hook('UserPromptSubmit')
        self.wait(lambda: bool(self.events()))
        before = time.monotonic()
        self.hook('Stop')
        self.assertLess(time.monotonic()-before,.5)
        self.wait(lambda: not list((self.dir/'state/inbox').glob('*.json')),timeout=.8)
        self.drain()
        self.assertEqual([e['source_event'] for e in self.events()],['UserPromptSubmit','Stop'])
    def test_server_backoff_survives_restart_and_no_stale_presence(self):
        self.http_status = 503
        self.retry_after = 60
        self.hook('Stop')
        self.start()
        self.wait(lambda: (self.dir/'state/retry-at').exists())
        original = self.events()[0]
        self.assertGreaterEqual(int((self.dir/'state/retry-at').read_text()),int(time.time())+59)
        self.stop(kill=True)
        self.start()
        time.sleep(.2)
        self.assertEqual(len(self.events()),1)
        self.stop()
        # Process identity is no longer valid during retry.
        runfile = next((self.dir/'state/runs').glob('*.json'))
        run = json.loads(runfile.read_text()); run['fingerprint']='reused-pid'; runfile.write_text(json.dumps(run))
        (self.dir/'state/retry-at').unlink()
        self.http_status = 200
        self.start()
        self.drain()
        self.wait(lambda:any(p=='/v1/presence' for p,_ in self.requests))
        self.assertEqual(self.events()[1],original)
        self.assertEqual([b for p,b in self.requests if p=='/v1/presence'][-1]['runs'],[])
        self.assertTrue(any(e['source_event']=='SessionEnd' for e in self.events()))
    def test_missing_ack_is_not_discarded(self):
        self.ack=False
        self.hook()
        self.start()
        self.wait(lambda:(self.dir/'state/retry-at').exists())
        self.assertEqual(len(list((self.dir/'state/outbox').glob('*.json'))),1)
    def test_poison_event_does_not_discard_valid_batch_members(self):
        self.reject_sid='bad'
        self.hook(sid='bad')
        self.hook(sid='good')
        self.start()
        self.drain()
        self.assertTrue(any(len(b['events'])==1 and b['events'][0]['native_session_id']=='good' for p,b in self.requests if p=='/v1/events'))
        self.assertTrue(list((self.dir/'state/quarantine').glob('*.json')))
    def test_single_owner(self):
        self.start()
        second=subprocess.run([str(BIN),'daemon'],env=self.env,capture_output=True,text=True,timeout=2)
        self.assertNotEqual(second.returncode,0)
        self.assertIn('another reporter',second.stderr)
    def test_incremental_usage_partial_tail_rotation_and_finalization(self):
        transcript=self.dir/'transcript.jsonl'
        record={'type':'assistant','timestamp':'2026-09-10T01:00:00Z','requestId':'request','message':{'id':'msg','model':'claude-opus-5','usage':{'input_tokens':10,'output_tokens':5},'content':'SECRET'}}
        transcript.write_text(json.dumps(record)+'\n'+json.dumps({'partial':True}))
        self.hook('UserPromptSubmit',agent='claude',transcript_path=str(transcript))
        self.start()
        self.wait(lambda:len(self.usage())==1)
        self.assertNotIn('SECRET',json.dumps(self.usage()))
        self.assertFalse((self.dir/'state/usage-ready').exists())
        with transcript.open('a') as f:f.write('\n')
        self.command('reconcile')
        self.wait(lambda:(self.dir/'state/usage-ready').exists())
        self.assertEqual(len(self.usage()),1)
        self.hook('SessionEnd',agent='claude',transcript_path=str(transcript))
        self.drain()
        self.wait(lambda:any(json.loads(p.read_text()).get('finalized') for p in (self.dir/'state/cursors').glob('*.json')))
        with transcript.open('a') as f:f.write(json.dumps(dict(record,message=dict(record['message'],id='later')))+'\n')
        self.command('reconcile');time.sleep(.2)
        self.assertEqual(len(self.usage()),1)
        self.hook('SessionStart',agent='claude',transcript_path=str(transcript))
        self.wait(lambda:len(self.usage())==3)
        self.assertEqual({r['native_record_id'] for r in self.usage()},{'msg|request','later|request'})
        # A replaced/truncated file resets only this run's cursor.
        replacement=self.dir/'replacement'
        replacement.write_text(json.dumps(dict(record,message=dict(record['message'],id='rotated')))+'\n')
        replacement.replace(transcript)
        self.command('reconcile')
        self.wait(lambda:any(r['native_record_id']=='rotated|request' for r in self.usage()))
    def test_subagent_usage_is_combined_for_the_open_run_and_never_repeated(self):
        path=self.dir/'main.jsonl'; path.write_text('')
        agents=self.dir/'main/subagents'; agents.mkdir(parents=True)
        def message(i): return json.dumps({'type':'assistant','sessionId':'main','timestamp':'2026-09-10T00:00:%02dZ'%i,'message':{'id':'m%d'%i,'model':'claude-opus-5-6','content':'SECRET','usage':{'input_tokens':1,'output_tokens':i}}})+'\n'
        def total(): return sum(r['counters']['output'] for r in self.usage())
        for n in range(3): (agents/f'agent-{n}.jsonl').write_text(message(2*n+1)+message(2*n+2))
        self.start()
        self.hook('SessionStart',agent='claude',sid='main',transcript_path=str(path)); self.drain()
        self.command('reconcile'); time.sleep(.3)
        self.assertEqual(self.usage(),[]) # Waiting to be combined with later requests.
        self.stop(kill=True); self.start()
        self.hook('SessionEnd',agent='claude',sid='main',transcript_path=str(path))
        self.wait(lambda:self.usage()); self.drain()
        self.assertEqual(len(self.usage()),1); self.assertEqual(total(),21)
        self.assertNotIn('SECRET',json.dumps(self.usage()))
        first=self.usage()[0]['run_id']
        self.stop(); self.start(); self.command('reconcile'); time.sleep(.3)
        self.assertEqual(total(),21)
        # Resuming the session starts another run, which reports only new requests.
        self.hook('SessionStart',agent='claude',sid='main',transcript_path=str(path)); self.drain()
        with (agents/'agent-0.jsonl').open('a') as f: f.write(message(7))
        self.hook('SessionEnd',agent='claude',sid='main',transcript_path=str(path))
        self.wait(lambda:len(self.usage())==2); self.drain()
        self.assertEqual(total(),28)
        self.assertNotEqual(self.usage()[1]['run_id'],first)
    def test_migrates_shell_run_outbox_and_cursor(self):
        shell=ROOT.parent/'shell/reporter.sh'
        (self.dir/'config/background-upload').touch()
        transcript=self.dir/'rollout.jsonl'
        context={'type':'turn_context','payload':{'model':'gpt-6-astra'}}
        record={'type':'token_usage_record','timestamp':'2026-09-10T01:00:00Z','payload':{'response_id':'response','thread_id':'legacy','usage':{'input_tokens':100,'cached_input_tokens':20,'cache_write_input_tokens':10,'output_tokens':5}}}
        transcript.write_text(json.dumps(context)+'\n'+json.dumps(record)+'\n')
        subprocess.run([str(shell),'hook','codex','UserPromptSubmit'],env=self.env,input=json.dumps({'session_id':'legacy','transcript_path':str(transcript)}),text=True,check=True)
        old=json.loads(next((self.dir/'state/outbox').glob('*.json')).read_text())['event']
        self.start()
        self.wait(lambda:len(self.usage())==1)
        self.drain()
        self.assertEqual(self.events()[0],old)
        self.assertEqual(self.usage()[0]['counters'],{'input':70,'output':5,'cache_read':20,'cache_write_5m':10,'cache_write_1h':0})
        self.stop()
        # The Rust cursor is also readable by the old adapter for rollback.
        cursor=next((self.dir/'state/cursors').glob('*.json'))
        self.assertEqual(cursor.stem,hashlib.sha256((old['run_id']+'\n'+str(transcript)).encode()).hexdigest())
        subprocess.run([str(ROOT.parent/'shell/usage.sh'),str(self.dir/'state')],env=self.env,check=True)
        self.assertEqual(list((self.dir/'state/outbox').glob('*.json')),[])
        self.hook(sid='legacy')
        self.start();self.drain()
        self.assertEqual(self.events()[-1]['run_id'],old['run_id'])
    def test_late_codex_discovery_and_response_mode(self):
        self.hook('UserPromptSubmit',sid='late')
        self.start();self.drain()
        folder=self.dir/'codex/archived_sessions';folder.mkdir(parents=True)
        lines=[{'type':'turn_context','payload':{'model':'gpt-6-astra'}},
               {'type':'token_usage_record','timestamp':'2026-09-10T01:00:00Z','payload':{'response_id':'response','usage':{'input_tokens':100,'cached_input_tokens':20,'output_tokens':3}}},
               {'type':'event_msg','timestamp':'2026-09-10T01:00:00Z','payload':{'type':'token_count','info':{'total_token_usage':{'input_tokens':100,'output_tokens':3}}}}]
        (folder/'rollout-late.jsonl').write_text(''.join(json.dumps(line)+'\n' for line in lines))
        self.command('reconcile')
        self.wait(lambda:len(self.usage())==1)
        self.assertEqual(self.usage()[0]['native_record_id'],'response')
        self.assertEqual(self.usage()[0]['model'],'gpt-6-astra')
        self.assertEqual(self.usage()[0]['measurement_kind'],'delta')
    def test_codex_subagent_usage_is_reported_for_its_session(self):
        folder=self.dir/'codex/sessions/2026/09/10'; folder.mkdir(parents=True)
        def rollout(thread,source,tokens):
            meta={'type':'session_meta','payload':{'id':thread,'session_id':'root','source':source}}
            use={'type':'token_usage_record','timestamp':'2026-09-10T00:00:00Z','payload':{'response_id':'r-'+thread,'thread_id':thread,'model':'m','usage':{'input_tokens':tokens}}}
            path=folder/f'rollout-{thread}.jsonl'; path.write_text(json.dumps(meta)+'\n'+json.dumps(use)+'\n'); return path
        spawned=lambda parent:{'subagent':{'thread_spawn':{'parent_thread_id':parent}}}
        main=rollout('root','cli',1); rollout('child',spawned('root'),2); rollout('grandchild',spawned('child'),4)
        other=rollout('stranger',spawned('elsewhere'),8); other.write_text(other.read_text().replace('"root"','"elsewhere"'))
        self.start()
        self.hook('SessionStart',sid='root',transcript_path=str(main))
        self.wait(lambda:len(self.usage())==3); self.drain()
        self.assertEqual({r['native_record_id']:r['counters']['input'] for r in self.usage()},{'r-root':1,'r-child':2,'r-grandchild':4})
        self.assertEqual(len({r['run_id'] for r in self.usage()}),1)
        self.command('reconcile'); time.sleep(.2)
        self.assertEqual(len(self.usage()),3)
    def test_archived_shell_runs_never_reuse_execution_sequences(self):
        shell=ROOT.parent/'shell/reporter.sh'
        (self.dir/'config/background-upload').touch()
        for sid in ('old','current'):
            subprocess.run([str(shell),'hook','codex','Stop'],env=self.env,input=json.dumps({'session_id':sid}),text=True,check=True)
        archived=next((self.dir/'state/history').glob('*.json'))
        old=json.loads(archived.read_text())
        self.assertFalse(old['closed'])
        old['fingerprint']='dead-process';archived.write_text(json.dumps(old))
        self.start();self.drain()
        time.sleep(.15)
        self.assertEqual([e['source_event'] for e in self.events()],['Stop','Stop'])
        self.assertEqual(len({(e['execution_id'],e['sequence']) for e in self.events()}),2)
        self.assertTrue(json.loads(archived.read_text())['closed'])
        self.hook(sid='third');self.drain()
        self.assertEqual([e['source_event'] for e in self.events()],['Stop','Stop','Stop'])
    def test_cached_shell_hook_forwards_to_daemon(self):
        (self.dir/'config/daemon-binary').write_text(str(BIN)+'\n')
        self.start()
        subprocess.run([str(ROOT.parent/'shell/hook.sh'),'codex','Stop'],env=self.env,input=json.dumps({'session_id':'cached'}),text=True,check=True)
        self.drain()
        self.assertEqual(self.events()[0]['native_session_id'],'cached')

    def test_unchanged_local_scans_do_not_contact_collector(self):
        self.start()
        self.wait(lambda: any(p=='/v1/presence' for p,_ in self.requests))
        time.sleep(.1)
        before=len(self.requests)
        self.command('reconcile')
        time.sleep(.15)
        self.command('reconcile')
        time.sleep(.15)
        self.assertEqual(len(self.requests),before)

    def test_missing_transcript_logs_cause_once_and_reports_recovery(self):
        transcript=self.dir/'missing "quoted".jsonl'
        self.hook('SessionEnd',agent='claude',sid='missing-history',transcript_path=str(transcript))
        self.start()
        def diagnostics(prefix):
            text=(self.dir/'daemon.log').read_text()
            return [json.loads(line.split(': ',1)[1]) for line in text.split('\n')[:-1] if line.startswith(prefix+': ')]
        self.wait(lambda:len(diagnostics('usage coverage incomplete'))==1)
        first=diagnostics('usage coverage incomplete')[0]
        self.assertEqual(first['reason'],'transcript_missing')
        self.assertEqual(first['agent'],'claude')
        self.assertEqual(first['native_session_id'],'missing-history')
        self.assertTrue(first['closed'])
        self.assertEqual(first['transcript'],str(transcript))
        for _ in range(2):
            self.command('reconcile')
            time.sleep(.1)
        self.assertEqual(diagnostics('usage coverage incomplete'),[first])
        self.assertFalse((self.dir/'state/usage-ready').exists())
        transcript.write_text('')
        self.command('reconcile')
        self.wait(lambda:len(diagnostics('usage coverage issue cleared'))==1)
        self.assertEqual(diagnostics('usage coverage issue cleared')[0]['reason'],'transcript_found')
        self.wait(lambda:(self.dir/'state/usage-ready').exists())
        transcript.unlink()
        self.command('reconcile')
        self.wait(lambda:len(diagnostics('usage coverage incomplete'))==2)
        self.assertEqual(diagnostics('usage coverage incomplete')[1],first)
        runfile=next((self.dir/'state/runs').glob('*.json'))
        old=time.time()-8*86400;os.utime(runfile,(old,old))
        self.command('reconcile')
        self.wait(lambda:len(diagnostics('usage coverage issue cleared'))==2)
        self.assertEqual(diagnostics('usage coverage issue cleared')[1]['reason'],'outside_retention')

    def test_background_claude_session_is_identified_by_its_versioned_binary(self):
        # Background sessions execute the versioned file directly, so both the
        # session and its host are named after the version instead of "claude".
        agent=self.dir/'share/claude/versions/2.1.345';agent.parent.mkdir(parents=True)
        shutil.copy(shutil.which('sh'),agent)
        (self.dir/'payload.json').write_text(json.dumps({'session_id':'background'}))
        (self.dir/'session.sh').write_text(f'"{BIN}" hook claude UserPromptSubmit <"{self.dir}/payload.json"\necho $$\nread _\n')
        (self.dir/'host.sh').write_text(f'"{agent}" "{self.dir}/session.sh"\ntrue\n')
        host=subprocess.Popen([str(agent),str(self.dir/'host.sh')],env=self.env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
        try:
            session=int(host.stdout.readline())
            self.assertNotEqual(session,host.pid)
            self.start();self.drain()
            [event]=self.events()
            self.assertEqual(event['data']['pid'],session,'the session, not its host process')
            self.wait(lambda:any(r['run_id']==event['run_id'] for path,body in self.requests if path=='/v1/presence' for r in body['runs']))
        finally:
            host.communicate('\n')

    def test_unidentified_run_is_superseded_when_its_session_resumes(self):
        self.orphan_hook('UserPromptSubmit',sid='resumed')
        self.start();self.drain()
        [placeholder]=self.events()
        self.assertEqual(placeholder['data']['pid'],0)
        log=(self.dir/'daemon.log').read_text()
        diagnostic=json.loads(log.split('agent process not identified: ',1)[1].split('\n',1)[0])
        self.assertEqual(diagnostic['native_session_id'],'resumed')
        self.assertIsInstance(diagnostic['ancestry'],list)
        self.assertNotIn('ancestry',placeholder)
        self.hook('UserPromptSubmit',sid='resumed');self.drain()
        # Separate executions have no relative order; the outbox may send either first.
        ended,current=sorted(self.events()[1:],key=lambda e:e['source_event']!='SessionEnd')
        self.assertEqual((ended['run_id'],ended['source_event'],ended['data']['reason']),(placeholder['run_id'],'SessionEnd','superseded'))
        self.assertNotEqual(current['execution_id'],placeholder['execution_id'])
        self.hook('Stop',sid='resumed');self.drain()
        self.assertEqual([e['source_event'] for e in self.events()][3:],['Stop'])

    def test_quiet_unidentified_run_ends_and_later_hooks_reopen_it(self):
        transcript=self.dir/'transcript.jsonl';transcript.write_text('')
        self.orphan_hook('Stop',agent='claude',sid='quiet',transcript_path=str(transcript))
        self.start();self.drain()
        runfile=next((self.dir/'state/runs').glob('*.json'))
        old=time.time()-7*3600
        os.utime(runfile,(old,old))
        self.command('reconcile');time.sleep(.2)
        self.assertEqual(len(self.events()),1,'a growing transcript keeps the run open')
        os.utime(transcript,(old,old))
        self.command('reconcile')
        self.wait(lambda:len(self.events())==2)
        first,ended=self.events()
        self.assertEqual((ended['run_id'],ended['source_event'],ended['data']['reason']),(first['run_id'],'SessionEnd','unidentified_idle'))
        self.orphan_hook('UserPromptSubmit',agent='claude',sid='quiet');self.drain()
        reopened=self.events()[-1]
        self.assertEqual(reopened['execution_id'],first['execution_id'])
        self.assertEqual(reopened['run_generation'],first['run_generation']+1)

    def test_write_ahead_recovery(self):
        dest=self.dir/'state/history/test.json'
        source=self.dir/'state/inbox/committed.json';source.write_text('{}')
        value={'closed':True,'run_id':'recovered','agent':'codex'}
        (self.dir/'state/transaction.json').write_text(json.dumps({'writes':[[str(dest),value]],'delete':str(source)}))
        self.start()
        self.wait(lambda:not (self.dir/'state/transaction.json').exists())
        self.assertEqual(json.loads(dest.read_text()),value)
        self.assertFalse(source.exists())

if __name__=='__main__': unittest.main()
