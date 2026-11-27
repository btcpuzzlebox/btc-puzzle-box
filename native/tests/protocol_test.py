#!/usr/bin/env python3
"""Drives the worker (CPU build by default) over its stdin/stdout protocol."""
import json, subprocess, sys, time, threading, queue
from ref import hash160, mul
from vanity_ref import address_of_key, prefix_range, suffix_params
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

# ---- vanity sessions
def vanity(mode, lo, hi, sm, sr, want): w.send(f"vanity {mode} {lo} {hi} {sm} {sr} {want} 100")
def collect(n, timeout=120):
    got = []
    while len(got) < n: got.append(w.wait('vhit', timeout))
    return got
# suffix only: 2 characters
m, r = suffix_params('Ab'); vanity(2, '-', '-', m, r, 3)
hits = collect(3); st = w.wait('stopped', 20)
ok(all(len(h['priv']) == 64 and address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].endswith('Ab') for h in hits), 'suffix search: 3 verified addresses ending in Ab (checked by the Python reference)')
ok(len({h['priv'] for h in hits}) == 3 and all(int(h['priv'], 16) > 2**128 for h in hits), 'keys are distinct, full-size (256-bit) keys')
ok(st['reason'] == 'done' and st['found'] == 3, 'session ends itself after the requested number')
# prefix window (+ suffix): 1Kx...  ending in 'z'
lo, hi = prefix_range('1Kx'); m, r = suffix_params('z')
vanity(1, f'{lo:040x}', f'{hi:040x}', m, r, 2)
hits = collect(2); w.wait('stopped', 20)
ok(all(address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].startswith('1Kx') and h['addr'].endswith('z') for h in hits), 'prefix + suffix search: addresses start with 1Kx and end with z')
lo, hi = prefix_range('1Ma')
vanity(1, f'{lo:040x}', f'{hi:040x}', 0, 0, 1)
h = collect(1)[0]; w.wait('stopped', 20)
ok(h['addr'].startswith('1Ma') and address_of_key(int(h['priv'], 16)) == h['addr'], 'prefix-only search works')
# long search reports progress and stops on request
m, r = suffix_params('abcdef'); vanity(2, '-', '-', m, r, 1)
p = w.wait('progress', 30); ok(p.get('kind') == 'vanity' and int(p['total']) > 0, f"vanity progress events: total={p['total']}")
w.send('stop'); s = w.wait('stopped', 20); ok(s['reason'] == 'stop', 'vanity search stops on request')
# validation
for bad, why in [("vanity 3 - - 10 1 1 100", 'unknown mode'), ("vanity 2 - - 0 0 1 100", 'suffix-only without suffix'), ("vanity 1 zz zz 0 0 1 100", 'bad window'),
                 (f"vanity 1 {'f'*40} {'0'*40} 0 0 1 100", 'inverted window'), ("vanity 2 - - 58 99 1 100", 'residue >= modulus'), ("vanity 2 - - 58 1 0 100", 'want 0'),
                 ("vanity 2 - - 58 1 5000 100", 'want too big'), ("vanity 2 - - 99999999999999999 1 1 100", 'modulus too big')]:
    w.send(bad); e = w.wait('error', 5); ok('bad vanity' in e['msg'], f'rejected: {why}')
# the puzzle search still finds its key after vanity sessions (the base offset is reset to zero)
w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100"); h = w.wait('hit', 60); ok(int(h['priv'], 16) == key, 'puzzle search unaffected after vanity sessions')
w.wait('stopped', 10)

# parent exit (stdin closed) must terminate the worker even mid-search
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.wait('progress', 30)
w.p.stdin.close(); rc = w.p.wait(timeout=15); ok(rc == 0, f'worker exits when parent closes stdin (rc={rc})')
print('ALL PROTOCOL TESTS PASSED')
