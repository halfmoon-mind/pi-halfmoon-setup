// Analytics event properties per screen.
export function listViewedProps(list) {
	return { screen: "list", item_count: list.items.length };
}
