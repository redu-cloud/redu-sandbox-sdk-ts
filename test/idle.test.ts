// The idle limit of kept API connections (nodeHttp.ts API_IDLE_MS): long enough to keep a connection across an agent's
// minute of thinking, and closed 15 s or more before the API's public edge closes it (4 Dec 2026).
import { test } from "node:test";
import assert from "node:assert/strict";
import { API_IDLE_MS, EDGE_IDLE_MS } from "../src/nodeHttp.js";

test("a kept API connection outlives a minute of an agent's thinking", () => {
    assert.ok(API_IDLE_MS >= 60_000, `API_IDLE_MS is ${API_IDLE_MS}`);
});

test("a kept API connection is closed here at least 15 s before the edge closes it", () => {
    assert.ok(API_IDLE_MS <= EDGE_IDLE_MS - 15_000, `API_IDLE_MS ${API_IDLE_MS}, EDGE_IDLE_MS ${EDGE_IDLE_MS}`);
});
