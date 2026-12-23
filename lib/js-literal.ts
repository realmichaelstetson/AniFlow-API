/**
 * Parses a JavaScript data literal (as embedded in server-rendered pages) without executing it.
 *
 * Accepts what serializers emit: objects with bare or quoted keys, arrays, strings, numbers,
 * booleans, null, undefined / `void 0`, `!0` / `!1` and `new Date(...)`. Anything else, such as
 * a function call or an identifier, throws a SyntaxError.
 */
const MAX_DEPTH = 100;

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

const KEYWORDS: Record<string, unknown> = {
  true: true,
  false: false,
  null: null,
  undefined: undefined,
  NaN: NaN,
  Infinity: Infinity,
  "void 0": undefined,
  "!0": true,
  "!1": false,
};

const WHITESPACE = /\s*/y;
const KEYWORD = /(?:true|false|null|undefined|NaN|Infinity|void 0)(?![\w$])|![01](?![\w$.])/y;
const NUMBER = /[+-]?(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|Infinity)(?![\w$])/y;
const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const NEW_DATE = /new Date\(/y;
const PLAIN_CHARS = /[^"'`\\\n\r]+/y;
const HEX_ESCAPE = /x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]{1,6})\}/y;

export function parseJsLiteral(source: string): unknown {
  let pos = 0;

  const fail = (): never => {
    throw new SyntaxError(`Unsupported JavaScript literal at position ${pos}`);
  };

  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = pos;
    const result = pattern.exec(source);
    if (result) pos += result[0].length;
    return result;
  };

  const consume = (char: string): boolean => {
    match(WHITESPACE);
    if (source[pos] !== char) return false;
    pos++;
    return true;
  };

  const expect = (char: string) => {
    if (!consume(char)) fail();
  };

  const parseString = (): string => {
    const quote = source[pos++];
    let out = "";
    while (pos < source.length) {
      const plain = match(PLAIN_CHARS);
      if (plain) out += plain[0];

      const char = source[pos];
      if (char === quote) {
        pos++;
        return out;
      }
      if (char === "\\") {
        pos++;
        const hex = match(HEX_ESCAPE);
        if (hex) {
          const code = parseInt(hex[1] || hex[2] || hex[3], 16);
          if (code > 0x10ffff) fail();
          out += String.fromCodePoint(code);
        } else {
          const escaped = source[pos++];
          if (escaped === undefined || escaped === "x" || escaped === "u") fail();
          if (escaped !== "\n") out += ESCAPES[escaped] ?? escaped;
        }
      } else if (char === '"' || char === "'" || char === "`") {
        out += char;
        pos++;
      } else {
        fail();
      }
    }
    return fail();
  };

  const parseArray = (depth: number): unknown[] => {
    const items: unknown[] = [];
    pos++;
    while (!consume("]")) {
      // Elided elements (`[,1]`) are how serializers write sparse arrays
      if (consume(",")) {
        items.push(undefined);
        continue;
      }
      items.push(parseValue(depth + 1));
      if (!consume(",")) {
        expect("]");
        break;
      }
    }
    return items;
  };

  const parseObject = (depth: number): Record<string, unknown> => {
    const entries: Array<[string, unknown]> = [];
    pos++;
    while (!consume("}")) {
      const quoted = source[pos] === '"' || source[pos] === "'";
      const key = quoted ? parseString() : (match(IDENTIFIER) || match(NUMBER) || fail())[0];
      expect(":");
      entries.push([key, parseValue(depth + 1)]);
      if (!consume(",")) {
        expect("}");
        break;
      }
    }
    // fromEntries defines own properties, so a "__proto__" key cannot alter the prototype
    return Object.fromEntries(entries);
  };

  const parseValue = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail();
    match(WHITESPACE);

    const char = source[pos];
    if (char === "{") return parseObject(depth);
    if (char === "[") return parseArray(depth);
    if (char === '"' || char === "'") return parseString();

    const keyword = match(KEYWORD);
    if (keyword) return KEYWORDS[keyword[0]];

    const number = match(NUMBER);
    if (number) return Number(number[0]);

    if (match(NEW_DATE)) {
      const value = parseValue(depth + 1);
      expect(")");
      return new Date(value as string | number);
    }
    return fail();
  };

  const value = parseValue(0);
  match(WHITESPACE);
  if (pos !== source.length) fail();
  return value;
}
