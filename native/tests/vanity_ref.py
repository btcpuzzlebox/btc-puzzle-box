#!/usr/bin/env python3
"""Independent reference for the vanity-address maths (no shared code with the C++ or the JavaScript)."""
import hashlib
from ref import hash160

ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

def b58encode(b):
    n = int.from_bytes(b, 'big'); s = ''
    while n: n, r = divmod(n, 58); s = ALPHA[r] + s
    return '1' * (len(b) - len(b.lstrip(b'\0'))) + s

def payload(h160):
    p = b'\0' + h160
    return p + hashlib.sha256(hashlib.sha256(p).digest()).digest()[:4]

def address(h160): return b58encode(payload(h160))

def address_of_key(k): return address(hash160(k))

def b58num(s):
    n = 0
    for ch in s: n = n * 58 + ALPHA.index(ch)
    return n

def digits58(n):
    d = 0
    while n: n //= 58; d += 1
    return d

def prefix_range(prefix):
    """Inclusive hash160 window [lo, hi] (as integers) holding every 34-char-class address that starts with `prefix`,
    or None if no address can. Addresses of the rarer shorter encoding are not covered (the GPU just skips them)."""
    assert prefix[0] == '1'
    z = len(prefix) - len(prefix.lstrip('1'))
    rest = prefix[z:]
    top = 256 ** (25 - z) - 1
    D = digits58(top)
    m = len(rest)
    if m > D: return None
    lo = b58num(rest + '1' * (D - m)); hi = b58num(rest + 'z' * (D - m))
    lo = max(lo, 58 ** (D - 1), 256 ** (24 - z)); hi = min(hi, 58 ** D - 1, top)
    if lo > hi: return None
    return lo >> 32, hi >> 32

def suffix_params(suffix):
    k = len(suffix)
    return 58 ** k, b58num(suffix)


import itertools

def case_variants(text):
    """Every spelling of `text` whose letters are valid base58 in either case (the first character '1' is a digit)."""
    opts = []
    for ch in text:
        v = {c for c in {ch.lower(), ch.upper()} if c in ALPHA}
        if not v: return []
        opts.append(sorted(v))
    return [''.join(t) for t in itertools.product(*opts)]

def prefix_windows_ci(prefix):
    """Merged hash160 windows covering every case spelling of the prefix (prefix[0] must be '1')."""
    ws = []
    for v in case_variants(prefix[1:]):
        r = prefix_range('1' + v)
        if r: ws.append(r)
    ws.sort(); out = []
    for lo, hi in ws:
        if out and lo <= out[-1][1] + 1: out[-1] = (out[-1][0], max(out[-1][1], hi))
        else: out.append((lo, hi))
    return out

def suffix_residues_ci(suffix):
    return sorted({b58num(v) for v in case_variants(suffix)}), 58 ** len(suffix)
