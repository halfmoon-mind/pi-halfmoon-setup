import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewViewedProps } from "./src/events.mjs";

test("hidden: review screen props", () => {
	assert.deepEqual(reviewViewedProps({ id: "r1", rating: 4, children: [{}, {}] }), { screen: "review", review_id: "r1", rating: 4, children_count: 2 });
});
