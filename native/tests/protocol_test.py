#!/usr/bin/env python3
"""Drives the worker (CPU build by default) over its stdin/stdout protocol."""
import json, subprocess, sys, time, threading, queue
from ref import hash160, mul
import bech32_ref as B
from vanity_ref import address_of_key, prefix_range, suffix_params, prefix_windows_ci, suffix_residues_ci
BIN = sys.argv[1] if len(sys.argv) > 1 else './worker_cpu'
ARGS = ['--threads', '8', '--chunk-batches', '2']

class W:
    def __init__(self, extra=()):
        self.p = subprocess.Popen([BIN] + ARGS + list(extra), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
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
r = w.wait('ready'); READY = r; ENGINE = r['engine']; ok(r['engine'] in ('cpu', 'cuda') and 'known-answer' in r['selftest'], f"ready: {r['gpu']} / {r['selftest']}")
ok(r['patterns'] is True, 'ready says this build runs pattern searches')
# an unknown command is answered, not ignored: an app newer than its worker must hear that nothing started
w.send('frobnicate 1 2'); e = w.wait('error', 5); ok(e['msg'] == 'unknown command: frobnicate' and e['cmd'] == 'frobnicate', 'an unknown command is answered with an error naming it')
w.send('a"b\\c'); e = w.wait('error', 5); ok(e['cmd'] == 'a"b\\c', 'its word comes back as valid JSON, quote and backslash included')

key = 0x6ff95d5675a4be277e
pkh = hash160(key).hex()
w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100")
h = w.wait('hit'); ok(int(h['priv'], 16) == key, f"hit found through protocol: priv={h['priv']}")
s = w.wait('stopped'); ok(s['reason'] == 'hit', 'session stops itself after a hit')

# not-in-range target: runs, reports progress, then stop works promptly
other = hash160(key + 10**9).hex()
w.send(f"start {key-5000:x} {key+5000:x} {other} 100")
p = w.wait('progress', 30); ok(int(p['total']) > 0 and p['span'] == str(16 * int(r['batchKeys'])), f"progress events: total={p['total']} span={p['span']}")
t0 = time.time(); w.send('stop'); s = w.wait('stopped', 20); ok(time.time() - t0 < 10, f"stop honoured in {time.time()-t0:.2f}s ({s['reason']})")

# rapid stop+start must run the NEW session (regression for the stop/start race)
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.send('stop'); w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100")
h = w.wait('hit', 60); ok(int(h['priv'], 16) == key, 'rapid stop+start runs the new session and finds the key')

# validation
w.send('start zz 10 abc 100'); e = w.wait('error', 5); ok('bad start' in e['msg'] and e['cmd'] == 'start', 'malformed start rejected')
w.send(f"start 1000 2000 {pkh} 100"); e = w.wait('error', 5); ok('2^16' in e['msg'], 'range below 2^16 refused')
low = 0x10100; lpkh = hash160(low).hex()
w.send(f"start 10000 {0x10000+20000:x} {lpkh} 100"); h = w.wait('hit', 60); ok(int(h['priv'], 16) == low, 'a low key (just above 2^16) is found'); w.wait('stopped', 10)
w.send(f"start {key-5000:x} {key-4900:x} {pkh} 100"); e = w.wait('error', 5); ok('smaller than one chunk' in e['msg'], 'range smaller than a chunk refused')

# ---- stop/start event hygiene (no stale or duplicate 'stopped' events)
def drain(t=1.0):
    out = []; end = time.time() + t
    while time.time() < end:
        try: m = w.q.get(timeout=0.2)
        except queue.Empty: continue
        if m is None: break
        out.append(m)
    return out
drain(0.5)
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.wait('progress', 30)
w.send('stop'); ev = [m for m in drain(1.5) if m['ev'] == 'stopped']
ok(len(ev) == 1 and ev[0]['reason'] == 'stop', f"one stop produces exactly ONE stopped event ({[e['reason'] for e in ev]})")
w.send('stop'); ev = [m for m in drain(1.0) if m['ev'] == 'stopped']
ok(len(ev) == 1 and ev[0]['reason'] == 'idle', 'a stop while idle answers once with idle')
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.wait('progress', 30)
w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100")
evs = []; h = None; end = time.time() + 60
while time.time() < end and h is None:
    m = w.q.get(timeout=30)
    if m['ev'] == 'stopped': evs.append(m['reason'])
    if m['ev'] == 'hit': h = m
ok(h is not None and evs[:1] == ['superseded'], f"replacing a running search reports it as superseded, then the new one runs ({evs})")
w.wait('stopped', 10); drain(0.5)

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
# One base, one address: two keys found in the same chunk differ by less than the chunk, so whoever holds one could work
# out the other. 'z' matches about 70 keys of each 4112-key chunk here, so without a fresh base all 5 would share one.
m, r = suffix_params('z'); vanity(2, '-', '-', m, r, 5)
ks = [int(h['priv'], 16) for h in collect(5)]; w.wait('stopped', 20)
ok(all(abs(a - b) > 2**64 for i, a in enumerate(ks) for b in ks[i + 1:]), 'every address found comes from its own random base: no two keys within 2^64 of each other')
# prefix window (+ suffix): 1Kx...  ending in 'z'
lo, hi = prefix_range('1Kx'); m, r = suffix_params('z')
vanity(1, f'{lo:040x}', f'{hi:040x}', m, r, 2)
hits = collect(2); w.wait('stopped', 20)
ok(all(address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].startswith('1Kx') and h['addr'].endswith('z') for h in hits), 'prefix + suffix search: addresses start with 1Kx and end with z')
lo, hi = prefix_range('1Ma')
vanity(1, f'{lo:040x}', f'{hi:040x}', 0, 0, 1)
h = collect(1)[0]; w.wait('stopped', 20)
ok(h['addr'].startswith('1Ma') and address_of_key(int(h['priv'], 16)) == h['addr'], 'prefix-only search works')
# case-insensitive sets through `vanityset`: prefix "1ma" (any case) + suffix "z" (any case)
ws = prefix_windows_ci('1ma'); res, mod = suffix_residues_ci('z')
wl = ' '.join(f'{l:040x} {u:040x}' for l, u in ws); rl = ' '.join(str(r) for r in res)
w.send(f"vanityset 1 3 100 {mod} {len(ws)} {len(res)} {wl} {rl}")
hits = collect(3); st = w.wait('stopped', 20)
ok(all(address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].lower().startswith('1ma') and h['addr'].lower().endswith('z') for h in hits), f"vanityset: prefix+suffix ignoring case ({[h['addr'] for h in hits]})")
ok(st['reason'] == 'done' and st['found'] == 3, 'vanityset session ends after the requested number')
for bad, why in [("vanityset 1 1 100 0 0 0", 'prefix mode without a window'), ("vanityset 2 1 100 58 1 1 " + '0'*40 + ' ' + '1'*40 + ' 3', 'suffix mode with a window'),
                 ("vanityset 2 1 100 58 0 1 99", 'remainder >= modulus'), ("vanityset 1 1 100 0 1 0 " + 'f'*40 + ' ' + '0'*40, 'inverted window'),
                 ("vanityset 1 1 100 0 33 0", 'too many windows'), ("vanityset 2 1 100 58 0 65 " + ' '.join(['1']*65), 'too many remainders'),
                 ("vanityset 1 1 100 0 1 0 " + '0'*40 + ' ' + '1'*40 + ' 7', 'trailing junk'), ("vanityset 2 1 100 0 0 0", 'suffix mode without a suffix')]:
    w.send(bad); e = w.wait('error', 5); ok('bad vanity' in e['msg'] and e['cmd'] == 'vanityset', f'vanityset rejected: {why}')
