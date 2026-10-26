#!/usr/bin/env python3
"""Independent pure-Python secp256k1 + hash160 reference (no shared code with the C++/CUDA side).
Used to generate test vectors and to cross-check the native code."""
import hashlib
P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798
GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8

def inv(a, m=P): return pow(a, m - 2, m)

def add(p, q):
    if p is None: return q
    if q is None: return p
    if p[0] == q[0]:
        if (p[1] + q[1]) % P == 0: return None
        l = 3 * p[0] * p[0] * inv(2 * p[1]) % P
    else:
        l = (q[1] - p[1]) * inv(q[0] - p[0]) % P
    x = (l * l - p[0] - q[0]) % P
    return (x, (l * (p[0] - x) - p[1]) % P)

def mul(k, pt=(GX, GY)):
    k %= N; r = None
    while k:
        if k & 1: r = add(r, pt)
        pt = add(pt, pt); k >>= 1
    return r

def hash160(k):
    x, y = mul(k)
    pub = bytes([2 + (y & 1)]) + x.to_bytes(32, 'big')
    return hashlib.new('ripemd160', hashlib.sha256(pub).digest()).digest()

if __name__ == '__main__':
    assert hash160(1).hex() == '751e76e8199196d454941c45d1b3a323f1433bd6'  # well-known vector: key 1
    print('ref.py sanity OK (key 1 matches the published hash160)')
