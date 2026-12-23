import type { z } from "zod";
import {
  answersOf,
  questionAnswerSchema,
  questionAnswersSchema,
} from "./questions.js";

const lenientSchemas = new WeakMap<z.ZodType, z.ZodType>();

/**
 * The schema without its `.strict()` catchalls, so unknown response fields at any depth
 * are stripped, not refused. Known fields and checks stay. It throws on any container it
 * does not know, so a new kind of schema fails a test instead of staying strict silently.
 */
export function lenient<S extends z.ZodType>(schema: S): S {
  const known = lenientSchemas.get(schema);
  if (known) return known as S;
  const def = schema._zod.def as z.core.$ZodTypeDef & Record<string, unknown>;
  const inner = (key: string) =>
    lenient(def[key] as z.ZodType) as unknown as z.core.$ZodType;
  let derived: z.ZodType;
  // A decision's answers are a transform over entries, not an object: derive them from the entry.
  if (schema === (questionAnswersSchema as z.ZodType)) {
    derived = answersOf(lenient(questionAnswerSchema));
    lenientSchemas.set(schema, derived);
    return derived as S;
  }
  switch (def.type) {
    case "object":
      derived = schema.clone({
        ...def,
        catchall: undefined,
        shape: Object.fromEntries(
          Object.entries(def.shape as Record<string, z.ZodType>).map(
            ([key, value]) => [key, lenient(value)],
          ),
        ),
      } as never);
      break;
    case "array":
      derived = schema.clone({ ...def, element: inner("element") } as never);
      break;
    case "record": // keys stay as validated; values may carry unknown fields
      derived = schema.clone({
        ...def,
        valueType: inner("valueType"),
      } as never);
      break;
    case "union": // the question form's discriminated union
      derived = schema.clone({
        ...def,
        options: (def.options as z.ZodType[]).map(lenient),
      } as never);
      break;
    case "optional":
    case "nullable":
      derived = schema.clone({
        ...def,
        innerType: inner("innerType"),
      } as never);
      break;
    case "string":
    case "number":
    case "boolean":
    case "enum":
    case "literal":
      derived = schema;
      break;
    default:
      throw new Error(`No lenient form of a ${def.type} schema`);
  }
  lenientSchemas.set(schema, derived);
  return derived as S;
}