# long search reports progress and stops on request
m, r = suffix_params('abcdef'); vanity(2, '-', '-', m, r, 1)
p = w.wait('progress', 30); ok(p.get('kind') == 'vanity' and int(p['total']) > 0, f"vanity progress events: total={p['total']}")
w.send('stop'); s = w.wait('stopped', 20); ok(s['reason'] == 'stop', 'vanity search stops on request')
# validation
for bad, why in [("vanity 3 - - 10 1 1 100", 'unknown mode'), ("vanity 2 - - 0 0 1 100", 'suffix-only without suffix'), ("vanity 1 zz zz 0 0 1 100", 'bad window'),
                 (f"vanity 1 {'f'*40} {'0'*40} 0 0 1 100", 'inverted window'), ("vanity 2 - - 58 99 1 100", 'residue >= modulus'), ("vanity 2 - - 58 1 0 100", 'want 0'),
                 ("vanity 2 - - 58 1 5000 100", 'want too big'), ("vanity 2 - - 99999999999999999 1 1 100", 'modulus too big')]:
    w.send(bad); e = w.wait('error', 5); ok('bad vanity' in e['msg'], f'rejected: {why}')
# ---- bech32 (bc1q) sessions through `vanitybech`, checked by the independent Python bech32 reference
def bech(mode, wins, rows, want):
    wl = ' '.join(f'{l:040x} {u:040x}' for l, u in wins); rl = ' '.join(f'{r:040x} {b}' for r, b in rows)
    w.send(' '.join(x for x in [f"vanitybech {mode} {want} 100 {len(wins)} {len(rows)}", wl, rl] if x))
