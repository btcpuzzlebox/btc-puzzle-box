// The plain checker of vanity patterns (app/src/vanity-check.js): what each kind means, the marks in the found list,
// the words on screen and the pattern line of key files, old ones included.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { matchesPattern, matchSpans, describePattern, formatPattern, parsePattern } from "../app/src/vanity-check.js";

const ends = (prefix, suffix, ignoreCase = false, type = "p2pkh") => ({ kind: "ends", type, prefix, suffix, ignoreCase });
const only = (cls, except = 0, type = "p2pkh") => ({ kind: "only", type, cls, except });
const repeat = (run, char = "", type = "p2pkh") => ({ kind: "repeat", type, run, char });
const regexp = (source, ignoreCase = false, type = "p2pkh") => ({ kind: "regexp", type, source, ignoreCase });

test("the checker imports nothing: a fault in the compiler cannot reach the final check", () => {
  assert.doesNotMatch(fs.readFileSync(new URL("../app/src/vanity-check.js", import.meta.url), "utf8"), /^\s*(import|export .* from)\b/m);
});

test("starts / ends with: exact, case kept unless told", () => {
  assert.ok(matchesPattern("1BitXYZxy", ends("1Bit", "xy"))); assert.ok(matchesPattern("1BitXYZxy", ends("1Bit", "")));
  assert.ok(!matchesPattern("1bitXYZxy", ends("1Bit", ""))); assert.ok(!matchesPattern("1BitXYZxY", ends("1Bit", "xy")));
  assert.ok(matchesPattern("1BitXYZxy", ends("1bit", "XY", true))); assert.ok(!matchesPattern("1BitXYZxy", ends("1bit", "XY")));
  assert.ok(!matchesPattern("1BitXYZxy", ends("1bot", "", true)));
  const bc = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  assert.ok(matchesPattern(bc, ends("bc1qw50", "f3t4", false, "p2wpkh"))); assert.ok(!matchesPattern(bc, ends("bc1qw51", "", false, "p2wpkh")));
  assert.ok(!matchesPattern("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH", ends("", "", false, "p2wpkh")), "a 1... address is not a bc1q one");
  for (const bad of [null, undefined, 42, ""]) assert.ok(!matchesPattern(bad, ends("1", "")));
  assert.ok(!matchesPattern("1Bit", null)); assert.ok(!matchesPattern("1Bit", { kind: "other", type: "p2pkh" }));
});

test("made only of: the characters after the fixed start, extra 1s included", () => {
  assert.ok(matchesPattern("123456789", only("digits"))); assert.ok(matchesPattern("1112345", only("digits")));
  assert.ok(!matchesPattern("12A45", only("digits"))); assert.ok(matchesPattern("12A45", only("digits", 1)));
  assert.ok(matchesPattern("1abcXYZ", only("letters"))); assert.ok(!matchesPattern("11abc", only("letters")), "a leading 1 is a digit");
  assert.ok(matchesPattern("11abc", only("letters", 1))); assert.ok(matchesPattern("1ABCZ", only("capitals"))); assert.ok(!matchesPattern("1ABc", only("capitals")));
  assert.ok(matchesPattern("1abz", only("small"))); assert.ok(!matchesPattern("1abZ", only("small")));
  assert.ok(matchesPattern("bc1q023456789", only("digits", 0, "p2wpkh")), "the q of bc1q is not counted");
  assert.ok(!matchesPattern("bc1q0a", only("digits", 0, "p2wpkh"))); assert.ok(matchesPattern("bc1q0a", only("digits", 1, "p2wpkh")));
  assert.ok(!matchesPattern("1abc", only("symbols"))); assert.ok(!matchesPattern("1abc", only("letters", 1.5)));
});

test("repeated: a run after the fixed start; the fixed start is not part of it", () => {
  assert.ok(matchesPattern("1xaaab", repeat(3))); assert.ok(!matchesPattern("1xaab", repeat(3)));
  assert.ok(!matchesPattern("111b", repeat(3)), "the first 1 is the fixed start"); assert.ok(matchesPattern("1111b", repeat(3)));
  assert.ok(matchesPattern("1azzzb", repeat(3, "z"))); assert.ok(!matchesPattern("1aaazz", repeat(3, "z")));
  assert.ok(matchesPattern("1zzaaazzz", repeat(3, "z")), "a run of another character first");
  assert.ok(!matchesPattern("bc1qqqx", repeat(3, "", "p2wpkh"))); assert.ok(matchesPattern("bc1qqqqx", repeat(3, "", "p2wpkh")));
  assert.ok(!matchesPattern("1aaa", repeat(0))); assert.ok(!matchesPattern("1aaa", repeat(2.5)));
});

test("regexp: the whole address, JavaScript's dialect; bc1q ignores case", () => {
  assert.ok(matchesPattern("1Abc", regexp("^1[A-Z]"))); assert.ok(!matchesPattern("1abc", regexp("^1[A-Z]")));
  assert.ok(matchesPattern("1abc", regexp("^1[A-Z]", true)));
  assert.ok(matchesPattern("bc1qxyz", regexp("^BC1Q", false, "p2wpkh"))); assert.ok(matchesPattern("bc1qxyz", regexp("XYZ$", false, "p2wpkh")));
  assert.ok(!matchesPattern("bc1qxyz", regexp("^1", false, "p2wpkh")));
});

