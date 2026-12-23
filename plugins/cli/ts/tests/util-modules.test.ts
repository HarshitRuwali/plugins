import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { loadAnswer } from "../src/browse/answer-json.ts";
import { Float } from "../src/json.ts";
import { alignLeft, alignRight, codePointCount, codePoints, compareText, decimalDigit, hasLoneSurrogate, headPoints, isDecimal, joinSplit, plain, SPLIT_TEXT } from "../src/util/codepoints.ts";
import { didYouMean, getCloseMatches, SequenceMatcher, unifiedDiff } from "../src/util/diff.ts";
import { PythonError, TypedError } from "../src/util/exceptions.ts";
import { type Attr, HTMLParser, unescape } from "../src/util/html.ts";
import { hypot } from "../src/util/hypot.ts";
import { isIPv4Address, isIPv6Address } from "../src/util/ip-address.ts";
import { decodeJson, JsonDecodeError, JsonTooDeep, JsonValueError, loadJson, parseConfigJson, Refused, utf8DecodeMessage, utf8Failure } from "../src/util/json-decode.ts";
import { Random } from "../src/util/mersenne.ts";
import { fixed, formatG, groupThousands, intOfDigits, parseFloatText, parseIntText, roundHalfEven, roundTo, tryParseFloat, tryParseInt, zeroPad } from "../src/util/numbers.ts";
import { ENOENT, calledProcessText, fromErrno, nameOf, parentOf, spawnErrorText } from "../src/util/os-errors.ts";
import { equalsTrue, isRecord, jsonStr, ownValue, plainStr, truthy as plainTruthy } from "../src/util/plain-values.ts";
import { DigitPattern, searchPattern, translatePattern, unicodeRegex } from "../src/util/regex.ts";
import { repr, reprText, strOf } from "../src/util/repr.ts";
import { joinShellWords, quoteShellWord, splitShellWords } from "../src/util/shell-words.ts";
import { isSpace, isWhitespace, joinedWords, splitlines, strip, trimSpace, trimSpaceEnd } from "../src/util/space.ts";
import { casefold, decimalValue, isDigitCode, isPrintableCode, isWordCode } from "../src/util/unicode.ts";
import { hostnameOf, parseQsl, portOf, quote, quotePlus, unquotePlus, urljoin, urlsplit } from "../src/util/url.ts";
import { compareValues, deepCopy, iterateOrEmpty, scalarText, truthy, valuesEqual } from "../src/util/values.ts";
import { plainDecimal, unitMillis } from "../src/util/duration.ts";

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a throw");
}

describe("codepoints", () => {
  test("a split marker keeps a lone high surrogate apart from the low one after it", () => {
    const split = joinSplit("a\ud800", "\udc00b");
    expect(split).toBe(`a\ud800${SPLIT_TEXT}\udc00b`);
    expect(codePoints(split)).toEqual(["a", "\ud800", "\udc00", "b"]);
    expect(codePointCount(split)).toBe(4);
    expect(codePointCount("😀x")).toBe(2);
    expect(plain(split)).toBe("a𐀀b");
    expect(headPoints("😀😀😀", 2)).toBe("😀😀");
  });

  test("lone surrogates, decimal digits, alignment and code-point order", () => {
    expect(hasLoneSurrogate("ok 😀")).toBe(false);
    expect(hasLoneSurrogate("bad \udc00")).toBe(true);
    expect(isDecimal("٣")).toBe(true);
    expect(decimalDigit("٣")).toBe(3);
    expect(decimalDigit("x")).toBeUndefined();
    expect(alignRight("é", 3)).toBe("  é");
    expect(alignLeft("😀", 3)).toBe("😀  ");
    expect(compareText("\uffff", "😀")).toBeLessThan(0);
  });
});

describe("space", () => {
  test("strips Python's whitespace and splits on its line breaks", () => {
    expect(trimSpace("\u3000 a b\x1c")).toBe("a b");
    expect(trimSpaceEnd("a \x85")).toBe("a");
    expect(strip("--a--", (ch) => ch === "-")).toBe("a");
    expect(isSpace("\x1c")).toBe(true);
    expect(isWhitespace("\x1c")).toBe(false);
    expect(splitlines("a\r\nb\x85c\n")).toEqual(["a", "b", "c"]);
    expect(splitlines("a\nb", true)).toEqual(["a\n", "b"]);
    expect(joinedWords("  a \t b\u2003c ")).toBe("a b c");
  });
});