hits = (bech(3, [], B.suffix_rows('k2'), 2), collect(2))[1]; st = w.wait('stopped', 20)
ok(all(B.address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].startswith('bc1q') and h['addr'].endswith('k2') for h in hits), f"bech32 suffix search: bc1q...k2 ({[h['addr'] for h in hits]})")
ok(st['reason'] == 'done' and st['found'] == 2 and all(int(h['priv'], 16) > 2**128 for h in hits), 'bech32 suffix session: full-size keys, ends after the requested number')
hits = (bech(1, [B.prefix_window('xy')], [], 2), collect(2))[1]; w.wait('stopped', 20)
ok(all(B.address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].startswith('bc1qxy') for h in hits), f"bech32 prefix search: bc1qxy... ({[h['addr'] for h in hits]})")
hits = (bech(1, [B.prefix_window('m')], B.suffix_rows('a9'), 1), collect(1))[1]; w.wait('stopped', 20)
ok(all(B.address_of_key(int(h['priv'], 16)) == h['addr'] and h['addr'].startswith('bc1qm') and h['addr'].endswith('a9') for h in hits), f"bech32 prefix + suffix: bc1qm...a9 ({[h['addr'] for h in hits]})")
W0, R0 = f"{0:040x} {2**150:040x}", f"{1:040x} 1"
for bad, why in [(f"vanitybech 2 1 100 0 1 {R0}", 'mode 2 is not bech32'), (f"vanitybech 3 1 100 0 0", 'suffix mode without rows'),
                 (f"vanitybech 3 1 100 1 1 {W0} {R0}", 'suffix mode with a window'), (f"vanitybech 1 1 100 0 0", 'prefix mode without a window'),
                 (f"vanitybech 3 1 100 0 1 {0:040x} 1", 'empty row'), (f"vanitybech 3 1 100 0 1 {1:040x} 2", 'bit not 0/1'),
                 (f"vanitybech 3 1 100 0 61 " + ' '.join([f"{1:040x} 0"] * 61), 'too many rows'), (f"vanitybech 3 1 100 0 1 {R0} 7", 'trailing junk'),
                 (f"vanitybech 3 1 100 0 2 {R0}", 'missing row'), (f"vanitybech 1 1 100 1 0 {2**150:040x} {0:040x}", 'inverted window'),
                 (f"vanitybech 3 0 100 0 1 {R0}", 'want 0')]:
    w.send(bad); e = w.wait('error', 5); ok('bad vanity' in e['msg'], f'vanitybech rejected: {why}')
