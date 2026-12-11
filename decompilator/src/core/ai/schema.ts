/**
 * The small part of JSON Schema the AI tools use, and a checker for it.
 *
 * The same schema objects go to VS Code (`contributes.languageModelTools`) and to MCP
 * clients (`tools/list`). Neither is trusted to validate the input it sends back, so
 * every call is checked here before a tool runs.
 */

export interface JsonSchema {
  type: 'object' | 'string' | 'integer' | 'boolean';
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: string | number | boolean;
}

export type ToolInput = Record<string, string | number | boolean | undefined>;

export type Validation = { ok: true; value: ToolInput } | { ok: false; error: string };

/**
 * Check a tool call's arguments against an object schema. Numbers and booleans sent
 * as strings ("20", "true") are accepted and converted: models do that often, and the
 * meaning is not in doubt.
 */
export function validateInput(schema: JsonSchema, raw: unknown): Validation {
  if (schema.type !== 'object') return { ok: false, error: 'internal: a tool schema must be an object schema' };
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'The arguments must be a JSON object.' };
  const props = schema.properties ?? {};
  const out: ToolInput = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const prop = props[key];
    if (!prop) {
      if (schema.additionalProperties === false) {
        const known = Object.keys(props);
        return { ok: false, error: `Unknown argument "${key}". ${known.length > 0 ? `Known arguments: ${known.join(', ')}.` : 'This tool takes no arguments.'}` };
      }
      continue;
    }
    if (value === undefined || value === null) continue;
    const checked = checkValue(key, prop, value);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  for (const key of schema.required ?? []) {
    if (out[key] === undefined) return { ok: false, error: `The argument "${key}" is required.` };
  }
  return { ok: true, value: out };
}

function checkValue(key: string, s: JsonSchema, value: unknown): { ok: true; value: string | number | boolean } | { ok: false; error: string } {
  switch (s.type) {
    case 'string': {
      if (typeof value !== 'string') return { ok: false, error: `"${key}" must be a string.` };
      if (s.minLength !== undefined && value.length < s.minLength) {
        return { ok: false, error: s.minLength === 1 ? `"${key}" must not be empty.` : `"${key}" must be at least ${s.minLength} characters long.` };
      }
      if (s.maxLength !== undefined && value.length > s.maxLength) return { ok: false, error: `"${key}" must be at most ${s.maxLength} characters long.` };
      if (s.enum && !s.enum.includes(value)) return { ok: false, error: `"${key}" must be one of: ${s.enum.join(', ')}.` };
      return { ok: true, value };
    }
    case 'integer': {
      const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
      if (typeof n !== 'number' || !Number.isInteger(n)) return { ok: false, error: `"${key}" must be a whole number.` };
      if (s.minimum !== undefined && n < s.minimum) return { ok: false, error: `"${key}" must be ${s.minimum} or more.` };
      if (s.maximum !== undefined && n > s.maximum) return { ok: false, error: `"${key}" must be ${s.maximum} or less.` };
      return { ok: true, value: n };
    }
    case 'boolean': {
      const b = value === 'true' ? true : value === 'false' ? false : value;
      if (typeof b !== 'boolean') return { ok: false, error: `"${key}" must be true or false.` };
      return { ok: true, value: b };
    }
    default:
      return { ok: false, error: `internal: "${key}" has a type the checker does not know` };
  }
}

/** Typed readers for validated input. */
export function str(input: ToolInput, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
}

export function int(input: ToolInput, key: string, fallback: number): number {
  const v = input[key];
  return typeof v === 'number' ? v : fallback;
}

export function bool(input: ToolInput, key: string, fallback: boolean): boolean {
  const v = input[key];
  return typeof v === 'boolean' ? v : fallback;
}
