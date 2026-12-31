/**
 * The JSON schema of a tool's arguments, made from the zod schema that parses them.
 *
 * A client reads this schema from the tool list to learn which arguments exist.
 * It was once written by hand beside the zod schema, and the two drifted: an
 * argument that the server accepted was missing from the list, so no client sent it.
 * One source cannot drift.
 */
import { z, type ZodTypeAny } from 'zod';

export type InputSchema = { type: 'object'; properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown>;

/**
 * `schema` as the `inputSchema` of an MCP tool.
 *
 * `$schema` and the definitions table are left out: some clients reject them.
 * `additionalProperties` is left out at the top: the zod object ignores an
 * argument it does not know, and a client that sends one must not be refused.
 */
export function inputSchemaOf(schema: ZodTypeAny): InputSchema {
  const json = z.toJSONSchema(schema, { target: 'draft-7', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  const { $schema: _s, definitions: _d, additionalProperties: _a, ...rest } = json;
  if (rest.type !== 'object') throw new Error('inputSchemaOf needs a zod object');
  return rest as InputSchema;
}
