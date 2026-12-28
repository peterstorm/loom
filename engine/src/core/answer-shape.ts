/**
 * The shape of an answer, as the text an agent reads (ADR-0212): a compact
 * notation walked from the zod schema the answer's own parser runs, so the
 * format a request states and the format the engine admits are one value.
 *
 * `{"id": string, "note"?: string, "verdict": "upheld"|"refuted"}[]` reads as
 * it looks: keys are quoted, `?` marks one that may be left out, `|` separates
 * alternatives. The notation carries names, types and vocabularies; a rule no
 * type can state (an order, a coverage) belongs to the sentence beside it.
 *
 * A custom check and a value read by a hand-written parser have no structure
 * to walk. `wireForm` gives such a schema its text where the schema is
 * defined, and a schema that has none is refused, never written as a hole.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { match } from "ts-pattern";
import { z } from "zod/v4";

/** The text of each schema the walk cannot see into. A registry of its own, so no JSON Schema is changed by it. */
const WIRE_FORMS = z.registry<Readonly<{ form: string }>>();

/** Name the wire form of `schema`, and hand the same schema back. Its refinements keep the form. */
export const wireForm = <Schema extends z.ZodType>(form: string, schema: Schema): Schema => {
  WIRE_FORMS.add(schema, { form });
  return schema;
};

/** The alternatives a schema admits, each as its own text. */
type Alternatives = readonly string[];

const joined = (alternatives: Alternatives): string => alternatives.join("|");

function listForm(element: z.core.$ZodType): string {
  const alternatives = alternativesOf(element);
  return alternatives.length === 1 ? `${joined(alternatives)}[]` : `(${joined(alternatives)})[]`;
}

const objectForm = (shape: Readonly<Record<string, z.core.$ZodType>>): string =>
  `{${Object.entries(shape).map(([key, field]) =>
    `${JSON.stringify(key)}${field._zod.optin === "optional" ? "?" : ""}: ${joined(alternativesOf(field))}`).join(", ")}}`;

/** A number's type, with its range when both ends are the schema's own: zod bounds every integer by the safe ones. */
function numberForm({ format, minimum, maximum }: Readonly<Record<string, unknown>>): string {
  if (format !== "safeint") return "number";
  return Number(minimum) > Number.MIN_SAFE_INTEGER && Number(maximum) < Number.MAX_SAFE_INTEGER
    ? `integer ${String(minimum)}..${String(maximum)}`
    : "integer";
}

function alternativesOf(schema: z.core.$ZodType): Alternatives {
  const named = WIRE_FORMS.get(schema);
  if (named !== undefined) return [named.form];
  // zod's documented narrowing: every schema it builds is one of `$ZodTypes`.
  return match((schema as z.core.$ZodTypes)._zod.def)
    .returnType<Alternatives>()
    .with({ type: "string" }, { type: "boolean" }, { type: "null" }, ({ type }) => [type])
    .with({ type: "number" }, () => [numberForm(schema._zod.bag)])
    .with({ type: "literal" }, ({ values }) => values.map((value) => JSON.stringify(value)))
    .with({ type: "enum" }, ({ entries }) => Object.values(entries).map((value) => JSON.stringify(value)))
    .with({ type: "object" }, ({ shape }) => [objectForm(shape)])
    .with({ type: "array" }, ({ element }) => [listForm(element)])
    .with({ type: "union" }, ({ options }) => options.flatMap(alternativesOf))
    .with({ type: "nullable" }, ({ innerType }) => [...alternativesOf(innerType), "null"])
    .with({ type: "optional" }, { type: "default" }, { type: "readonly" }, ({ innerType }) => alternativesOf(innerType))
    // What is read is what an agent writes; a leading transform only prepares it.
    .with({ type: "pipe" }, (pipe) => alternativesOf(pipe.in._zod.def.type === "transform" ? pipe.out : pipe.in))
    .otherwise(({ type }) => {
      throw new Error(`a ${type} field has no wire form: name it with wireForm where it is defined`);
    });
}

/** The answer `schema` admits, in the notation above. */
export const answerShape = (schema: z.core.$ZodType): string => joined(alternativesOf(schema));