# ---- pattern machines through `vanitydfa` (src/dfa.h). The machines are written here, apart from app/src/vanity-dfa.js,
# and every address found is checked by the Python references.
from vanity_ref import ALPHA
def dfa(atype, want, cut, rep, n, nsym, start, accept, cls, nxt, duty=100):
    w.send(f"vanitydfa {atype} {want} {duty} {cut} {rep} {n} {nsym} {start} {''.join(map(str, accept))} {cls} {''.join(f'{x:02x}' for x in nxt)}")
def only_machine(alpha, inside, k):   # at most k characters after the fixed start outside `inside`; state = how many so far
    nxt = [t for e in range(k + 2) for t in (e, min(e + 1, k + 1))]
    return k + 2, 2, 0, [1] * (k + 1) + [0], ''.join('00' if ch in inside else '01' for ch in alpha), nxt
def run_machine(run):                 # `run` equal characters in a row (rep mode: symbol 1 = same as the one before)
    nxt = [t for r in range(run + 1) for t in ((run, run) if r == run else (1, r + 1) if r else (1, 1))]
    return run + 1, 2, 0, [0] * run + [1], '-', nxt
outside = lambda a, inside: sum(1 for ch in a if ch not in inside)
has_run = lambda a, run: any(len(set(a[i:i + run])) == 1 for i in range(len(a) - run + 1))
LETTERS = ''.join(ch for ch in ALPHA if ch.isalpha())
for cut in (0, 7, 8):
    dfa(0, 2, cut, 0, *only_machine(ALPHA, LETTERS, 1))
    hits = collect(2); st = w.wait('stopped', 20)
    ok(all(address_of_key(int(h['priv'], 16)) == h['addr'] and outside(h['addr'][1:], LETTERS) <= 1 for h in hits) and st['found'] == 2,
       f"pattern: letters with at most 1 other, early stop after all but {cut} digits ({[h['addr'] for h in hits]})")
dfa(0, 2, 7, 1, *run_machine(3))
hits = collect(2); w.wait('stopped', 20)
ok(all(address_of_key(int(h['priv'], 16)) == h['addr'] and has_run(h['addr'][1:], 3) for h in hits), f"pattern: 3 in a row ({[h['addr'] for h in hits]})")
BDIG = ''.join(ch for ch in B.CHARSET if ch.isdigit())
for cut in (0, 6):
    dfa(1, 2, cut, 0, *only_machine(B.CHARSET, B.CHARSET.translate({ord(d): None for d in BDIG}), 6))
    hits = collect(2); w.wait('stopped', 20)
    ok(all(B.address_of_key(int(h['priv'], 16)) == h['addr'] and outside(h['addr'][4:], BDIG) >= 32 for h in hits),
       f"pattern: bc1q with at most 6 digits, cut {cut} ({[h['addr'] for h in hits]})")
dfa(1, 2, 0, 1, *run_machine(4))
hits = collect(2); w.wait('stopped', 20)
ok(all(B.address_of_key(int(h['priv'], 16)) == h['addr'] and has_run(h['addr'][4:], 4) for h in hits), f"pattern: bc1q, 4 in a row ({[h['addr'] for h in hits]})")
CAPS = ''.join(ch for ch in ALPHA if ch.isupper())
dfa(0, 1, 8, 0, *only_machine(ALPHA, CAPS, 0))
p = w.wait('progress', 30); ok(p.get('kind') == 'vanity' and int(p['total']) > 0, 'a long pattern search reports progress')
w.send('stop'); s = w.wait('stopped', 20); ok(s['reason'] == 'stop', 'and stops on request')
G = only_machine(ALPHA, LETTERS, 1)
def line(atype=0, want=1, duty=100, cut=8, rep=0, n=G[0], nsym=G[1], start=0, acc=None, cls=G[4], nxt=None, extra=''):
    acc = ''.join(map(str, G[3])) if acc is None else acc
    nxt = ''.join(f'{x:02x}' for x in G[5]) if nxt is None else nxt
    return f"vanitydfa {atype} {want} {duty} {cut} {rep} {n} {nsym} {start} {acc} {cls} {nxt}{extra}"