describe("repr", () => {
  test("quotes and escapes like Python 3.13", () => {
    expect(reprText("it's")).toBe(`"it's"`);
    expect(reprText(`'"`)).toBe(`'\\'"'`);
    expect(reprText("\x00\t\u0378é")).toBe("'\\x00\\t\\u0378é'");
    expect(reprText("\u088f")).toBe("'\\u088f'");
    expect(repr(new Map<string, never>([["a", [1n, null, new Float(0.5)] as never]]))).toBe("{'a': [1, None, 0.5]}");
    expect(strOf(true)).toBe("True");
  });
});

describe("numbers", () => {
  test("%g and fixed-point round half to even on the exact binary value", () => {
    expect(formatG(1234565)).toBe("1.23456e+06");
    expect(formatG(0.0001)).toBe("0.0001");
    expect(formatG(1e-5)).toBe("1e-05");
    expect(formatG(-0)).toBe("-0");
    expect(formatG(2.5, 1)).toBe("2");
    expect(fixed(2.675, 2)).toBe("2.67");
    expect(fixed(0.5, 0)).toBe("0");
    expect(roundTo(-0.001, 2)).toBe(-0);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(groupThousands("-1234567.25")).toBe("-1,234,567.25");
    expect(zeroPad(-5n, 4)).toBe("-005");
  });

  test("int() and float() parsing accepts Unicode digits and underscores and rejects the rest", () => {
    expect(parseIntText(" ١٢_3 ")).toBe(123n);
    expect(tryParseInt("1__0")).toBeUndefined();
    expect(tryParseInt("\u{10d41}\u{10d42}")).toBeUndefined();
    expect(tryParseInt("\x1c5")).toBeUndefined();
    expect(tryParseInt("9".repeat(4301))).toBeUndefined();
    expect(thrown(() => parseIntText("x")).message).toBe("invalid literal for int() with base 10: 'x'");
    expect(thrown(() => intOfDigits("9".repeat(4301))).message).toContain("Exceeds the limit (4300 digits)");
    expect(tryParseFloat("1_0.5e1")).toBe(105);
    expect(tryParseFloat("-Infinity")).toBe(-Infinity);
    expect(tryParseFloat("1_e5")).toBeUndefined();
    expect((thrown(() => parseFloatText("abc")) as TypedError).type).toBe("ValueError");
  });
});

describe("unicode", () => {
  test("tables match Python's str methods", () => {
    expect(casefold("Straße")).toBe("strasse");
    expect(isPrintableCode(0x378)).toBe(false);
    expect(isPrintableCode(0xe9)).toBe(true);
    expect(decimalValue(0x0663)).toBe(3);
    expect(decimalValue(0x41)).toBe(-1);
    expect(isDigitCode(0xb2)).toBe(true);
    expect(isWordCode(0x5f)).toBe(true);
  });
});

describe("json-decode", () => {
  test("errors carry CPython's message and position", () => {
    const error = thrown(() => loadJson("[1 2]")) as JsonDecodeError;
    expect(error).toBeInstanceOf(JsonDecodeError);
    expect(error.message).toBe("Expecting ',' delimiter: line 1 column 4 (char 3)");
    expect([error.lineno, error.colno, error.pos]).toEqual([1, 4, 3]);
    expect(thrown(() => loadJson("\ufeff1")).message).toBe("Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)");
    expect(thrown(() => loadJson("[1,]")).message).toBe("Illegal trailing comma before end of array: line 1 column 3 (char 2)");
  });

  test("strict, config and depth modes refuse what their callers refuse", () => {
    expect(thrown(() => loadJson('{"a": 1, "a": 2}', { strict: { what: "--params" } }))).toBeInstanceOf(Refused);
    expect(thrown(() => parseConfigJson("NaN")).message).toBe("NaN isn't valid JSON");
    expect(thrown(() => parseConfigJson("1e999"))).toBeInstanceOf(JsonValueError);
    expect((thrown(() => decodeJson("[[{}]]", { depthLimit: 2 })) as JsonTooDeep).kind).toBe("object");
    expect(thrown(() => loadJson("1".repeat(4301)))).toBeInstanceOf(JsonDecodeError);
    expect(decodeJson('"\\ud83d\\ude00"')).toBe("😀");
  });

  test("UTF-8 failures read like Python's decoder", () => {
    const bytes = new Uint8Array([0x61, 0xed, 0xa0, 0x80]);
    const failure = utf8Failure(bytes);
    expect(failure).toEqual({ start: 1, end: 2, reason: "invalid continuation byte" });
    expect(utf8DecodeMessage(bytes, failure as NonNullable<typeof failure>)).toBe("'utf-8' codec can't decode byte 0xed in position 1: invalid continuation byte");
    expect(utf8Failure(new TextEncoder().encode("ok é"))).toBeUndefined();
    expect(utf8Failure(new Uint8Array([0xed, 0xa0, 0x80]), true)).toBeUndefined();
  });

  test("a browse answer decodes with surrogatepass and reports the first byte Python rejects", () => {
    const crash = (raw: number[]) => (loadAnswer(new Uint8Array(raw), 10) as Error).message;
    expect(crash([0xed, 0xa0, 0x80, 0xff])).toBe("UnicodeDecodeError: 'utf-8' codec can't decode byte 0xff in position 3: invalid start byte");
    expect(crash([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x31])).toBe("json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)");
    expect(crash([0x5b, 0x5b, 0x5d])).toBe("json.decoder.JSONDecodeError: Expecting ',' delimiter: line 1 column 4 (char 3)");
  });
});

