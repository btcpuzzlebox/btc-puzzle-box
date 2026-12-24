#!/usr/bin/env python3
"""Cross-language vectors: the Python reference's prefix windows, suffix parameters and pattern odds, for the JavaScript to match."""
import json, random, sys
from ref import hash160
from vanity_ref import address, prefix_range, suffix_params, prefix_windows_ci, suffix_residues_ci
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
out['ci_prefix'] = [{'p': p, 'w': [[f'{l:040x}', f'{u:040x}'] for l, u in prefix_windows_ci(p)]} for p in ['1bit', '1Bit', '1kRaCk', '1abc', '1xyz', '1Zz', '1ilo', '1QQ', '1LoVe']]
out['ci_suffix'] = [{'s': x, 'mod': str(suffix_residues_ci(x)[1]), 'res': [str(r) for r in suffix_residues_ci(x)[0]]} for x in ['ab', 'Kr4ck', 'xyz', 'iO0'[:1], 'lo', 'Io']]
import bech32_ref as B
out['bech32'] = {
  'prefix': [{'p': p, 'w': [f'{l:040x}', f'{u:040x}']} for p in ['q', 'xy', 'kr4ck', 'w508d6', 'llllllllllll'] for l, u in [B.prefix_window(p)]],
  'suffix': [{'s': x, 'rows': [[f'{r:040x}', b] for r, b in B.suffix_rows(x)]} for x in ['q', 'k2', 'kr4ck', 'lllll3', '0000000', 'x8gf2tvdw0s3']],
  'addr': [],
}
for i in range(40):
    k = random.randrange(2**60, 2**120); h = hash160(k)
    out['bech32']['addr'].append({'k': f'{k:x}', 'h': h.hex(), 'a': B.address(h)})
# odds of "made only of" and "repeated" patterns (vanity_odds_ref.py: exact counts, written apart from the JavaScript)
import vanity_odds_ref
out['odds'] = vanity_odds_ref.vectors()
json.dump(out, open(sys.argv[1], 'w'), indent=1)
print('wrote', sys.argv[1])