test("marks: what matched, or the characters outside the class", () => {
  assert.deepEqual(matchSpans("1BitXYZxy", ends("1Bit", "xy")), [{ at: 0, len: 4, what: "match" }, { at: 7, len: 2, what: "match" }]);
  assert.deepEqual(matchSpans("1BitXYZxy", ends("", "xy")), [{ at: 7, len: 2, what: "match" }]);
  assert.deepEqual(matchSpans("12A4b", only("digits", 2)), [{ at: 1, len: 1, what: "match" }, { at: 2, len: 1, what: "exception" }, { at: 3, len: 1, what: "match" }, { at: 4, len: 1, what: "exception" }]);
  assert.deepEqual(matchSpans("1234Ab56", only("digits", 1)), [], "two are not digits: no match, no marks");
  assert.deepEqual(matchSpans("1234A56", only("digits", 1)), [{ at: 1, len: 3, what: "match" }, { at: 4, len: 1, what: "exception" }, { at: 5, len: 2, what: "match" }]);
  assert.deepEqual(matchSpans("bc1q234", { kind: "only", type: "p2wpkh", cls: "digits", except: 0 }), [{ at: 4, len: 3, what: "match" }], "bc1q is not marked");
  assert.deepEqual(matchSpans("1xaaab", repeat(3)), [{ at: 2, len: 3, what: "match" }]);
  assert.deepEqual(matchSpans("1zzaaazzz", repeat(3, "z")), [{ at: 6, len: 3, what: "match" }]);
  assert.deepEqual(matchSpans("1abKr4ck", regexp("kr4ck$", true)), [{ at: 3, len: 5, what: "match" }]);
  assert.deepEqual(matchSpans("1abc", regexp("x*")), [], "an empty match marks nothing");
  assert.deepEqual(matchSpans("1abc", only("digits")), [], "no marks when it does not match");
});

test("words on screen", () => {
  assert.equal(describePattern(only("digits", 9)), "made only of digits, at most 9 others");
  assert.equal(describePattern(only("small", 1)), "made only of small letters, at most 1 other");
  assert.equal(describePattern(only("letters")), "made only of letters");
  assert.equal(describePattern(repeat(8)), "with one character 8 times in a row");
  assert.equal(describePattern(repeat(5, "z")), "with z 5 times in a row");
  assert.equal(describePattern(regexp("^1[A-Z]+$", true)), "matching ^1[A-Z]+$ (any case)");
  assert.equal(describePattern(ends("1Bit", "xy")), "starting with 1Bit and ending with xy");
  assert.equal(describePattern(ends("", "xy", true)), "ending with xy (any case)");
});

test("pattern lines: every kind reads back as written; the line of a starts / ends search is the one older versions wrote", () => {
  const all = [ends("1Bit", ""), ends("1Bit", "xy", true), ends("", "xy"), ends("bc1qw50", "f3t4", false, "p2wpkh"), ends("", "k2", false, "p2wpkh"),
    only("digits", 9), only("letters", 0, "p2wpkh"), only("capitals", 12), repeat(8), repeat(5, "z"), repeat(4, "a"), repeat(6, "q", "p2wpkh"),
    regexp("^1[A-Z]+$"), regexp("kr4ck$", true), regexp("x$", false, "p2wpkh"), regexp('a"b\\d c'), regexp(" type=p2wpkh "), regexp('x source="y"'),
    regexp("^1.*$ ignore-case=yes")];
  for (const p of all) assert.deepEqual(parsePattern(formatPattern(p)), p, formatPattern(p));
  // the lines of earlier versions
  assert.equal(formatPattern(ends("1Bit", "", true)), "prefix=1Bit suffix=- ignore-case=yes");
  assert.equal(formatPattern(ends("", "k2", false, "p2wpkh")), "prefix=- suffix=k2 type=p2wpkh");
  assert.deepEqual(parsePattern("prefix=1Kr suffix=4ck"), ends("1Kr", "4ck"));
  assert.deepEqual(parsePattern("prefix=bc1qxy suffix=- type=p2wpkh"), ends("bc1qxy", "", false, "p2wpkh"));
  assert.equal(formatPattern(only("digits", 9, "p2wpkh")), "kind=only class=digits except=9 type=p2wpkh");
  assert.equal(formatPattern(repeat(8)), "kind=repeat run=8 char=any");
  assert.equal(formatPattern(regexp('^1"', true)), 'kind=regexp ignore-case=yes source="^1\\""');
  for (const bad of ["", "nonsense", "kind=only class=symbols except=1", "kind=only class=digits except=x", "kind=repeat run=x char=a",
    "kind=repeat run=3 char=ab", "kind=regexp source=nojson", 'kind=regexp source="unterminated', "kind=regexp source=12", null]) {
    assert.equal(parsePattern(bad), null, String(bad));
  }
});
