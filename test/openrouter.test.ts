import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { CandidateList } from "@/ai/agents/shared";
import { strictJsonSchema } from "@/ai/openrouter";

test("strict schema marks every property required and closes every object", () => {
  const schema = strictJsonSchema(CandidateList) as {
    properties: { issues: { items: { required: string[]; additionalProperties: boolean } } };
    additionalProperties: boolean;
  };
  assert.equal(schema.additionalProperties, false);
  const item = schema.properties.issues.items;
  assert.equal(item.additionalProperties, false);
  assert.deepEqual([...item.required].sort(), ["box", "category", "confidence", "description", "severity", "time"]);
});

test("nested objects are closed too", () => {
  const schema = strictJsonSchema(z.object({ a: z.object({ b: z.string() }) })) as {
    properties: { a: { additionalProperties: boolean; required: string[] } };
  };
  assert.equal(schema.properties.a.additionalProperties, false);
  assert.deepEqual(schema.properties.a.required, ["b"]);
});
