const adEntry = { key: 'inline-ad', item: null } as const

export function withInlineAdAnchor<Item>(
  items: readonly Item[],
  identify: (item: Item) => string,
  after?: number,
): { key: string, item: Item | null }[] {
  const entries: { key: string, item: Item | null }[] = items.map(item => ({ key: `item:${identify(item)}`, item }))
  if (after !== undefined) {
    entries.splice(after, 0, adEntry)
  }
  return entries
}
