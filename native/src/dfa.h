// Vanity patterns as a state machine over the characters of the address (the `vanitydfa` command; the machines come
// from app/src/vanity-dfa.js). MODE 4 reads 1... addresses, MODE 5 bc1q ones.
//
// The checksum costs more than everything else here (a double SHA-256 for 1..., the BIP173 polymod for bc1q), so the
// machine first reads the characters that hash160 alone decides, and drops a key that can no longer match, or reports
// one that matches whatever follows:
//   1...  "1", one more "1" per leading zero byte, then the base58 digits of N = hash160 * 2^32 + checksum. The digits
//         above the last `cut` are those of X = hash160 * 2^32 unless X mod 58^cut + checksum reaches 58^cut, which
//         needs X mod 58^cut > 58^cut - 2^32: 0.19% of keys at cut 7, 0.003% at cut 8. Those take the whole walk.
//   bc1q  "bc1q", 32 characters of hash160 bits, then 6 of checksum.
// Keys that can still both match and fail take the checksum and the whole walk. The host checks every reported key
// again on the address string (worker.cu, dfa_match_address), so a fault here cannot report a wrong address.
#pragma once
#include "fe.h"

#define DFA_MAX_STATES 256
#define DFA_TAB (DFA_MAX_STATES + DFA_MAX_STATES * 58)   // the flags of each state, then the next-state table
enum { DFA_ACCEPT = 1, DFA_LIVE = 2, DFA_SURE = 4 };     // accepting; accepting after some `cut` more characters; after any
struct DfaConsts {
  u32 cut;     // characters left for after the checksum: 1... 0, 7 or 8; bc1q 0 or 6 (0: no early stop)
  u32 rep;     // 1: a character's symbol is 1 when it equals the one before it, else 0. 0: the symbol is the character
  u32 nsym;    // next-state entries per state: 2 with rep, else the alphabet's 58 or 32
  u32 start;   // the state after "1" or "bc1q"
};
KP_CONST DfaConsts c_dfa;
#ifdef __CUDACC__
__device__ unsigned char g_dfa_tab[DFA_TAB];   // global memory read through the cache: the threads of a warp read different entries
#define KP_NOINLINE __noinline__               // one copy of the walk, not one in each of check_key's three places
#else
static unsigned char g_dfa_tab[DFA_TAB];
#define KP_NOINLINE
#endif
#ifdef __CUDA_ARCH__
#define dfa_ld(i) __ldg(&g_dfa_tab[i])
#else
#define dfa_ld(i) g_dfa_tab[i]
#endif
#define DFA_NONE 0xFFFFFFFFu   // `prev` before the first character: no character equals it
#define B58_5 656356768u       // 58^5: five base58 digits fit a 32-bit word

KP_DEV KP_INLINE void dfa_step(u32& q, u32& prev, u32 v) {
  q = dfa_ld(DFA_MAX_STATES + q * c_dfa.nsym + (c_dfa.rep ? (u32)(v == prev) : v));
  prev = v;
}

// The base-58^5 chunks of a 192-bit number given as 6 big-endian words, least significant first (7 hold up to 2^205).
KP_DEV KP_INLINE void dfa_chunks(const u32 w[6], u32 ch[7]) {
  u32 t[6];
  KP_UNROLL for (int i = 0; i < 6; i++) t[i] = w[i];
  KP_UNROLL for (int c = 0; c < 7; c++) {
    u64 r = 0;
    KP_UNROLL for (int i = 0; i < 6; i++) { const u64 cur = (r << 32) | t[i]; t[i] = (u32)(cur / B58_5); r = cur - (u64)t[i] * B58_5; }
    ch[c] = (u32)r;
  }
}

// Leading zero bytes of a number given as n big-endian words: each is one more "1" before the base58 digits.
KP_DEV KP_INLINE u32 dfa_zero_bytes(const u32* w, int n) {
  u32 z = 0;
  for (int i = 0; i < n; i++) {
    const u32 x = w[i];
    if (x) return z + (x < 0x100u ? 3u : x < 0x10000u ? 2u : x < 0x1000000u ? 1u : 0u);
    z += 4;
  }
  return z;
}

// The D base58 digits of x (most significant first) through the machine; leading zeros are skipped until the number
// has started (`on`).
template <int D>
KP_DEV KP_INLINE void dfa_digits(u32 x, u32& q, u32& prev, bool& on) {
  KP_UNROLL for (int k = D - 1; k >= 0; k--) {
    const u32 p = k == 4 ? 11316496u : k == 3 ? 195112u : k == 2 ? 3364u : k == 1 ? 58u : 1u;   // 58^k
    const u32 d = x / p;
    x -= d * p;
    if (on || d) { on = true; dfa_step(q, prev, d); }
  }
}

