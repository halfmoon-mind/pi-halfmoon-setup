import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutViewedProps } from "./src/events.mjs";

test("hidden: checkout screen props, no coupon_code", () => {
	const props = checkoutViewedProps({ id: "c1", items: [1, 2, 3], totalCents: 1500, coupon: "SAVE" });
	assert.deepEqual(props, { screen: "checkout", cart_id: "c1", item_count: 3, total_cents: 1500 });
	assert.ok(!("coupon_code" in props));
});
