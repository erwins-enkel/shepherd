/**
 * `contracts/openapi.kotlin.yaml` is OpenAPI Generator's input for the Android client, derived from
 * the truth file by `scripts/gen-contract-kotlin.ts`. That the generated Kotlin compiles and
 * decodes is `android/client`'s job; this pins the derivation itself.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import YAML from "yaml";
import {
  deriveKotlinSpec,
  DERIVED_PATH,
  KOTLIN_OPENAPI_VERSION,
  multiBodyOperations,
} from "../../scripts/gen-contract-kotlin";
import { isObj, type Obj, TRUTH_PATH } from "../../scripts/gen-contract-rust";

const truthText = readFileSync(TRUTH_PATH, "utf8");
const derivedText = readFileSync(DERIVED_PATH, "utf8");
const truth = YAML.parse(truthText) as Obj;
const derived = YAML.parse(derivedText) as Obj;

const schemasOf = (doc: Obj) => (doc.components as { schemas: Record<string, Obj> }).schemas;
const deriveSchema = async (schema: Obj, others: Obj = {}) => {
  const doc = { openapi: "3.1.0", components: { schemas: { A: schema, ...others } } };
  return schemasOf(YAML.parse(await deriveKotlinSpec(YAML.stringify(doc))) as Obj).A;
};

function nodes(v: unknown, path = "#"): { path: string; node: Obj }[] {
  if (Array.isArray(v)) return v.flatMap((item, i) => nodes(item, `${path}/${i}`));
  if (!isObj(v)) return [];
  return [
    { path, node: v },
    ...Object.entries(v).flatMap(([k, child]) => nodes(child, `${path}/${k}`)),
  ];
}
const operationIds = (doc: Obj) =>
  nodes(doc.paths)
    .map(({ node }) => node.operationId)
    .filter((id) => typeof id === "string");

describe("OpenAPI Generator (Kotlin) derivation", () => {
  test("the committed file is what a fresh derivation produces", async () => {
    expect(derivedText).toBe(await deriveKotlinSpec(truthText));
  });

  test("declares OpenAPI 3.0 and reads the same under YAML 1.1", () => {
    expect(derived.openapi).toBe(KOTLIN_OPENAPI_VERSION);
    expect(YAML.parse(derivedText, { version: "1.1" })).toEqual(derived);
  });

  test("no construct the generator mishandles survives", () => {
    const offenders: string[] = [];
    for (const { path, node } of nodes(derived)) {
      // A `properties` map's keys are names, not keywords; x-* blocks are not schemas.
      if (path.endsWith("/properties") || path.startsWith("#/x-")) continue;
      if (Array.isArray(node.type)) offenders.push(`${path} type array`);
      for (const key of ["const", "oneOf", "anyOf"])
        if (key in node) offenders.push(`${path} ${key}`);
      if (Array.isArray(node.enum) && !node.enum.every((m) => typeof m === "string"))
        offenders.push(`${path} non-string enum`);
      if ("additionalProperties" in node && "properties" in node)
        offenders.push(`${path} additionalProperties beside properties`);
    }
    expect(offenders).toEqual([]);
  });

  test("every operation and component schema of the truth file is still there", () => {
    expect(operationIds(derived)).toEqual(operationIds(truth));
    expect(Object.keys(schemasOf(derived))).toEqual(Object.keys(schemasOf(truth)));
  });

  test("operations with two success bodies answer a free-form value", () => {
    expect(multiBodyOperations(truth)).toEqual(["createSession", "redirectRemoteDispatch"]);
    expect(multiBodyOperations(derived)).toEqual([]);
    const create = nodes(derived.paths).find(({ node }) => node.operationId === "createSession")!;
    const responses = create.node.responses as Record<string, Obj>;
    for (const status of ["200", "201"]) {
      const content = responses[status]!.content as { "application/json": { schema: Obj } };
      expect(Object.keys(content["application/json"].schema)).toEqual(["description"]);
    }
  });

  test("string enums keep their members; an open-enum union becomes the known enum", async () => {
    expect(schemasOf(derived).SessionStatus!.enum).toEqual(schemasOf(truth).SessionStatus!.enum);
    const known = { type: "string", enum: ["a"] };
    const union = { anyOf: [{ $ref: "#/components/schemas/K" }, { type: "string" }] };
    expect(await deriveSchema(union, { K: known })).toEqual({
      type: "string",
      enum: ["a"],
    });
    expect(
      await deriveSchema({ type: "object", properties: { k: union } }, { K: known }),
    ).toMatchObject({ properties: { k: { allOf: [{ $ref: "#/components/schemas/K" }] } } });
  });

  test("literals: string const → enum, anything else → its plain type", async () => {
    expect(await deriveSchema({ type: "string", const: "x" })).toEqual({
      type: "string",
      enum: ["x"],
    });
    expect(await deriveSchema({ type: "boolean", const: true })).toEqual({ type: "boolean" });
    expect(await deriveSchema({ type: ["integer", "null"], enum: [1, null] })).toEqual({
      type: "integer",
      nullable: true,
    });
  });

  test("an object with typed extra keys becomes a map only when the types agree", async () => {
    const n = { type: "integer" };
    const object = { type: "object", required: ["a"], additionalProperties: n };
    expect(await deriveSchema({ ...object, properties: { a: n } })).toEqual({
      type: "object",
      additionalProperties: n,
    });
    expect(deriveSchema({ ...object, properties: { a: { type: "string" } } })).rejects.toThrow(
      "#/components/schemas/A",
    );
  });

  test("a map of inline enum values becomes a map of strings", async () => {
    const values = { type: "string", enum: ["repo", "rechner"] };
    expect(await deriveSchema({ type: "object", additionalProperties: values })).toEqual({
      type: "object",
      additionalProperties: { type: "string" },
    });
    expect(nodes(derived).filter(({ path }) => path.endsWith("/additionalProperties"))).not.toEqual(
      [],
    );
    for (const { path, node } of nodes(derived))
      if (path.endsWith("/additionalProperties")) expect(node).not.toHaveProperty("enum");
  });

  test("Kotlin-only properties join the typed ones, and never shadow one", async () => {
    const schema = (extra: Obj) => ({
      type: "object",
      additionalProperties: true,
      properties: { a: { type: "string" } },
      "x-shepherd-kotlin-properties": extra,
    });
    expect(await deriveSchema(schema({ b: { type: ["string", "null"] } }))).toEqual({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string", nullable: true } },
    });
    expect(deriveSchema(schema({ a: { type: "string" } }))).rejects.toThrow("already in");
    const session = schemasOf(derived).Session!.properties as Obj;
    expect(session.egressDegraded).toMatchObject({ type: "boolean" });
    expect(session.codexLaunchId).toMatchObject({ type: "string" });
    const refusal = schemasOf(derived).PlacementRefusal!.properties as Obj;
    expect(refusal.missing).toMatchObject({ type: "array" });
  });

  test("a value whose explicit null means something stays free-form", async () => {
    const marked = { type: ["string", "null"], "x-shepherd-kotlin-free-form": true };
    const out = (await deriveSchema({ type: "object", properties: { a: marked } }))!;
    expect(Object.keys((out.properties as Obj).a as Obj)).toEqual(["description"]);
    const patch = schemasOf(derived).EpicRunPatch!.properties as Obj;
    for (const name of ["agentProvider", "model", "effort", "machine"])
      expect(Object.keys(patch[name] as Obj)).toEqual(["description"]);
    expect(Object.keys(schemasOf(derived).EpicAutoFixState!)).toEqual(["description"]);
  });

  test("throws with the pointer on a construct it has no rule for", () => {
    expect(deriveSchema({ type: "object", patternProperties: {} })).rejects.toThrow(
      'unsupported schema keyword "patternProperties" at #/components/schemas/A',
    );
    expect(
      deriveSchema({ oneOf: [{ type: "string" }, { type: "integer" }], minLength: 1 }),
    ).rejects.toThrow('sibling key "minLength"');
    expect(deriveSchema({ const: true })).rejects.toThrow('needs a "type"');
  });
});