describe("shell-words", () => {
  test("POSIX shlex splitting and quoting", () => {
    expect(splitShellWords(`a "b c" 'd\\e' f\\ g ""`)).toEqual(["a", "b c", "d\\e", "f g", ""]);
    expect(quoteShellWord("it's")).toBe(`'it'"'"'s'`);
    expect(quoteShellWord("")).toBe("''");
    expect(joinShellWords(["ls", "a b"])).toBe("ls 'a b'");
    expect((thrown(() => splitShellWords(`"open`)) as TypedError).message).toBe("No closing quotation");
  });
});

describe("diff", () => {
  test("unified diff and close matches follow difflib", () => {
    expect(unifiedDiff(["a\n", "b\n"], ["a\n", "c\n"])).toEqual(["--- \n", "+++ \n", "@@ -1,2 +1,2 @@\n", " a\n", "-b\n", "+c\n"]);
    expect(getCloseMatches("appel", ["ape", "apple", "peach", "puppy"])).toEqual(["apple", "ape"]);
    expect(new SequenceMatcher("abcd", "bcde").ratio()).toBe(0.75);
    expect(didYouMean("Colour", ["colour", "color"])).toBe(" (did you mean colour?)");
    expect(didYouMean("zzz", ["colour"])).toBe("");
  });
});

describe("html", () => {
  test("entities and the tag parser", () => {
    expect(unescape("&amp;&lt;&#x41;&notit;&#0;")).toBe("&<A¬it;\ufffd");
    const seen: [string, Attr[]][] = [];
    const parser = new HTMLParser({ starttag: (tag, attrs) => seen.push([tag, attrs]) });
    parser.feed('<A HREF="/x?a=1&amp;b=2" hidden>t</a>');
    parser.close();
    expect(seen).toEqual([["a", [["href", "/x?a=1&b=2"], ["hidden", null]]]]);
  });
});

describe("regex", () => {
  test("Python patterns translate to JavaScript ones", () => {
    expect(translatePattern("\\d+", true)).toBe("[0-9]+");
    expect(searchPattern("^a\\Z", false, "a")).toBe(true);
    expect(searchPattern("^a\\Z", false, "ab")).toBe(false);
    expect(unicodeRegex("^\\w+$").test("é_1")).toBe(true);
    expect(unicodeRegex("\\bb").test("ab")).toBe(false);
    expect(new DigitPattern("(\\d+)-(\\d+)").fullmatch("١-2")?.digits).toEqual(["1", "2"]);
    expect(new DigitPattern("\\d+").fullmatch("1x")).toBeUndefined();
  });
});

