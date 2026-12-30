/**
 * Adds each of `items` to `list`. `list.push(...items)` gives the call one
 * argument for each of them, and a call holds only so many: what a long command
 * is cut into may be more, and it would then be refused for a fault of the
 * guard, not for what it does.
 */
export function append<Item>(list: Item[], items: Iterable<Item>): void {
  for (const item of items) list.push(item);
}
