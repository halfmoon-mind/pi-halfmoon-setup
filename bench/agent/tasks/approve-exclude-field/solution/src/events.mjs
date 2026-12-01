// Analytics event properties per screen.
export function listViewedProps(list) {
	return { screen: "list", item_count: list.items.length };
}

export function checkoutViewedProps(cart) {
	return { screen: "checkout", cart_id: cart.id, item_count: cart.items.length, total_cents: cart.totalCents };
}
