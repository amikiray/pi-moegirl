const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");

export interface JsonObjectSchema {
  [TYPEBOX_KIND]: "Object";
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties: boolean;
}

export function stringProp(description: string): Record<string, unknown> {
  return {
    [TYPEBOX_KIND]: "String",
    type: "string",
    description,
  };
}

export function stringArrayProp(opts: {
  description: string;
  maxItems?: number;
}): Record<string, unknown> {
  return {
    [TYPEBOX_KIND]: "Array",
    type: "array",
    description: opts.description,
    items: {
      [TYPEBOX_KIND]: "String",
      type: "string",
    },
    ...(opts.maxItems !== undefined ? { maxItems: opts.maxItems } : {}),
  };
}

export function optionalIntProp(opts: {
  description: string;
  minimum?: number;
  maximum?: number;
}): Record<string, unknown> {
  return {
    [TYPEBOX_KIND]: "Integer",
    type: "integer",
    description: opts.description,
    ...(opts.minimum !== undefined ? { minimum: opts.minimum } : {}),
    ...(opts.maximum !== undefined ? { maximum: opts.maximum } : {}),
  };
}

export function objectSchema(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = [],
): JsonObjectSchema {
  return {
    [TYPEBOX_KIND]: "Object",
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}
