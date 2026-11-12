// TEST STAND-IN for @scure/base (only hex).
export const hex = {
  encode: (u8) => Buffer.from(u8).toString("hex"),
  decode: (s) => new Uint8Array(Buffer.from(s, "hex")),
};
