#!/usr/bin/env python3
"""Independent reference for bech32 (P2WPKH, "bc1q...") vanity maths. No shared code with the C++ or the JavaScript.

bc1q address = "bc1" + "q" (witness version 0) + 32 data characters (hash160, 5 bits each, most significant first)
               + 6 checksum characters (BIP173).
  prefix: the first n characters after "bc1q" are the top 5n bits of hash160, so a prefix is ONE window [lo, hi].
  suffix: the checksum is an affine function over GF(2) of the hash160 bits (polymod is linear, plus constants), and
          data characters are hash160 bits themselves, so every bit of every suffix character is
          parity(hash160 & row) == bit. A k-character suffix is 5k such rows.
"""
from ref import hash160

CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

def polymod(values):
    chk = 1
    for v in values:
        b = chk >> 25
        chk = (chk & 0x1ffffff) << 5 ^ v
        for i in range(5):
            chk ^= GEN[i] if ((b >> i) & 1) else 0
    return chk

def hrp_expand(hrp): return [ord(x) >> 5 for x in hrp] + [0] + [ord(x) & 31 for x in hrp]

def convertbits(data, frombits, tobits):
    acc = bits = 0; out = []; maxv = (1 << tobits) - 1
    for v in data:
        acc = (acc << frombits) | v; bits += frombits
        while bits >= tobits: bits -= tobits; out.append((acc >> bits) & maxv)
    if bits: out.append((acc << (tobits - bits)) & maxv)
    return out

def encode(hrp, witver, prog):
    data = [witver] + convertbits(prog, 8, 5)
    pm = polymod(hrp_expand(hrp) + data + [0] * 6) ^ 1
    return hrp + '1' + ''.join(CHARSET[d] for d in data + [(pm >> 5 * (5 - i)) & 31 for i in range(6)])

def address(h160): return encode('bc', 0, h160)
def address_of_key(k): return address(hash160(k))
def address_of_int(h): return address(h.to_bytes(20, 'big'))

# ---- vanity parameters
def prefix_window(prefix):
    """prefix = the characters AFTER "bc1q". Inclusive hash160 window (integers)."""
    n = len(prefix); assert 1 <= n <= 32 and all(c in CHARSET for c in prefix)
    v = 0
    for c in prefix: v = v * 32 + CHARSET.index(c)
    sh = 160 - 5 * n
    return v << sh, (v << sh) | ((1 << sh) - 1)

def _tail_bits(h, k):
    """The 5k bits of the last k characters of the address of the 160-bit integer h, most significant first."""
    out = []
    for c in address_of_int(h)[-k:]:
        v = CHARSET.index(c); out += [(v >> (4 - j)) & 1 for j in range(5)]
    return out

def suffix_rows(suffix):
    """[(row, bit)]: the address ends with `suffix` iff parity(h & row) == bit for every pair.
    Derived only from the encoder: each output bit is affine in h, so its row is found from the 160 unit vectors."""
    k = len(suffix); assert 1 <= k <= 38 and all(c in CHARSET for c in suffix)
    base = _tail_bits(0, k)
    cols = [_tail_bits(1 << i, k) for i in range(160)]
    want = []
    for c in suffix:
        v = CHARSET.index(c); want += [(v >> (4 - j)) & 1 for j in range(5)]
    rows = []
    for j in range(5 * k):
        row = sum(1 << i for i in range(160) if cols[i][j] != base[j])
        rows.append((row, want[j] ^ base[j]))
    return rows

def rows_match(h, rows): return all(bin(h & r).count('1') % 2 == b for r, b in rows)

if __name__ == '__main__':
    # BIP173 vector: key 1's compressed pubkey hash
    assert address(bytes.fromhex('751e76e8199196d454941c45d1b3a323f1433bd6')) == 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
    assert address_of_key(1) == 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
    import random
    random.seed(7)
    for s in ['q', 'xy', 'kr4ck', '0000000', 'lllll3']:
        rows = suffix_rows(s)
        for _ in range(300):
            h = random.getrandbits(160)
            assert rows_match(h, rows) == address_of_int(h).endswith(s)
    for _ in range(40):   # positives: the rows of an address's own suffix must accept it, and a 1-bit flip must not
        h = random.getrandbits(160); k = random.randint(1, 12); a = address_of_int(h); rows = suffix_rows(a[-k:])
        assert rows_match(h, rows)
        assert not all(rows_match(h ^ (1 << i), rows) for i in range(160))
    lo, hi = prefix_window('w508'); assert lo <= 0x751e76e8199196d454941c45d1b3a323f1433bd6 <= hi
    print('bech32_ref self-check ok')