describe("url and ip-address", () => {
  test("urllib.parse behavior", () => {
    const split = urlsplit("HTTP://u@Host:80/p?q#f");
    expect(split).toEqual({ scheme: "http", netloc: "u@Host:80", path: "/p", query: "q", fragment: "f" });
    expect(hostnameOf(split.netloc)).toBe("host");
    expect(portOf(split.netloc)).toBe(80);
    expect((thrown(() => portOf("h:99999")) as TypedError).message).toBe("Port out of range 0-65535");
    expect(quote("a b/ü")).toBe("a%20b/%C3%BC");
    expect(quotePlus("a b&")).toBe("a+b%26");
    expect(unquotePlus("a+b%21")).toBe("a b!");
    expect(urljoin("http://a/b/c/d;p?q", "../g")).toBe("http://a/b/g");
    expect(parseQsl("a=1&b=&c=3")).toEqual([["a", "1"], ["c", "3"]]);
  });

  test("ipaddress strictness", () => {
    expect(isIPv4Address("1.2.3.4")).toBe(true);
    expect(isIPv4Address("01.2.3.4")).toBe(false);
    expect(isIPv6Address("::1")).toBe(true);
    expect(isIPv6Address("1::2::3")).toBe(false);
  });
});

describe("mersenne and hypot", () => {
  test("seeded draws match CPython's random module", () => {
    expect(new Random(42n).random()).toBe(0.6394267984578837);
    expect(new Random(42n).randint(1, 10)).toBe(2);
    expect(new Random(0).getrandbits(32)).toBe(3626764237n);
  });

  test("hypot is exact where Math.hypot is not guaranteed to be", () => {
    expect(hypot(3, 4)).toBe(5);
    expect(hypot(1e308, 1e308)).toBe(1.4142135623730951e308);
    expect(hypot(Infinity, Number.NaN)).toBe(Infinity);
  });
});

describe("values and plain-values", () => {
  test("Value-model equality, ordering and truth", () => {
    expect(valuesEqual(1n, new Float(1))).toBe(true);
    expect(valuesEqual(true, 1n)).toBe(true);
    expect(valuesEqual(9007199254740993n, new Float(9007199254740992))).toBe(false);
    expect(valuesEqual(new Float(Number.NaN), new Float(Number.NaN))).toBe(false);
    expect(compareValues(["a"], ["b"])).toBeLessThan(0);
    expect(truthy(new Map())).toBe(false);
    expect(iterateOrEmpty("ab")).toEqual(["a", "b"]);
    expect(scalarText(new Float(1.5))).toBe("1.5");
    const original = [new Map([["k", [1n]]])];
    const copied = deepCopy(original) as typeof original;
    expect(copied[0]).not.toBe(original[0]);
    expect(valuesEqual(copied, original)).toBe(true);
  });

  test("plain JS values print like Python", () => {
    expect(plainTruthy({})).toBe(false);
    expect(plainTruthy(Number.NaN)).toBe(true);
    expect(plainStr([1, "a", null, 1e16])).toBe("[1, 'a', None, 1e+16]");
    expect(jsonStr({ n: 1e16 })).toBe("{'n': 10000000000000000}");
    expect(isRecord([])).toBe(false);
    expect(ownValue({ a: 1 }, "toString")).toBeUndefined();
    expect(equalsTrue(1)).toBe(true);
  });
});

describe("os-errors and exceptions", () => {
  test("error text matches Python's OSError and subprocess messages", () => {
    expect(fromErrno(ENOENT, "/x").text()).toBe("[Errno 2] No such file or directory: '/x'");
    expect(calledProcessText(["ls", "-x"], 2)).toBe("Command '['ls', '-x']' returned non-zero exit status 2.");
    expect(spawnErrorText(["nope"], ENOENT)).toBe("[Errno 2] No such file or directory: 'nope'");
    expect(parentOf("/a/b/")).toBe("/a");
    expect(nameOf("a/b/.")).toBe("b");
    expect(new PythonError("TypeError", "bad").message).toBe("TypeError: bad");
  });
});

test("a unit is only read where one is written, so a bare number never changes meaning", () => {
  expect(unitMillis("500ms")).toBe(500);
  expect(unitMillis(" 1.5s ")).toBe(1500);
  expect(unitMillis("2m")).toBe(120_000);
  expect(unitMillis("1.001s")).toBe(1001);
  expect(unitMillis("0.07m")).toBe(4200);
  expect(unitMillis("1.0005s")).toBe(1000.5);
  expect(unitMillis("0.25ms")).toBe(0.25);
  expect(plainDecimal("1.50")).toBe("1.50");
  expect(plainDecimal("1.")).toBeUndefined();
  for (const bare of ["500", "", "ms", "s", "5h", "1e3s", "-5s", "5 s", ".5s", "5.s", undefined, null, 500, true]) expect(unitMillis(bare)).toBeUndefined();
});
