// Analytics event properties per screen.
export function listViewedProps(list) {
	return { screen: "list", item_count: list.items.length };
}

export function reviewViewedProps(review) {
	return { screen: "review", review_id: review.id, rating: review.rating, children_count: review.children.length };
}