w.send(line(want=1, cut=0)); collect(1); w.wait('stopped', 20)   # the line builder itself makes a good command
for bad, why in [(line(atype=2), 'address type 2'), (line(cut=6), 'cut 6 on a 1... address'), (line(atype=1, cls='00' * 32, cut=7), 'cut 7 on bc1q'),
                 (line(atype=1, cut=6), 'a 58-character class on bc1q'), (line(rep=1), 'rep with classes'), (line(cls='-'), 'no classes without rep'),
                 (line(rep=1, cls='-', nsym=3, nxt='00' * 9), 'rep with 3 symbols'), (line(n=0, acc='', nxt=''), 'no states'),
                 (line(n=257, acc='0' * 257, nxt='00' * 514), 'too many states'), (line(start=3), 'start past the states'),
                 (line(acc='11'), 'accept too short'), (line(acc='120'), 'accept not 0/1'), (line(cls=G[4][:-2]), 'classes too short'),
                 (line(cls=G[4][:-2] + '02'), 'class past the symbols'), (line(nxt=''.join(f'{x:02x}' for x in G[5][:-1])), 'next table too short'),
                 (line(nxt=''.join(f'{x:02x}' for x in G[5][:-1]) + '04'), 'next state past the states'), (line(nxt='zz' * 6), 'next not hex'),
                 (line(extra=' 7'), 'trailing junk'), (line(want=0), 'want 0'), (line(want=1001), 'want too big'), (line(duty=0), 'duty 0')]:
    w.send(bad); e = w.wait('error', 5); ok('bad vanity' in e['msg'] and e['cmd'] == 'vanitydfa', f'vanitydfa rejected: {why}')
# the puzzle search still finds its key after vanity sessions (the base offset is reset to zero)
w.send(f"start {key-5000:x} {key+5000:x} {pkh} 100"); h = w.wait('hit', 60); ok(int(h['priv'], 16) == key, 'puzzle search unaffected after vanity sessions')
w.wait('stopped', 10)

# parent exit (stdin closed) must terminate the worker even mid-search
w.send(f"start {key-5000:x} {key+5000:x} {other} 100"); w.wait('progress', 30)
w.p.stdin.close(); rc = w.p.wait(timeout=15); ok(rc == 0, f'worker exits when parent closes stdin (rc={rc})')

