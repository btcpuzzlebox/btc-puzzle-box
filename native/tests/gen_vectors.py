#!/usr/bin/env python3
"""Generate known-answer vectors from the independent Python reference."""
import hashlib, random, sys
from ref import *
random.seed(int(sys.argv[2]) if len(sys.argv) > 2 else 1234)
out = open(sys.argv[1] if len(sys.argv) > 1 else 'vectors.txt', 'w')
h = lambda v, n=64: format(v, '0%dx' % n)
edge = [0, 1, 2, 3, P - 1, P - 2, P - 3, 2**255, 2**255 - 1, 2**128, 2**64, 2**64 - 1, 2**192, 2**32, 2**32 + 977, (P - 1) // 2,
        0xFFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF0000000000000000 % P]
rnd = lambda: random.randrange(P)
vals = edge + [rnd() for _ in range(3000)]
for i in range(6000):
    a, b = random.choice(vals), random.choice(vals)
    out.write(f"MUL {h(a)} {h(b)} {h(a*b%P)}\n")
    out.write(f"ADD {h(a)} {h(b)} {h((a+b)%P)}\n")
    out.write(f"SUB {h(a)} {h(b)} {h((a-b)%P)}\n")
    out.write(f"NEG {h(a)} {h((-a)%P)}\n")
for a in edge[1:] + [rnd() for _ in range(300)]:
    out.write(f"INV {h(a)} {h(inv(a))}\n")
ks = [1, 2, 3, 7, 2**70, 2**71 - 1, 2**70 + 1, N - 1, N - 2, 2**255, 2**128 + 12345] + \
     [random.randrange(2**70, 2**71) for _ in range(60)] + [random.randrange(1, N) for _ in range(40)]
for k in ks:
    x, y = mul(k)
    out.write(f"PT {h(k)} {h(x)} {h(y)}\n")
    pub = bytes([2 + (y & 1)]) + x.to_bytes(32, 'big')
    sha = hashlib.sha256(pub).digest()
    out.write(f"SHA33 {2 + (y & 1)} {h(x)} {sha.hex()}\n")
    out.write(f"RMD32 {sha.hex()} {hashlib.new('ripemd160', sha).hexdigest()}\n")
    out.write(f"H160 {h(k)} {hash160(k).hex()}\n")
for _ in range(300):   # extra hash-only vectors with random x / prefixes
    x = rnd(); pre = random.choice([2, 3])
    pub = bytes([pre]) + x.to_bytes(32, 'big'); sha = hashlib.sha256(pub).digest()
    out.write(f"SHA33 {pre} {h(x)} {sha.hex()}\n")
    r = random.randbytes(32)
    out.write(f"RMD32 {r.hex()} {hashlib.new('ripemd160', r).hexdigest()}\n")
# crafted additions whose raw sum lands in [p, 2^256): no carry out, but still needs the p-subtraction
pairs = [(P - 1 - k, 1 + k) for k in range(25)] + [(P - 1, 2**256 - P), (2**256 - P, P - 1), (P - 1, 2**33), ((P - 1) // 2, (P - 1) // 2 + 1)]
pairs += [(x, P - x) for x in (1, 2, 3, 977, 2**32, 2**200, (P - 1) // 3)]
for a_, b_ in pairs:
    out.write(f"ADD {h(a_)} {h(b_)} {h((a_ + b_) % P)}\n")
# crafted 512-bit inputs for the reduction's rare branches (carry-fold overflow, result >= p)
M = 2**256 - 1
red = [(M, M), (M, 0), (0, M), (0, P), (0, P + 1), (0, P - 1), (1, 0), (M, P), (P, M), (2**255, 2**255), (M - 1, M), (M, M - 977)]
red += [(random.getrandbits(256), random.getrandbits(256)) for _ in range(200)]
red += [(random.choice([M, M - 1, M - 2**33]), random.getrandbits(256)) for _ in range(100)]
for hi, lo in red:
    out.write(f"RED {h(hi)} {h(lo)} {h((hi * 2**256 + lo) % P)}\n")
out.close()
