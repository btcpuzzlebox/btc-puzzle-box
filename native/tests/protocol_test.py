#!/usr/bin/env python3
"""Drives the worker (CPU build by default) over its stdin/stdout protocol."""
import json, subprocess, sys, time, threading, queue
from ref import hash160
BIN = sys.argv[1] if len(sys.argv) > 1 else './worker_cpu'
ARGS = ['--threads', '8', '--chunk-batches', '2']

class W:
    def __init__(self):
        self.p = subprocess.Popen([BIN] + ARGS, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        self.q = queue.Queue()
        threading.Thread(target=self._rd, daemon=True).start()
    def _rd(self):
        for line in self.p.stdout: self.q.put(json.loads(line))
        self.q.put(None)
    def send(self, s): self.p.stdin.write(s + '\n'); self.p.stdin.flush()
    def wait(self, ev, timeout=60):
        end = time.time() + timeout
        while time.time() < end:
            try: m = self.q.get(timeout=1)
            except queue.Empty: continue
            if m is None: raise SystemExit('worker exited early')
            if m['ev'] == ev: return m
        raise SystemExit(f'timeout waiting for {ev}')

ok = lambda c, msg: (print(('PASS ' if c else 'FAIL ') + msg), None if c else sys.exit(1))
w = W()
r = w.wait('ready'); ok(r['engine'] in ('cpu', 'cuda') and 'known-answer' in r['selftest'], f"ready: {r['gpu']} / {r['selftest']}")

key = 0x6ff95d5675a4be277e
pkh = hash160(key).hex()
w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100")
h = w.wait('hit'); ok(int(h['priv'], 16) == key, f"hit found through protocol: priv={h['priv']}")
s = w.wait('stopped'); ok(s['reason'] == 'hit', 'session stops itself after a hit')

# not-in-range target: runs, reports progress, then stop works promptly
other = hash160(key + 10**9).hex()
w.send(f"start {key-5000:x} {key+5000:x} {other} 100")
p = w.wait('progress', 30); ok(int(p['total']) > 0 and p['span'] == '4112', f"progress events: total={p['total']} span={p['span']}")
t0 = time.time(); w.send('stop'); s = w.wait('stopped', 20); ok(time.time() - t0 < 10, f"stop honoured in {time.time()-t0:.2f}s ({s['reason']})")

# rapid stop+start must run the NEW session (regression for the stop/start race)
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.send('stop'); w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100")
h = w.wait('hit', 60); ok(int(h['priv'], 16) == key, 'rapid stop+start runs the new session and finds the key')

# validation
w.send('start zz 10 abc 100'); e = w.wait('error', 5); ok('bad start' in e['msg'], 'malformed start rejected')
w.send(f"start 1000 2000 {pkh} 100"); e = w.wait('error', 5); ok('2^50' in e['msg'], 'range below 2^50 refused')
w.send(f"start {key-5000:x} {key-4900:x} {pkh} 100"); e = w.wait('error', 5); ok('smaller than one chunk' in e['msg'], 'range smaller than a chunk refused')

# parent exit (stdin closed) must terminate the worker even mid-search
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.wait('progress', 30)
w.p.stdin.close(); rc = w.p.wait(timeout=15); ok(rc == 0, f'worker exits when parent closes stdin (rc={rc})')
print('ALL PROTOCOL TESTS PASSED')