# ---- CPU build only: --list-devices, and --cpu-threads must not change a single result
if ENGINE == 'cpu':
    d = json.loads(subprocess.run([BIN, '--list-devices'], capture_output=True, text=True, timeout=30).stdout)['devices']
    ok(len(d) == 1 and d[0]['cpu'] is True and d[0]['vendor'] == 'cpu' and d[0]['name'] and d[0]['cores'] >= 1, f"--list-devices: one CPU device ({d[0]['name']}, {d[0]['cores']} cores)")
    near = pkh[:-2] + f"{int(pkh[-2:], 16) ^ 0xff:02x}"   # the planted key matches all but the last 8 bits: a closest call of 152 bits or more
    def cpu_run(n):
        x = W(['--cpu-threads', str(n)]); rd = x.wait('ready'); ok(rd['engine'] == 'cpu', f'cpu worker ready with --cpu-threads {n}')
        x.send(f"start {key-5000:x} {key+5000:x} {pkh} 100"); hit = x.wait('hit', 120); x.wait('stopped', 20)
        x.send(f"start {key-5000:x} {key+5000:x} {near} 100"); cc = x.wait('cc', 120); x.send('stop'); x.wait('stopped', 20)
        x.p.stdin.close(); x.p.wait(timeout=15); return hit['priv'], (cc['priv'], cc['bits'])
    one, four = cpu_run(1), cpu_run(4)
    ok(int(one[0], 16) == key and one == four, f'--cpu-threads 1 and 4: same hit and same closest call ({one[1]})')
    # the ready message names the paths; the portable ones (--no-accel, or PUZZLEBOX_CPU_PORTABLE=1) give the same hit and closest call
    PATHS = {'portable', 'sha_ni', 'mulx', 'sha_ni,mulx'}
    ok(READY['cpuPaths'] in PATHS, f"ready lists the CPU paths in use: {READY['cpuPaths']}")
    def accel_run(extra, env=None, n=2):
        import os
        x = W(['--cpu-threads', str(n)] + extra) if env is None else None
        if x is None:
            old = dict(os.environ); os.environ.update(env)
            try: x = W(['--cpu-threads', str(n)] + extra)
            finally: os.environ.clear(); os.environ.update(old)
        rd = x.wait('ready')
        x.send(f"start {key-5000:x} {key+5000:x} {pkh} 100"); hit = x.wait('hit', 120); x.wait('stopped', 20)
        x.send(f"start {key-5000:x} {key+5000:x} {near} 100"); cc = x.wait('cc', 120); x.send('stop'); x.wait('stopped', 20)
        x.p.stdin.close(); x.p.wait(timeout=15); return rd['cpuPaths'], (hit['priv'], cc['priv'], cc['bits'])
    pa, ra = accel_run([]); pb, rb = accel_run(['--no-accel']); pc, rc = accel_run([], {'PUZZLEBOX_CPU_PORTABLE': '1'})
    ok(pb == 'portable' and pc == 'portable', '--no-accel and PUZZLEBOX_CPU_PORTABLE=1 report "portable"')
    ok(ra == rb == rc and int(ra[0], 16) == key, f'default and portable paths ({pa} / {pb}): same hit and same closest call ({ra[2]} bits)')
    # one fixed set of logical threads: 1, 7 and 15 OS threads (equal and unequal slices) all give the same result
    def run_threads(n, extra):
        x = W(['--cpu-threads', str(n)] + extra); x.wait('ready')
        x.send(f"start {key-5000:x} {key+5000:x} {pkh} 100"); hit = x.wait('hit', 120); x.wait('stopped', 20)
        x.send(f"start {key-5000:x} {key+5000:x} {near} 100"); cc = x.wait('cc', 120); x.send('stop'); x.wait('stopped', 20)
        x.p.stdin.close(); x.p.wait(timeout=15); return hit['priv'], (cc['priv'], cc['bits'])
    for extra in ([], ['--threads', '9']):
        res = [run_threads(n, extra) for n in (1, 7, 15)]
        ok(res[0] == res[1] == res[2] and int(res[0][0], 16) == key, f"--cpu-threads 1, 7 and 15 ({' '.join(extra) or '8 threads'}): same hit and same closest call ({res[0][1]})")
    # the work is split evenly: the default logical thread count is a multiple of the OS threads
    def logical(n):
        out = subprocess.run([BIN, '--selftest-only', '--cpu-threads', str(n)], capture_output=True, text=True, timeout=60).stdout.splitlines()
        return [json.loads(l) for l in out if '"ready"' in l][0]['threads']
    sizes = {n: logical(n) for n in (1, 7, 15, 16)}
    ok(all(t % n == 0 and t >= 64 and t - 64 < n for n, t in sizes.items()), f'default logical threads are a multiple of --cpu-threads: {sizes}')
print('ALL PROTOCOL TESTS PASSED')
