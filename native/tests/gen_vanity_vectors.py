#!/usr/bin/env python3
"""Cross-language vectors: the Python reference's prefix windows and suffix parameters, for the JavaScript to match."""
import json, random, sys
from ref import hash160
from vanity_ref import address, prefix_range, suffix_params
random.seed(2026)
out = {'prefix': [], 'suffix': [], 'addr': []}
prefixes = ['1A', '1B', '1Bit', '1Q', '1QQQ', '1R', '1Z', '1abc', '11', '112', '1111', '11111111', '1Kr', '1Satoshi', '1LoveYou', '1zzzzzzzzzzzzz', '1' + '2' * 33, '1' + '2' * 34]
for p in prefixes:
    r = prefix_range(p)
    out['prefix'].append({'p': p, 'r': None if r is None else [f'{r[0]:040x}', f'{r[1]:040x}']})
for s in ['a', 'Ab', 'xyz', 'Kr4ck', 'ZZZZZZZ', '1111', '9']:
    m, r = suffix_params(s); out['suffix'].append({'s': s, 'mod': str(m), 'res': str(r)})
for i in range(60):
    k = random.randrange(2**60, 2**120); h = hash160(k)
    a = address(h)
    # the window for a prefix of THIS address must contain its hash160 (when it is in the 34-char class)
    p = a[:random.randint(2, 7)]
    out['addr'].append({'h': h.hex(), 'a': a, 'p': p})
json.dump(out, open(sys.argv[1], 'w'), indent=1)
print('wrote', sys.argv[1])
