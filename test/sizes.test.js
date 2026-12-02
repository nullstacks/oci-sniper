import { test } from "node:test";
import assert from "node:assert/strict";

import { pickSize } from "../src/index.js";

const sizes = [
  { ocpus: 2, memory: 12 },
  { ocpus: 1, memory: 6 },
  { ocpus: 1, memory: 3 },
];

const atMinute = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute));

test("pickSize rotates through every fallback size", () => {
  const seen = new Set();
  for (let minute = 0; minute < 60; minute += 1) {
    seen.add(pickSize(sizes, atMinute(minute)));
  }
  // Before this fix only sizes[0] and sizes[1] were ever returned.
  assert.equal(seen.size, 3);
});

test("pickSize keeps the primary dominant", () => {
  let primary = 0;
  for (let minute = 0; minute < 60; minute += 1) {
    if (pickSize(sizes, atMinute(minute)) === sizes[0]) primary += 1;
  }
  // 3 of every 4 minutes run the primary size.
  assert.equal(primary, 45);
});

test("pickSize keeps the 2:1 weighting for two sizes", () => {
  const two = sizes.slice(0, 2);
  assert.equal(pickSize(two, atMinute(0)), two[1]);
  assert.equal(pickSize(two, atMinute(1)), two[0]);
  assert.equal(pickSize(two, atMinute(2)), two[0]);
  assert.equal(pickSize(two, atMinute(3)), two[1]);
});
