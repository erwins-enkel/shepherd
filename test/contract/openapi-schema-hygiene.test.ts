/**
 * `contracts/openapi.yaml` feeds code generators whose YAML readers are stricter, and older, than
 * ours. Two mistakes parse fine here and still break them:
 *
 *   - an unquoted comma in a flow-style description splits it, and the rest becomes a stray
 *     attribute of the schema;
 *   - an unquoted `on`, `off`, `yes`, `no`, `y` or `n` is a string in YAML 1.2 and a boolean in
 *     YAML 1.1, which OpenAPI Generator's parser reads.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import YAML from "yaml";
import { TRUTH_PATH } from "../../scripts/gen-contract-rust";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const KEYWORDS = new Set([
  ...["$ref", "type", "enum", "const", "format", "default", "description", "title", "deprecated"],
  ...["properties", "required", "additionalProperties", "items", "allOf", "anyOf", "oneOf", "not"],
  ...["minimum", "maximum", "multipleOf", "minLength", "maxLength", "pattern", "nullable"],
  ...["minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties"],
]);

function strayInSchema(schema: unknown, pointer: string): string[] {
  if (!isObj(schema)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    const here = `${pointer}/${key}`;
    if (!KEYWORDS.has(key) && !key.startsWith("x-")) out.push(here);
    else if (key === "properties" && isObj(value))
      for (const [name, sub] of Object.entries(value))
        out.push(...strayInSchema(sub, `${here}/${name}`));
    else if (key === "items" || key === "not" || key === "additionalProperties")
      out.push(...strayInSchema(value, here));
    else if ((key === "allOf" || key === "anyOf" || key === "oneOf") && Array.isArray(value))
      value.forEach((branch, i) => out.push(...strayInSchema(branch, `${here}/${i}`)));
  }
  return out;
}

/** Every unknown keyword in a schema position of the document. */
function strayKeywords(node: unknown, pointer = "#"): string[] {
  if (Array.isArray(node)) return node.flatMap((v, i) => strayKeywords(v, `${pointer}/${i}`));
  if (!isObj(node)) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const here = `${pointer}/${key}`;
    if (key === "schema") return strayInSchema(value, here);
    if (here === "#/components/schemas" && isObj(value))
      return Object.entries(value).flatMap(([name, s]) => strayInSchema(s, `${here}/${name}`));
    return strayKeywords(value, here);
  });
}

const text = readFileSync(TRUTH_PATH, "utf8");

test("schemas carry only known keywords", () => {
  expect(strayKeywords(YAML.parse(text))).toEqual([]);
});

test("the stray-keyword walk finds a split description", () => {
  const doc = YAML.parse(
    "components: { schemas: { A: { properties: { a: { type: string, description: One, two. } } } } }",
  );
  expect(strayKeywords(doc)).toEqual(["#/components/schemas/A/properties/a/two."]);
});

test("YAML 1.1 and 1.2 readers see the same document", () => {
  expect(YAML.parse(text, { version: "1.1" })).toEqual(YAML.parse(text));
});
