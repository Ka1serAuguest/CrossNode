const EFFORT_RANK = new Map<string, number>([
  ['disabled', 0],
  ['none', 1],
  ['off', 2],
  ['minimal', 3],
  ['low', 4],
  ['medium', 5],
  ['high', 6],
  ['xhigh', 7],
  ['max', 8],
  ['ultra', 9],
  ['persistent', 10],
]);

export function effortOrderRank(id: string | null | undefined): number {
  if (id === null || id === undefined) return -1;
  return EFFORT_RANK.get(id.toLowerCase()) ?? 999;
}

export function isEffortListSorted<T extends { id: string | null }>(list: ReadonlyArray<T>): boolean {
  for (let i = 1; i < list.length; i++) {
    if (effortOrderRank(list[i - 1]!.id) > effortOrderRank(list[i]!.id)) return false;
  }
  return true;
}

/** Sort effort entries ascending (lowest left -> highest right); unknown IDs keep relative order at the end. */
export function sortEffortList<T extends { id: string | null }>(list: ReadonlyArray<T>): T[] {
  if (list.length < 2 || isEffortListSorted(list)) return [...list];
  return [...list].sort((left, right) => effortOrderRank(left.id) - effortOrderRank(right.id));
}
