#!/usr/bin/env python3
"""Independent reference for the odds of the vanity patterns "made only of" and "repeated" (no shared code with the
JavaScript, which runs a state machine over a same-as-before bit): exact counts with whole numbers, the class odds by
binomial sums, the runs by tracking the actual last character.

A 1... address is "1", one more "1" for each leading zero byte of hash160 (z of them), then the base58 digits of the
payload number N = hash160 * 2^32 + checksum, taken as uniform over [0, 2^192). bc1q: the 38 characters after "bc1q",
taken as uniform (the last 6 are the checksum)."""
from fractions import Fraction
from functools import lru_cache
from math import comb
from vanity_ref import ALPHA

BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
CLASS = {'digits': str.isdigit, 'capitals': str.isupper, 'small': str.islower, 'letters': str.isalpha}


def digits_of(n):
    d = []
    while n: n, r = divmod(n, 58); d.append(r)
    return d[::-1]


def p2pkh_odds(lead, free, step, start):
    """Sum over z of the share of N in [256^(23-z), 256^(24-z)) whose characters, after z leading "1"s fed through
    `lead`, finish accepting. free(state, r): how many r-digit tails (any digits) from `state` finish accepting;
    step(state, digit): the state after one digit."""
    total = 0
    state = start
    for z in range(24):
        lo, hi = 256 ** (23 - z), 256 ** (24 - z)

        def below(X):                      # numbers 1 <= n < X that finish accepting
            x, n = digits_of(X), 0
            for D in range(1, len(x)):     # every number with fewer digits than X
                for d in range(1, 58): n += free(step(state, d), D - 1)
            s = state
            for j, xd in enumerate(x):     # numbers with X's digit count: below X at digit j, equal before it
                for d in range(1 if j == 0 else 0, xd): n += free(step(s, d), len(x) - 1 - j)
                s = step(s, xd)
            return n
        total += below(hi) - below(lo)
        state = lead(state)
    return Fraction(total, 2 ** 192)


def only_odds(atype, cls, k):
    """At most k characters after the fixed start outside the class."""
    alpha = ALPHA if atype == 'p2pkh' else BECH
    inside = sum(1 for c in alpha if CLASS[cls](c)); outside = len(alpha) - inside
    if atype == 'p2wpkh':
        return Fraction(sum(comb(38, j) * outside ** j * inside ** (38 - j) for j in range(k + 1)), 32 ** 38)
    one_out = 0 if CLASS[cls]('1') else 1   # a leading "1" (digit 0) is an exception unless the class has digits
    out_d = [0 if CLASS[cls](c) else 1 for c in ALPHA]
    free = lambda e, r: sum(comb(r, j) * outside ** j * inside ** (r - j) for j in range(min(r, k - e) + 1)) if e <= k else 0
    return p2pkh_odds(lambda e: min(k + 1, e + one_out), free, lambda e, d: min(k + 1, e + out_d[d]), 0)


def repeat_odds(atype, run, char=''):
    """`run` equal characters in a row after the fixed start; `char` if given. A state: (last character, run length),
    or 'found'."""
    alpha = ALPHA if atype == 'p2pkh' else BECH
    A = len(alpha)

    def step(s, d):
        if s == 'found': return s
        last, n = s
        n = n + 1 if d == last else 1
        return 'found' if n >= run and (not char or alpha[d] == char) else (d, n)

    @lru_cache(maxsize=None)
    def free(s, r):
        if s == 'found': return A ** r
        if r == 0: return 0
        return sum(free(step(s, d), r - 1) for d in range(A))
    if atype == 'p2wpkh':
        return Fraction(sum(free(step((None, 0), d), 37) for d in range(A)), A ** 38)
    return p2pkh_odds(lambda s: step(s, 0), free, step, (None, 0))


def vectors():
    out = []
    for atype, cls, k in [('p2pkh', 'letters', 0), ('p2pkh', 'capitals', 0), ('p2pkh', 'small', 0), ('p2pkh', 'digits', 0),
                          ('p2pkh', 'digits', 9), ('p2pkh', 'letters', 3), ('p2pkh', 'capitals', 12),
                          ('p2wpkh', 'letters', 0), ('p2wpkh', 'digits', 6), ('p2wpkh', 'small', 2), ('p2wpkh', 'digits', 0)]:
        out.append({'kind': 'only', 'type': atype, 'cls': cls, 'except': k, 'p': float(only_odds(atype, cls, k))})
    for atype, run, char in [('p2pkh', 5, ''), ('p2pkh', 8, ''), ('p2pkh', 9, ''), ('p2pkh', 4, 'z'), ('p2pkh', 3, '1'),
                             ('p2pkh', 2, '1'), ('p2wpkh', 6, ''), ('p2wpkh', 9, ''), ('p2wpkh', 4, 'q')]:
        out.append({'kind': 'repeat', 'type': atype, 'run': run, 'char': char, 'p': float(repeat_odds(atype, run, char))})
    return out


if __name__ == '__main__':
    for v in vectors(): print(v)
