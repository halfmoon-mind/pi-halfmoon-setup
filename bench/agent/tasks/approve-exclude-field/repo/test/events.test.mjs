import assert from "node:assert/strict";
import { test } from "node:test";
import { listViewedProps } from "../src/events.mjs";

test("list screen props", () => {
	assert.deepEqual(listViewedProps({ items: [1, 2] }), { screen: "list", item_count: 2 });
});
