import { ValidationError } from "./errors.js";
import { normalizeRelType } from "./ids.js";
import type { JsonObject } from "./models.js";
import { cleanText } from "./ops.js";
import {
  asSchema,
  checkProperties,
  entityIndex,
  type ParsedPropertySpec,
  type PropertyType,
  propertySpecs,
  type Schema,
} from "./schema.js";
import { requireJsonMapping } from "./validate.js";

const TYPES: Record<PropertyType, string> = {
  string: "string",
  integer: "number",
  float: "number",
  boolean: "boolean",
  datetime: "string",
  json: "Exclude<JsonValue, null>",
};
const RESERVED = [
  "Entity",
  "Exclude",
  "False",
  "JsonValue",
  "Literal",
  "None",
  "NotRequired",
  "Promise",
  "PropertySpec",
  "Record",
  "Relation",
  "SelfGraph",
  "True",
  "TypedDict",
];
type Kind = "entity" | "relation";
interface GeneratedPropertySpec extends Partial<ParsedPropertySpec> {
  name: string;
  type: PropertyType;
  required: boolean;
}

/**
 * Validate the properties of a generated model.
 * @param kind (Kind): the record kind.
 * @param ref (string): the record ID or type being created.
 * @param properties (JsonObject): the properties to validate.
 * @param specs (GeneratedPropertySpec[]): the generated property declarations.
 * @return (JsonObject): the validated properties.
 */
export function checkGeneratedProperties(
  kind: Kind,
  ref: string,
  properties: JsonObject,
  specs: readonly GeneratedPropertySpec[],
): JsonObject {
  requireJsonMapping("properties", properties);
  const checked = properties ?? {};
  const warnings = checkProperties(kind, ref, checked, specs);
  if (warnings.length)
    throw new ValidationError(warnings.map((warning) => warning.message).join("; "), { code: "schema_violation" });
  return checked;
}

function allocateSymbol(name: string, used: Set<string>): string {
  const words = name.match(/[A-Za-z0-9]+/g) ?? [];
  let base = words
    .map((word) => word[0]!.toUpperCase() + (word === word.toUpperCase() ? word.slice(1).toLowerCase() : word.slice(1)))
    .join("");
  if (!base || /^[0-9]/.test(base)) base = `Type${base}`;
  let symbol = base;
  for (let suffix = 2; used.has(symbol) || used.has(`${symbol}Properties`); suffix++) symbol = `${base}${suffix}`;
  used.add(symbol);
  used.add(`${symbol}Properties`);
  return symbol;
}

function render(symbol: string, name: string, kind: Kind, specs: readonly ParsedPropertySpec[]): string {
  const storedType = JSON.stringify(name);
  const props = `${symbol}Properties`;
  const fields = specs.map((spec) => {
    const key = JSON.stringify(spec.name);
    return spec.required ? `  ${key}: ${TYPES[spec.type]};` : `  ${key}?: ${TYPES[spec.type]} | null;`;
  });
  const properties = fields.length ? `{\n${fields.join("\n")}\n}` : "Record<string, JsonValue>";
  const declarations = specs.map(({ description, ...spec }) => `  ${JSON.stringify(spec)},`);
  const propertySpecs = declarations.length ? `[\n${declarations.join("\n")}\n]` : "[]";
  const entity = kind === "entity";
  const resource = entity ? "entities" : "relations";
  const record = entity ? "Entity" : "Relation";
  const identity = entity ? "  name: string;" : "  from_entity: string;\n  to_entity: string;";
  const args = entity ? "name: string" : "from_entity: string, to_entity: string";
  const createArgs = entity ? `name, ${storedType}` : `from_entity, ${storedType}, to_entity`;
  const readFields = entity ? "name: value.name" : "from_entity: value.from_entity, to_entity: value.to_entity";
  return `export type ${props} = ${properties};
const _${symbol}Specs = ${propertySpecs} as const;

export interface ${symbol} {
  id: string;
  type: ${storedType};
${identity}
  properties: ${props};
}

export const ${symbol} = {
  async create(graph: SelfGraph, ${args}, properties: ${props}): Promise<${record}> {
    const checked = checkGeneratedProperties("${kind}", ${storedType}, properties, _${symbol}Specs);
    return graph.${resource}.create(${createArgs}, { properties: checked });
  },
  async get(graph: SelfGraph, id: string): Promise<${symbol} | null> {
    const value = await graph.${resource}.get(id);
    if (value === null || value.type !== ${storedType}) return null;
    const checked = checkGeneratedProperties("${kind}", id, value.properties, _${symbol}Specs);
    return { id: value.id, type: value.type, ${readFields}, properties: checked as ${props} };
  },
};`;
}

/**
 * Generate an importable TypeScript module from a declared schema.
 * @param schema (Schema): the schema or its JSON mapping.
 * @return (string): the TypeScript source, with a trailing newline.
 */
export function generateSchemaTypes(schema: Schema): string {
  const parsed = asSchema(schema);
  if (parsed === null)
    throw new ValidationError("schema codegen needs a schema", { code: "schema_required", field: "schema" });
  const index = entityIndex(parsed);
  const used = new Set(RESERVED);
  const blocks = [
    ...parsed.entities.map((entity) => ({
      name: entity.name,
      storedType: cleanText(entity.name),
      kind: "entity" as const,
      specs: propertySpecs(entity, index),
    })),
    ...parsed.relations.map((relation) => ({
      name: relation.type,
      storedType: normalizeRelType(relation.type),
      kind: "relation" as const,
      specs: relation.properties,
    })),
  ];
  const types = ["type SelfGraph"];
  if (parsed.entities.length) types.push("type Entity");
  if (parsed.relations.length) types.push("type Relation");
  if (blocks.some(({ specs }) => !specs.length || specs.some((spec) => spec.type === "json"))) {
    types.push("type JsonValue");
  }
  const models = blocks.map(({ name, storedType, kind, specs }) =>
    render(allocateSymbol(name, used), storedType, kind, specs),
  );
  const header = `import { checkGeneratedProperties, ${types.join(", ")} } from "@hydradb/selfgraph";`;
  return models.length ? `${[header, ...models].join("\n\n")}\n` : "export {};\n";
}