// 1...: the extra 1s and the digits of X above the last CUT (ch: X's chunks). 0: drop the key, 1: report it, 2: it needs
// the checksum (it may carry into those digits, there are none, or the state can still both match and fail).
template <int CUT>
KP_DEV KP_INLINE int dfa_early(const u32 ch[7], u32 z) {
  constexpr u32 LOW = CUT == 7 ? 3364u : 195112u;                    // 58^(CUT - 5): chunk 1's digits below the cut
  const u32 top = ch[1] / LOW;
  const u64 r = (u64)ch[0] + (u64)(ch[1] - top * LOW) * B58_5;      // X mod 58^CUT
  if (r + 0xFFFFFFFFull >= (u64)LOW * B58_5) return 2;               // a checksum may carry past the cut
  if ((ch[6] | ch[5] | ch[4] | ch[3] | ch[2] | top) == 0) return 2;
  u32 q = c_dfa.start, prev = DFA_NONE; bool on = false;
  for (u32 i = 0; i < z; i++) dfa_step(q, prev, 0);
  dfa_digits<3>(ch[6], q, prev, on);                                 // N < 2^192 < 58^33: the top chunk has 3 digits
  dfa_digits<5>(ch[5], q, prev, on); dfa_digits<5>(ch[4], q, prev, on); dfa_digits<5>(ch[3], q, prev, on); dfa_digits<5>(ch[2], q, prev, on);
  dfa_digits<10 - CUT>(top, q, prev, on);
  const u32 f = dfa_ld(q);
  return !(f & DFA_LIVE) ? 0 : (f & DFA_SURE) ? 1 : 2;
}

// MODE 4. h: hash160 as 5 little-endian words (the hash160_pub output).
KP_DEV KP_NOINLINE bool dfa_match_p2pkh(const u32 h[5]) {
  u32 w[6], ch[7];
  KP_UNROLL for (int i = 0; i < 5; i++) w[i] = kp_bswap(h[i]);
  w[5] = 0;
  const u32 cut = c_dfa.cut;
  if (cut) {
    dfa_chunks(w, ch);
    const u32 z = dfa_zero_bytes(w, 5);
    const int e = cut == 7 ? dfa_early<7>(ch, z) : dfa_early<8>(ch, z);
    if (e != 2) return e == 1;
  }
  w[5] = payload_checksum(h);   // N = X + checksum: its chunks from scratch (only the keys that get this far)
  dfa_chunks(w, ch);
  u32 q = c_dfa.start, prev = DFA_NONE; bool on = false;
  const u32 z = dfa_zero_bytes(w, 6);
  for (u32 i = 0; i < z; i++) dfa_step(q, prev, 0);
  dfa_digits<3>(ch[6], q, prev, on);
  dfa_digits<5>(ch[5], q, prev, on); dfa_digits<5>(ch[4], q, prev, on); dfa_digits<5>(ch[3], q, prev, on);
  dfa_digits<5>(ch[2], q, prev, on); dfa_digits<5>(ch[1], q, prev, on); dfa_digits<5>(ch[0], q, prev, on);
  return (dfa_ld(q) & DFA_ACCEPT) != 0;
}

// One step of the BIP173 checksum (polymod).
KP_DEV KP_INLINE u32 bech_step(u32 chk, u32 v) {
  const u32 b = chk >> 25;
  chk = ((chk & 0x1ffffffu) << 5) ^ v;
  chk ^= (0u - (b & 1u)) & 0x3b6a57b2u; chk ^= (0u - ((b >> 1) & 1u)) & 0x26508e6du; chk ^= (0u - ((b >> 2) & 1u)) & 0x1ea119fau;
  chk ^= (0u - ((b >> 3) & 1u)) & 0x3d4233ddu; chk ^= (0u - ((b >> 4) & 1u)) & 0x2a1462b3u;
  return chk;
}
// Character i (0..31) of a bc1q address's data: bits 5i to 5i+4 of hash160, counted from the most significant
// (b: big-endian words).
KP_DEV KP_INLINE u32 bech_char(const u32 b[5], int i) {
  const int bit = 5 * i, w = bit >> 5, o = bit & 31;
  const u64 two = ((u64)b[w] << 32) | (w < 4 ? b[w + 1] : 0u);
  return (u32)(two >> (59 - o)) & 31u;
}

// MODE 5.
KP_DEV KP_NOINLINE bool dfa_match_bech(const u32 h[5]) {
  u32 b[5];
  KP_UNROLL for (int i = 0; i < 5; i++) b[i] = kp_bswap(h[i]);
  u32 q = c_dfa.start, prev = DFA_NONE;
  KP_UNROLL for (int i = 0; i < 32; i++) dfa_step(q, prev, bech_char(b, i));
  if (c_dfa.cut) { const u32 f = dfa_ld(q); if (!(f & DFA_LIVE)) return false; if (f & DFA_SURE) return true; }
  u32 chk = 1;
  chk = bech_step(chk, 3); chk = bech_step(chk, 3); chk = bech_step(chk, 0); chk = bech_step(chk, 2); chk = bech_step(chk, 3);   // "bc"
  chk = bech_step(chk, 0);                                                                                                      // witness version 0
  KP_UNROLL for (int i = 0; i < 32; i++) chk = bech_step(chk, bech_char(b, i));
  KP_UNROLL for (int i = 0; i < 6; i++) chk = bech_step(chk, 0);
  chk ^= 1u;
  KP_UNROLL for (int i = 0; i < 6; i++) dfa_step(q, prev, (chk >> (5 * (5 - i))) & 31u);
  return (dfa_ld(q) & DFA_ACCEPT) != 0;
}
