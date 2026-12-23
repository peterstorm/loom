/**
 * Reads the objects out of text that was meant to be JSON and is not: a
 * missing comma or bracket, an unescaped quote, an answer cut off in the
 * middle. Used only for text a strict parse already refused, to tell what it
 * reported (ADR-0110); nothing read here is ever admitted.
 *
 * It needs no comma and no matching bracket. A string ends at a quote that
 * something a JSON string can be followed by comes after, so a quote inside a
 * claim does not end it. An object that gets a key twice is two objects whose
 * bracket between them is missing. Total: any text gives a list. Pure.
 */

/** One object's own scalar members. A nested object is an object of its own. */
export type LooseObject = ReadonlyMap<string, string | number | boolean | null>;

type Frame = { readonly members: Map<string, string | number | boolean | null>; key: string | null };

/** What may follow a string that has ended: its colon, a closing bracket, a comma and the next value, the next key, or the end. */
const AFTER_STRING = /\s*(?:$|[:}\]]|,\s*(?:$|["{}[\]]|-?\d|(?:true|false|null)\b)|"[^"\\\n]*"\s*:)/y;
const SCALAR = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null/y;
const COLON = /\s*:/y;

const matchAt = (pattern: RegExp, text: string, at: number): string | null => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
};

/** The end of the string whose opening quote is at `open`: the index of its closing quote, or the text's length. */
function stringEnd(text: string, open: number): number {
  for (let at = open + 1; at < text.length; at += 1) {
    if (text[at] === "\\") at += 1;
    else if (text[at] === '"' && matchAt(AFTER_STRING, text, at + 1) !== null) return at;
  }
  return text.length;
}

/** The value a string's raw characters stand for; a quote, control character or backslash that should have been escaped stands for itself. */
function stringValue(raw: string): string {
  const escaped = raw.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])|["\\\u0000-\u001f]/g, (part) =>
    part.length > 1 ? part : JSON.stringify(part).slice(1, -1));
  const value: unknown = JSON.parse(`"${escaped}"`);
  return typeof value === "string" ? value : raw;
}

/** Every object in `text`, in the order they open. */
export function looseObjects(text: string): readonly LooseObject[] {
  const objects: LooseObject[] = [];
  const open: Frame[] = [];
  const begin = (): Frame => {
    const frame: Frame = { members: new Map(), key: null };
    objects.push(frame.members);
    return frame;
  };
  const top = (): Frame => {
    const frame = open.at(-1) ?? begin();
    if (open.length === 0) open.push(frame);
    return frame;
  };
  const assign = (value: string | number | boolean | null): void => {
    const { key, members } = top();
    if (key === null) return;
    if (members.has(key)) open.splice(-1, 1, begin());
    top().members.set(key, value);
    top().key = null;
  };
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (character === "{") {
      top().key = null;
      open.push(begin());
    } else if (character === "}") {
      open.pop();
    } else if (character === '"') {
      const end = stringEnd(text, at);
      const value = stringValue(text.slice(at + 1, end));
      if (matchAt(COLON, text, end + 1) === null) assign(value);
      else top().key = value;
      at = end;
    } else {
      const scalar = matchAt(SCALAR, text, at);
      if (scalar === null) continue;
      const value: unknown = JSON.parse(scalar.replace(/^(-?)0+(?=\d)/, "$1"));
      if (typeof value === "number" || typeof value === "boolean" || value === null) assign(value);
      at += scalar.length - 1;
    }
  }
  return Object.freeze(objects);
}
