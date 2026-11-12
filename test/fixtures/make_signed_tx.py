#!/usr/bin/env python3
"""Independent signer used ONLY to test scripts/tx-verify.mjs. It builds legacy P2PKH spends and signs them with a
separately written ECDSA implementation (hashlib + the pure-Python curve in native/tests/ref.py): no code is shared with
the JS verifier or with the signing library the app uses. Emits one valid transaction and several broken ones, each
broken in exactly one way.   usage: make_signed_tx.py <comma-separated UTXO values in sats>"""
import hashlib, json, os, secrets, struct, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'native', 'tests'))
from ref import N, GX, GY, mul, inv

sha256d = lambda b: hashlib.sha256(hashlib.sha256(b).digest()).digest()
hash160 = lambda b: hashlib.new('ripemd160', hashlib.sha256(b).digest()).digest()
def varint(n): return bytes([n]) if n < 0xfd else b'\xfd' + struct.pack('<H', n)
def pub_of(k): x, y = mul(k); return bytes([2 + (y & 1)]) + x.to_bytes(32, 'big')
def p2pkh(h): return b'\x76\xa9\x14' + h + b'\x88\xac'
def p2wpkh(h): return b'\x00\x14' + h

def ser(version, ins, outs, locktime, scripts=None, only=None, prev_script=None, hashtype=None):
    """ins: [(txid_hex, vout, sequence)]; scripts: per-input scriptSig (final tx) or, for sighash, only/prev_script."""
    b = struct.pack('<I', version) + varint(len(ins))
    for j, (txid, vout, seq) in enumerate(ins):
        b += bytes.fromhex(txid)[::-1] + struct.pack('<I', vout)
        s = scripts[j] if scripts is not None else (prev_script if j == only else b'')
        b += varint(len(s)) + s + struct.pack('<I', seq)
    b += varint(len(outs))
    for value, script in outs: b += struct.pack('<Q', value) + varint(len(script)) + script
    b += struct.pack('<I', locktime)
    if hashtype is not None: b += struct.pack('<I', hashtype)
    return b

def der_int(x):
    b = x.to_bytes((x.bit_length() + 7) // 8 or 1, 'big')
    if b[0] & 0x80: b = b'\x00' + b
    return b'\x02' + bytes([len(b)]) + b
def der_sig(r, s): body = der_int(r) + der_int(s); return b'\x30' + bytes([len(body)]) + body

def sign(key, z, high_s=False):
    while True:
        k = secrets.randbelow(N - 1) + 1
        r = mul(k)[0] % N
        if r == 0: continue
        s = inv(k, N) * (z + r * key) % N
        if s == 0: continue
        if (s > N // 2) == high_s: return r, s       # force the requested S half
        if not high_s: return r, N - s               # low-S normalisation
        return r, N - s                              # high-S on request

def make_prev(h160, value):
    ins = [(secrets.token_hex(32), 0, 0xffffffff)]
    raw = ser(1, ins, [(value, p2pkh(h160))], 0, scripts=[b''])
    return raw.hex(), sha256d(raw)[::-1].hex()

def build(key, utxos, outs, *, high_s=False, hashtype=1, wrong_key_for=None, other_key=None):
    ins = [(u['txid'], u['vout'], 0xfffffffd) for u in utxos]
    scripts = []
    for i, u in enumerate(utxos):
        use = other_key if wrong_key_for == i else key
        z = int.from_bytes(sha256d(ser(2, ins, outs, 0, only=i, prev_script=p2pkh(hash160(pub_of(key))), hashtype=hashtype)), 'big')
        r, s = sign(use, z, high_s)
        sig = der_sig(r, s) + bytes([hashtype])
        pub = pub_of(use)
        scripts.append(bytes([len(sig)]) + sig + bytes([len(pub)]) + pub)
    raw = ser(2, ins, outs, 0, scripts=scripts)
    return raw, sha256d(raw)[::-1].hex()

def main():
    values = [int(v) for v in sys.argv[1].split(',')]
    key = secrets.randbelow(N - 1) + 1
    other = secrets.randbelow(N - 1) + 1
    h = hash160(pub_of(key))
    utxos = []
    for v in values:
        prev_hex, txid = make_prev(h, v)
        utxos.append({'txid': txid, 'vout': 0, 'value': v, 'prevTxHex': prev_hex})
    user_s, dev_s = p2wpkh(b'\x11' * 20), p2wpkh(b'\x22' * 20)
    total, USER = sum(values), 600_000_000
    vb = 10 + 148 * len(values) + 68                  # the estimator the app uses
    fee = vb * 69
    good_outs = [(USER, user_s), (total - fee - USER, dev_s)]
    out = {'key': hex(key), 'utxos': utxos, 'user_script': user_s.hex(), 'dev_script': dev_s.hex(), 'user': USER, 'fee': fee, 'cases': {}}
    def case(name, raw, txid, outs_exp=None, **kw):
        out['cases'][name] = {'raw': raw.hex(), 'txid': txid, 'outputs': [{'script': s.hex(), 'value': v} for v, s in (outs_exp or good_outs)], **kw}
    raw, txid = build(key, utxos, good_outs); case('good', raw, txid)
    raw, txid = build(key, utxos, good_outs, high_s=True); case('high_s', raw, txid)
    raw, txid = build(key, utxos, good_outs, hashtype=2); case('hashtype_none', raw, txid)
    raw, txid = build(key, utxos, good_outs, wrong_key_for=0, other_key=other); case('wrong_key_input0', raw, txid)
    # signed for the right outputs, then one output amount changed afterwards -> every signature is invalid
    raw, txid = build(key, utxos, good_outs)
    tampered = raw.replace(struct.pack('<Q', good_outs[1][0]), struct.pack('<Q', good_outs[1][0] - 1000), 1)
    case('tampered_amount', tampered, sha256d(tampered)[::-1].hex(), outs_exp=[good_outs[0], (good_outs[1][0] - 1000, dev_s)])
    # one bit flipped inside input 2's signature (inside the r value): the DER stays valid, the ECDSA check must fail
    raw, txid = build(key, utxos, good_outs)
    flip = bytearray(raw); pos = 5                      # 4 version bytes + 1 input-count byte
    for j in range(len(values)):
        pos += 36                                       # outpoint
        slen = raw[pos]; pos += 1                       # scriptSig length (< 253, one byte)
        if j == min(2, len(values) - 1): flip[pos + 10] ^= 0x01; break
        pos += slen + 4                                 # script + sequence
    case('sig_bitflip', bytes(flip), sha256d(bytes(flip))[::-1].hex())
    # properly signed but with an extra output paying someone else (the "wrong outputs" class)
    steal = [(USER, user_s), (total - fee - USER - 5000, dev_s), (5000, p2wpkh(b'\x66' * 20))]
    raw, txid = build(key, utxos, steal); case('extra_output', raw, txid)
    # properly signed, but pays a tiny fee (policy would reject) / an enormous one (a bug that burns the prize)
    low = [(USER, user_s), (total - 1000 - USER, dev_s)]
    raw, txid = build(key, utxos, low); case('low_fee', raw, txid, outs_exp=low)
    huge = [(USER, user_s), (total - 50_000_000 - USER, dev_s)]
    raw, txid = build(key, utxos, huge); case('huge_fee', raw, txid, outs_exp=huge)
    # properly signed, spends only part of the UTXOs
    part = utxos[:-1]; ptotal = sum(u['value'] for u in part)
    pouts = [(USER, user_s), (ptotal - fee - USER, dev_s)]
    raw, txid = build(key, part, pouts); case('missing_input', raw, txid)
    print(json.dumps(out))
main()
