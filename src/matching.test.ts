import { describe, expect, it } from 'bun:test'
import {
  agreesOnOwnSignal,
  agreesOnTitleAndSignals,
  agreesOnUniqueIdentifier,
  applyCandidateFilters,
  buildMatchIndex,
  changeFilter,
  classifyCandidateFilters,
  computeFeedProfile,
  computeMatchPolicy,
  computeSignalStats,
  dateProximityFilter,
  findMatchCandidates,
  hasLinkOnly,
  highUniquenessStrategies,
  isFragmentSibling,
  lowUniquenessStrategies,
  matchByEnclosure,
  matchByGuid,
  matchByLink,
  matchByTitle,
  resolveStrategies,
  selectMatchingItem,
} from './matching.js'
import type {
  CandidateFilter,
  CandidateFilterContext,
  ExistingItem,
  FeedProfile,
  FeedProfileSignal,
  FeedProfileStats,
  IncomingItem,
  ItemHashes,
  MatchPolicy,
  MatchResult,
  MatchStrategyContext,
  UpdateFilterContext,
} from './types.js'

const makeExistingItem = (overrides: Partial<ExistingItem> = {}): ExistingItem => {
  return {
    id: 'item-1',
    guidHash: null,
    guidFragmentHash: null,
    linkHash: null,
    linkFragmentHash: null,
    enclosureHash: null,
    titleHash: null,
    summaryHash: null,
    contentHash: null,
    ...overrides,
  }
}

const makeHashes = (overrides: Partial<ItemHashes> = {}): ItemHashes => {
  return {
    guidHash: null,
    guidFragmentHash: null,
    linkHash: null,
    linkFragmentHash: null,
    enclosureHash: null,
    titleHash: null,
    summaryHash: null,
    contentHash: null,
    ...overrides,
  }
}

const makeIncomingItem = (overrides: Partial<IncomingItem> = {}): IncomingItem => {
  return {
    guidHash: null,
    guidFragmentHash: null,
    linkHash: null,
    linkFragmentHash: null,
    enclosureHash: null,
    titleHash: null,
    summaryHash: null,
    contentHash: null,
    ...overrides,
  }
}

const zeroStats: FeedProfileStats = {
  present: 0,
  total: 0,
  presenceRate: 0,
  distinct: 0,
  uniquenessRate: 0,
}

const zeroSignal = {
  existing: zeroStats,
  incoming: zeroStats,
  effective: { presenceRate: 0, uniquenessRate: 0 },
}

const makeFeedProfile = (linkUniquenessRate: number, guidUniquenessRate = 0): FeedProfile => {
  return {
    guid: {
      ...zeroSignal,
      effective: { presenceRate: 0, uniquenessRate: guidUniquenessRate },
    },
    link: {
      ...zeroSignal,
      effective: { presenceRate: 0, uniquenessRate: linkUniquenessRate },
    },
    enclosure: zeroSignal,
    title: zeroSignal,
  }
}

describe('computeSignalStats', () => {
  it('should return full stats when all values are present and unique', () => {
    const value = ['hash-1', 'hash-2', 'hash-3']
    const expected = {
      present: 3,
      total: 3,
      presenceRate: 1.0,
      distinct: 3,
      uniquenessRate: 1.0,
    }

    expect(computeSignalStats(value)).toEqual(expected)
  })

  it('should return correct stats when some values are duplicated', () => {
    const value = ['hash-1', 'hash-1', 'hash-2', 'hash-2']
    const expected = {
      present: 4,
      total: 4,
      presenceRate: 1.0,
      distinct: 2,
      uniquenessRate: 0.5,
    }

    expect(computeSignalStats(value)).toEqual(expected)
  })

  it('should compute presence rate with mixed null values', () => {
    const value = ['hash-1', null, 'hash-2', null]
    const expected = {
      present: 2,
      total: 4,
      presenceRate: 0.5,
      distinct: 2,
      uniquenessRate: 1.0,
    }

    expect(computeSignalStats(value)).toEqual(expected)
  })

  it('should handle single present value', () => {
    const value = ['hash-1']
    const expected = {
      present: 1,
      total: 1,
      presenceRate: 1.0,
      distinct: 1,
      uniquenessRate: 1.0,
    }

    expect(computeSignalStats(value)).toEqual(expected)
  })

  it('should return zero rates for empty array', () => {
    const expected = {
      present: 0,
      total: 0,
      presenceRate: 0,
      distinct: 0,
      uniquenessRate: 0,
    }

    expect(computeSignalStats([])).toEqual(expected)
  })

  it('should return zero uniqueness when all values are null', () => {
    const value = [null, null, null]
    const expected = {
      present: 0,
      total: 3,
      presenceRate: 0,
      distinct: 0,
      uniquenessRate: 0,
    }

    expect(computeSignalStats(value)).toEqual(expected)
  })
})

describe('computeFeedProfile', () => {
  it('should return 1.0 effective uniqueness when all link hashes are unique', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', linkHash: 'l-1' }),
      makeExistingItem({ id: 'b', linkHash: 'l-2' }),
    ]
    const incomingItems = [
      makeIncomingItem({ linkHash: 'l-3' }),
      makeIncomingItem({ linkHash: 'l-4' }),
    ]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      incoming: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
    })
  })

  it('should return min of existing and incoming uniqueness rates', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', linkHash: 'l-1' }),
      makeExistingItem({ id: 'b', linkHash: 'l-1' }),
    ]
    const incomingItems = [
      makeIncomingItem({ linkHash: 'l-3' }),
      makeIncomingItem({ linkHash: 'l-4' }),
    ]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 1, uniquenessRate: 0.5 },
      incoming: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      effective: { presenceRate: 1.0, uniquenessRate: 0.5 },
    })
  })

  it('should use incoming stats when no existing items', () => {
    const existingItems: Array<ExistingItem> = []
    const incomingItems = [
      makeIncomingItem({ linkHash: 'l-1' }),
      makeIncomingItem({ linkHash: 'l-2' }),
    ]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 0, total: 0, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      incoming: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
    })
  })

  it('should use incoming stats when existing items have only null link hashes', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', linkHash: null }),
      makeExistingItem({ id: 'b', linkHash: null }),
    ]
    const incomingItems = [
      makeIncomingItem({ linkHash: 'l-1' }),
      makeIncomingItem({ linkHash: 'l-2' }),
    ]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 0, total: 2, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      incoming: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
    })
  })

  it('should use existing stats when no incoming items', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', linkHash: 'l-1' }),
      makeExistingItem({ id: 'b', linkHash: 'l-1' }),
    ]
    const incomingItems: Array<IncomingItem> = []
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 1, uniquenessRate: 0.5 },
      incoming: { present: 0, total: 0, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      effective: { presenceRate: 1.0, uniquenessRate: 0.5 },
    })
  })

  it('should fall back to incoming when neither side has present link values', () => {
    const existingItems = [makeExistingItem({ id: 'a' })]
    const incomingItems: Array<IncomingItem> = []
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 0, total: 1, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      incoming: { present: 0, total: 0, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      effective: { presenceRate: 0, uniquenessRate: 0 },
    })
  })

  it('should compute min effective rate when existing has mixed null values', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', linkHash: null }),
      makeExistingItem({ id: 'b', linkHash: 'l-1' }),
    ]
    const incomingItems = [makeIncomingItem({ linkHash: 'l-2' })]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.link).toEqual({
      existing: { present: 1, total: 2, presenceRate: 0.5, distinct: 1, uniquenessRate: 1.0 },
      incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
      effective: { presenceRate: 0.5, uniquenessRate: 1.0 },
    })
  })

  it('should compute independent stats per signal', () => {
    const existingItems = [
      makeExistingItem({
        id: 'a',
        guidHash: 'g-1',
        linkHash: 'l-shared',
        enclosureHash: 'e-1',
        titleHash: 't-shared',
      }),
      makeExistingItem({
        id: 'b',
        guidHash: 'g-2',
        linkHash: 'l-shared',
        enclosureHash: 'e-2',
        titleHash: 't-shared',
      }),
    ]
    const incomingItems = [
      makeIncomingItem({
        guidHash: 'g-3',
        linkHash: 'l-3',
        enclosureHash: 'e-3',
        titleHash: 't-3',
      }),
    ]
    const expected: FeedProfile = {
      guid: {
        existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
        incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
        effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
      },
      link: {
        existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 1, uniquenessRate: 0.5 },
        incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
        effective: { presenceRate: 1.0, uniquenessRate: 0.5 },
      },
      enclosure: {
        existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
        incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
        effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
      },
      title: {
        existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 1, uniquenessRate: 0.5 },
        incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
        effective: { presenceRate: 1.0, uniquenessRate: 0.5 },
      },
    }

    expect(computeFeedProfile(existingItems, incomingItems)).toEqual(expected)
  })

  it('should return zero stats for absent signals across both sides', () => {
    const existingItems = [makeExistingItem({ id: 'a', guidHash: 'g-1' })]
    const incomingItems = [makeIncomingItem({ guidHash: 'g-2' })]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.enclosure).toEqual({
      existing: { present: 0, total: 1, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      incoming: { present: 0, total: 1, presenceRate: 0, distinct: 0, uniquenessRate: 0 },
      effective: { presenceRate: 0, uniquenessRate: 0 },
    })
  })

  it('should return 1.0 effective rates when all items on both sides are unique', () => {
    const existingItems = [
      makeExistingItem({ id: 'a', guidHash: 'g-1' }),
      makeExistingItem({ id: 'b', guidHash: 'g-2' }),
    ]
    const incomingItems = [makeIncomingItem({ guidHash: 'g-3' })]
    const profile = computeFeedProfile(existingItems, incomingItems)

    expect(profile.guid).toEqual({
      existing: { present: 2, total: 2, presenceRate: 1.0, distinct: 2, uniquenessRate: 1.0 },
      incoming: { present: 1, total: 1, presenceRate: 1.0, distinct: 1, uniquenessRate: 1.0 },
      effective: { presenceRate: 1.0, uniquenessRate: 1.0 },
    })
  })
})

describe('hasLinkOnly', () => {
  it('should return true when only linkHash is present', () => {
    const value = makeIncomingItem({ linkHash: 'abc' })

    expect(hasLinkOnly(value)).toBe(true)
  })

  it('should return false when guidHash is also present', () => {
    const value = makeIncomingItem({
      linkHash: 'abc',
      guidHash: 'def',
    })

    expect(hasLinkOnly(value)).toBe(false)
  })

  it('should return false when enclosureHash is also present', () => {
    const value = makeIncomingItem({
      linkHash: 'abc',
      enclosureHash: 'def',
    })

    expect(hasLinkOnly(value)).toBe(false)
  })

  it('should return false when no linkHash', () => {
    const value = makeIncomingItem({ guidHash: 'abc' })

    expect(hasLinkOnly(value)).toBe(false)
  })

  it('should return false when empty', () => {
    const value = makeIncomingItem()

    expect(hasLinkOnly(value)).toBe(false)
  })
})

describe('findMatchCandidates', () => {
  it('should match on guidHash', () => {
    const value = makeHashes({ guidHash: 'guid-1' })
    const existing = [
      makeExistingItem({ id: 'a', guidHash: 'guid-1' }),
      makeExistingItem({ id: 'b', guidHash: 'guid-2' }),
    ]
    const expected = [existing[0]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should match on linkHash', () => {
    const value = makeHashes({ linkHash: 'link-1' })
    const existing = [
      makeExistingItem({ id: 'a', linkHash: 'link-1' }),
      makeExistingItem({ id: 'b', linkHash: 'link-2' }),
    ]
    const expected = [existing[0]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should match on enclosureHash', () => {
    const value = makeHashes({ enclosureHash: 'enc-1' })
    const existing = [
      makeExistingItem({ id: 'a', enclosureHash: 'enc-1' }),
      makeExistingItem({ id: 'b', enclosureHash: 'enc-2' }),
    ]
    const expected = [existing[0]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should match on titleHash', () => {
    const value = makeHashes({ titleHash: 'title-1' })
    const existing = [
      makeExistingItem({ id: 'a', titleHash: 'title-1' }),
      makeExistingItem({ id: 'b', titleHash: 'title-2' }),
    ]
    const expected = [existing[0]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should return multiple matches across different hashes', () => {
    const value = makeHashes({
      guidHash: 'guid-1',
      linkHash: 'link-2',
    })
    const existing = [
      makeExistingItem({ id: 'a', guidHash: 'guid-1' }),
      makeExistingItem({ id: 'b', linkHash: 'link-2' }),
    ]
    const expected = [existing[0], existing[1]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should not duplicate items matching on multiple hashes', () => {
    const value = makeHashes({
      guidHash: 'guid-1',
      linkHash: 'link-1',
    })
    const existing = [makeExistingItem({ id: 'a', guidHash: 'guid-1', linkHash: 'link-1' })]
    const expected = [existing[0]]

    expect(findMatchCandidates(value, existing)).toEqual(expected)
  })

  it('should return empty array when no matches', () => {
    const value = makeHashes({ guidHash: 'guid-x' })
    const existing = [makeExistingItem({ id: 'a', guidHash: 'guid-1' })]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should return empty array for empty existing items', () => {
    const value = makeHashes({ guidHash: 'guid-1' })

    expect(findMatchCandidates(value, [])).toHaveLength(0)
  })

  it('should not match on summaryHash', () => {
    const value = makeHashes({ summaryHash: 'sum-1' })
    const existing = [
      makeExistingItem({ id: 'a', summaryHash: 'sum-1' }),
      makeExistingItem({ id: 'b', summaryHash: 'sum-2' }),
    ]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should not match on contentHash', () => {
    const value = makeHashes({ contentHash: 'cnt-1' })
    const existing = [
      makeExistingItem({ id: 'a', contentHash: 'cnt-1' }),
      makeExistingItem({ id: 'b', contentHash: 'cnt-2' }),
    ]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should not match on titleHash when strong hashes present', () => {
    const value = makeHashes({
      guidHash: 'guid-1',
      titleHash: 'title-1',
    })
    const existing = [makeExistingItem({ id: 'a', titleHash: 'title-1' })]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should not match on guidFragmentHash', () => {
    const value = makeHashes({ guidFragmentHash: 'gf-1' })
    const existing = [makeExistingItem({ id: 'a', guidFragmentHash: 'gf-1' })]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should not match on linkFragmentHash', () => {
    const value = makeHashes({ linkFragmentHash: 'lf-1' })
    const existing = [makeExistingItem({ id: 'a', linkFragmentHash: 'lf-1' })]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })

  it('should not match on null hash values', () => {
    const value = makeHashes()
    const existing = [makeExistingItem({ id: 'a', guidHash: null, linkHash: null })]

    expect(findMatchCandidates(value, existing)).toHaveLength(0)
  })
})

describe('buildMatchIndex', () => {
  it('should match on guidHash', () => {
    const existing = [
      makeExistingItem({ id: 'a', guidHash: 'guid-1' }),
      makeExistingItem({ id: 'b', guidHash: 'guid-2' }),
    ]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({ guidHash: 'guid-1' })
    const expected = [existing[0]]

    expect(findCandidates(value)).toEqual(expected)
  })

  it('should match on linkHash', () => {
    const existing = [
      makeExistingItem({ id: 'a', linkHash: 'link-1' }),
      makeExistingItem({ id: 'b', linkHash: 'link-2' }),
    ]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({ linkHash: 'link-1' })
    const expected = [existing[0]]

    expect(findCandidates(value)).toEqual(expected)
  })

  it('should return multiple matches across different hashes', () => {
    const existing = [
      makeExistingItem({ id: 'a', guidHash: 'guid-1' }),
      makeExistingItem({ id: 'b', linkHash: 'link-2' }),
    ]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({
      guidHash: 'guid-1',
      linkHash: 'link-2',
    })
    const expected = [existing[0], existing[1]]

    expect(findCandidates(value)).toEqual(expected)
  })

  it('should not duplicate items matching on multiple hashes', () => {
    const existing = [makeExistingItem({ id: 'a', guidHash: 'guid-1', linkHash: 'link-1' })]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({
      guidHash: 'guid-1',
      linkHash: 'link-1',
    })
    const expected = [existing[0]]

    expect(findCandidates(value)).toEqual(expected)
  })

  it('should not match on titleHash when strong hashes present', () => {
    const existing = [makeExistingItem({ id: 'a', titleHash: 'title-1' })]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({
      guidHash: 'guid-1',
      titleHash: 'title-1',
    })

    expect(findCandidates(value)).toHaveLength(0)
  })

  it('should not match on summaryHash', () => {
    const existing = [makeExistingItem({ id: 'a', summaryHash: 'sum-1' })]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({ summaryHash: 'sum-1' })

    expect(findCandidates(value)).toHaveLength(0)
  })

  it('should return empty array when no matches', () => {
    const existing = [makeExistingItem({ id: 'a', guidHash: 'guid-1' })]
    const findCandidates = buildMatchIndex(existing)
    const value = makeHashes({ guidHash: 'guid-x' })

    expect(findCandidates(value)).toHaveLength(0)
  })

  it('should return empty array for empty existing items', () => {
    const findCandidates = buildMatchIndex([])
    const value = makeHashes({ guidHash: 'guid-1' })

    expect(findCandidates(value)).toHaveLength(0)
  })
})

describe('selectMatchingItem', () => {
  it('should return undefined for empty candidates', () => {
    const value = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should return undefined when guidFragmentHash is also ambiguous', () => {
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        guidFragmentHash: 'gf-shared',
      }),
      candidates: [
        makeExistingItem({ id: 'a', guidHash: 'guid-1', guidFragmentHash: 'gf-shared' }),
        makeExistingItem({ id: 'b', guidHash: 'guid-1', guidFragmentHash: 'gf-shared' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should return undefined when guid disambiguation still ambiguous', () => {
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        linkHash: 'link-shared',
      }),
      candidates: [
        makeExistingItem({ id: 'a', guidHash: 'guid-1', linkHash: 'link-shared' }),
        makeExistingItem({ id: 'b', guidHash: 'guid-1', linkHash: 'link-shared' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should allow guid match when enclosures differ', () => {
    const candidate = makeExistingItem({ guidHash: 'guid-1', enclosureHash: 'enc-old' })
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-new',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = { match: candidate, matchedBy: 'guid' }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow guid match when enclosures are same', () => {
    const candidate = makeExistingItem({ guidHash: 'guid-1', enclosureHash: 'enc-same' })
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-same',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'guid',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow guid match when candidate has no enclosure', () => {
    const candidate = makeExistingItem({ guidHash: 'guid-1', enclosureHash: null })
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-new',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'guid',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow guid match when incoming has no enclosure', () => {
    const candidate = makeExistingItem({ guidHash: 'guid-1', enclosureHash: 'enc-existing' })
    const value = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'guid',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow link match when enclosures differ', () => {
    const candidate = makeExistingItem({ linkHash: 'link-1', enclosureHash: 'enc-old' })
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        enclosureHash: 'enc-new',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = { match: candidate, matchedBy: 'link' }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow link match when enclosures are same', () => {
    const candidate = makeExistingItem({ linkHash: 'link-1', enclosureHash: 'enc-same' })
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        enclosureHash: 'enc-same',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'link',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should allow link match when candidate has no enclosure', () => {
    const candidate = makeExistingItem({ linkHash: 'link-1', enclosureHash: null })
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        enclosureHash: 'enc-new',
      }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'link',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should return undefined when incoming has no fragment and link is ambiguous', () => {
    const value = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [
        makeExistingItem({ id: 'a', linkHash: 'link-1', linkFragmentHash: 'frag-1' }),
        makeExistingItem({ id: 'b', linkHash: 'link-1', linkFragmentHash: 'frag-2' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should prioritize enclosure over link on low-uniqueness channel', () => {
    const candidates = [
      makeExistingItem({ id: 'a', linkHash: 'link-shared', enclosureHash: 'enc-1' }),
      makeExistingItem({ id: 'b', linkHash: 'link-shared', enclosureHash: 'enc-2' }),
    ]
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-shared',
        enclosureHash: 'enc-1',
      }),
      candidates,
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidates[0],
      matchedBy: 'enclosure',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should not match on link for non-link-only item on low-uniqueness channel', () => {
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        guidHash: 'guid-x',
      }),
      candidates: [makeExistingItem({ linkHash: 'link-1' })],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should match on link for link-only item on low-uniqueness channel', () => {
    const candidate = makeExistingItem({ linkHash: 'link-1' })
    const value = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'link',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should disambiguate link matches by fragment on low-uniqueness channel for link-only item', () => {
    const target = makeExistingItem({ id: 'a', linkHash: 'link-1', linkFragmentHash: 'frag-1' })
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        linkFragmentHash: 'frag-1',
      }),
      candidates: [
        target,
        makeExistingItem({ id: 'b', linkHash: 'link-1', linkFragmentHash: 'frag-2' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = { match: target, matchedBy: 'link' }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should return undefined when fragment is also ambiguous on low-uniqueness channel', () => {
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        linkFragmentHash: 'frag-shared',
      }),
      candidates: [
        makeExistingItem({ id: 'a', linkHash: 'link-1', linkFragmentHash: 'frag-shared' }),
        makeExistingItem({ id: 'b', linkHash: 'link-1', linkFragmentHash: 'frag-shared' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should match on title as last resort', () => {
    const candidate = makeExistingItem({ titleHash: 'title-1' })
    const value = {
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: candidate,
      matchedBy: 'title',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should return undefined for ambiguous title matches', () => {
    const value = {
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      candidates: [
        makeExistingItem({ id: 'a', titleHash: 'title-1' }),
        makeExistingItem({ id: 'b', titleHash: 'title-1' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should not match on title when strong hashes present', () => {
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-x',
        titleHash: 'title-1',
      }),
      candidates: [makeExistingItem({ titleHash: 'title-1' })],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should not match on summary-only candidates', () => {
    const value = {
      incoming: makeIncomingItem({ summaryHash: 'sum-1' }),
      candidates: [makeExistingItem({ summaryHash: 'sum-1' })],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should not match on content-only candidates', () => {
    const value = {
      incoming: makeIncomingItem({ contentHash: 'cnt-1' }),
      candidates: [makeExistingItem({ contentHash: 'cnt-1' })],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should prefer guid over link', () => {
    const guidCandidate = makeExistingItem({ id: 'guid-match', guidHash: 'guid-1' })
    const linkCandidate = makeExistingItem({ id: 'link-match', linkHash: 'link-1' })
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        linkHash: 'link-1',
      }),
      candidates: [guidCandidate, linkCandidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: guidCandidate,
      matchedBy: 'guid',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should prefer link over enclosure on high-uniqueness channel', () => {
    const linkCandidate = makeExistingItem({ id: 'link-match', linkHash: 'link-1' })
    const encCandidate = makeExistingItem({ id: 'enc-match', enclosureHash: 'enc-1' })
    const value = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        enclosureHash: 'enc-1',
      }),
      candidates: [linkCandidate, encCandidate],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = {
      match: linkCandidate,
      matchedBy: 'link',
    }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should disambiguate multiple guid matches by enclosure when no conflict', () => {
    const target = makeExistingItem({ id: 'a', guidHash: 'guid-1', enclosureHash: 'enc-1' })
    const value = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-1',
      }),
      candidates: [
        target,
        makeExistingItem({ id: 'b', guidHash: 'guid-1', enclosureHash: 'enc-2' }),
        makeExistingItem({ id: 'c', guidHash: 'guid-1', enclosureHash: null }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = { match: target, matchedBy: 'guid' }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should return undefined for ambiguous enclosure matches on high-uniqueness channel', () => {
    const value = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [
        makeExistingItem({ id: 'a', enclosureHash: 'enc-1' }),
        makeExistingItem({ id: 'b', enclosureHash: 'enc-1' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should match on enclosure on low-uniqueness channel', () => {
    const candidate = makeExistingItem({ enclosureHash: 'enc-1' })
    const value = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [candidate],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }
    const expected: MatchResult = { match: candidate, matchedBy: 'enclosure' }

    expect(selectMatchingItem(value)).toEqual(expected)
  })

  it('should return undefined for ambiguous enclosure matches on low-uniqueness channel', () => {
    const value = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [
        makeExistingItem({ id: 'a', enclosureHash: 'enc-1' }),
        makeExistingItem({ id: 'b', enclosureHash: 'enc-1' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should return undefined for ambiguous link-only matches on low-uniqueness channel', () => {
    const value = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [
        makeExistingItem({ id: 'a', linkHash: 'link-1' }),
        makeExistingItem({ id: 'b', linkHash: 'link-1' }),
      ],
      matchPolicy: { guidReliable: false, linkReliable: false, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it('should return undefined when no hashes match any priority', () => {
    const value = {
      incoming: makeIncomingItem({ guidHash: 'guid-x' }),
      candidates: [makeExistingItem({ guidHash: 'guid-y', linkHash: 'link-1' })],
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
      candidateFilters: classifyCandidateFilters,
    }

    expect(selectMatchingItem(value)).toBeUndefined()
  })

  it.todo('should return undefined when dateProximityFilter rejects the only guid candidate', () => {
    // Incoming and candidate share guidHash but their publishedAt dates are more
    // than dateProximityDays apart, so the filter removes the candidate and no
    // match is returned even though the hashes agree.
  })
})

describe('computeMatchPolicy', () => {
  it('should set linkReliable to true when rate is 1.0', () => {
    const value = makeFeedProfile(1.0)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: false,
      linkReliable: true,
      dateProximityDays: 7,
    })
  })

  it('should set linkReliable to true when rate is exactly 0.95', () => {
    const value = makeFeedProfile(0.95)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: false,
      linkReliable: true,
      dateProximityDays: 7,
    })
  })

  it('should set linkReliable to false when rate is below 0.95', () => {
    const value = makeFeedProfile(0.94)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: false,
      linkReliable: false,
      dateProximityDays: 7,
    })
  })

  it('should set linkReliable to false when rate is 0', () => {
    const value = makeFeedProfile(0)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: false,
      linkReliable: false,
      dateProximityDays: 7,
    })
  })

  it('should set guidReliable to true when the guid rate is at the threshold', () => {
    const value = makeFeedProfile(0, 0.95)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: true,
      linkReliable: false,
      dateProximityDays: 7,
    })
  })

  it('should set guidReliable to false when the guid rate is below the threshold', () => {
    const value = makeFeedProfile(0, 0.94)

    expect(computeMatchPolicy(value)).toEqual({
      guidReliable: false,
      linkReliable: false,
      dateProximityDays: 7,
    })
  })

  it('should use custom dateProximityDays when provided', () => {
    const value = makeFeedProfile(1.0)

    expect(computeMatchPolicy(value, { dateProximityDays: 30 })).toEqual({
      guidReliable: false,
      linkReliable: true,
      dateProximityDays: 30,
    })
  })
})

describe('resolveStrategies', () => {
  it('should return high uniqueness strategies when link is reliable', () => {
    const value: MatchPolicy = { guidReliable: false, linkReliable: true, dateProximityDays: 7 }

    expect(resolveStrategies(value)).toBe(highUniquenessStrategies)
  })

  it('should return low uniqueness strategies when link is not reliable', () => {
    const value: MatchPolicy = { guidReliable: false, linkReliable: false, dateProximityDays: 7 }

    expect(resolveStrategies(value)).toBe(lowUniquenessStrategies)
  })
})

const identity = (_matchedBy: string, filtered: Array<ExistingItem>): Array<ExistingItem> => {
  return filtered
}

describe('matchByGuid', () => {
  it('should match single guid candidate', () => {
    const candidate = makeExistingItem({ guidHash: 'guid-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [candidate],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'matched',
      result: { match: candidate, matchedBy: 'guid' },
    })
  })

  it('should disambiguate by enclosure when multiple guid matches', () => {
    const target = makeExistingItem({ id: 'a', guidHash: 'guid-1', enclosureHash: 'enc-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-1',
      }),
      candidates: [
        target,
        makeExistingItem({ id: 'b', guidHash: 'guid-1', enclosureHash: 'enc-2' }),
      ],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'matched',
      result: { match: target, matchedBy: 'guid' },
    })
  })

  it('should disambiguate by guid fragment when enclosure fails', () => {
    const target = makeExistingItem({ id: 'a', guidHash: 'guid-1', guidFragmentHash: 'gf-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        guidFragmentHash: 'gf-1',
      }),
      candidates: [
        target,
        makeExistingItem({ id: 'b', guidHash: 'guid-1', guidFragmentHash: 'gf-2' }),
      ],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'matched',
      result: { match: target, matchedBy: 'guid' },
    })
  })

  it('should fall through to guid fragment when enclosure does not narrow multiple matches', () => {
    const target = makeExistingItem({
      id: 'a',
      guidHash: 'guid-1',
      enclosureHash: 'enc-same',
      guidFragmentHash: 'gf-1',
    })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        enclosureHash: 'enc-same',
        guidFragmentHash: 'gf-1',
      }),
      candidates: [
        target,
        makeExistingItem({
          id: 'b',
          guidHash: 'guid-1',
          enclosureHash: 'enc-same',
          guidFragmentHash: 'gf-2',
        }),
      ],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'matched',
      result: { match: target, matchedBy: 'guid' },
    })
  })

  it('should disambiguate by link when guid fragment fails', () => {
    const target = makeExistingItem({ id: 'a', guidHash: 'guid-1', linkHash: 'link-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        guidHash: 'guid-1',
        linkHash: 'link-1',
      }),
      candidates: [target, makeExistingItem({ id: 'b', guidHash: 'guid-1', linkHash: 'link-2' })],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'matched',
      result: { match: target, matchedBy: 'guid' },
    })
  })

  it('should return ambiguous when all disambiguation fails', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [
        makeExistingItem({ id: 'a', guidHash: 'guid-1' }),
        makeExistingItem({ id: 'b', guidHash: 'guid-1' }),
      ],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({
      outcome: 'ambiguous',
      source: 'guid',
      count: 2,
    })
  })

  it('should pass when no candidate has matching guid', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [makeExistingItem({ guidHash: 'guid-other' })],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({ outcome: 'pass' })
  })

  it('should pass when no guidHash', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [makeExistingItem({ guidHash: 'guid-1' })],
      filtered: identity,
    }

    expect(matchByGuid(context)).toEqual({ outcome: 'pass' })
  })

  it.todo('should return ambiguous when enclosure narrowing eliminates all candidates', () => {
    // Two candidates share guidHash and the incoming enclosureHash matches neither,
    // so narrowing by enclosure yields zero items. Expected: fall through past the
    // enclosure step and return ambiguous with source 'guid' and count 2.
  })
})

describe('matchByLink', () => {
  it('should match single link candidate', () => {
    const candidate = makeExistingItem({ linkHash: 'link-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [candidate],
      filtered: identity,
    }

    expect(matchByLink(context)).toEqual({
      outcome: 'matched',
      result: { match: candidate, matchedBy: 'link' },
    })
  })

  it('should disambiguate by link fragment when multiple matches', () => {
    const target = makeExistingItem({ id: 'a', linkHash: 'link-1', linkFragmentHash: 'frag-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        linkFragmentHash: 'frag-1',
      }),
      candidates: [
        target,
        makeExistingItem({ id: 'b', linkHash: 'link-1', linkFragmentHash: 'frag-2' }),
      ],
      filtered: identity,
    }

    expect(matchByLink(context)).toEqual({
      outcome: 'matched',
      result: { match: target, matchedBy: 'link' },
    })
  })

  it('should return ambiguous when fragment fails', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({
        linkHash: 'link-1',
        linkFragmentHash: 'frag-shared',
      }),
      candidates: [
        makeExistingItem({ id: 'a', linkHash: 'link-1', linkFragmentHash: 'frag-shared' }),
        makeExistingItem({ id: 'b', linkHash: 'link-1', linkFragmentHash: 'frag-shared' }),
      ],
      filtered: identity,
    }

    expect(matchByLink(context)).toEqual({
      outcome: 'ambiguous',
      source: 'link',
      count: 2,
    })
  })

  it('should pass when no candidate has matching link', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ linkHash: 'link-1' }),
      candidates: [makeExistingItem({ linkHash: 'link-other' })],
      filtered: identity,
    }

    expect(matchByLink(context)).toEqual({ outcome: 'pass' })
  })

  it('should pass when no linkHash', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [makeExistingItem({ linkHash: 'link-1' })],
      filtered: identity,
    }

    expect(matchByLink(context)).toEqual({ outcome: 'pass' })
  })
})

describe('matchByEnclosure', () => {
  it('should match single enclosure candidate', () => {
    const candidate = makeExistingItem({ enclosureHash: 'enc-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [candidate],
      filtered: identity,
    }

    expect(matchByEnclosure(context)).toEqual({
      outcome: 'matched',
      result: { match: candidate, matchedBy: 'enclosure' },
    })
  })

  it('should return ambiguous when multiple matches', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [
        makeExistingItem({ id: 'a', enclosureHash: 'enc-1' }),
        makeExistingItem({ id: 'b', enclosureHash: 'enc-1' }),
      ],
      filtered: identity,
    }

    expect(matchByEnclosure(context)).toEqual({
      outcome: 'ambiguous',
      source: 'enclosure',
      count: 2,
    })
  })

  it('should pass when no candidate has matching enclosure', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ enclosureHash: 'enc-1' }),
      candidates: [makeExistingItem({ enclosureHash: 'enc-other' })],
      filtered: identity,
    }

    expect(matchByEnclosure(context)).toEqual({ outcome: 'pass' })
  })

  it('should pass when no enclosureHash', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [makeExistingItem({ enclosureHash: 'enc-1' })],
      filtered: identity,
    }

    expect(matchByEnclosure(context)).toEqual({ outcome: 'pass' })
  })
})

describe('matchByTitle', () => {
  it('should match single title candidate', () => {
    const candidate = makeExistingItem({ titleHash: 'title-1' })
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      candidates: [candidate],
      filtered: identity,
    }

    expect(matchByTitle(context)).toEqual({
      outcome: 'matched',
      result: { match: candidate, matchedBy: 'title' },
    })
  })

  it('should return ambiguous when multiple matches', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      candidates: [
        makeExistingItem({ id: 'a', titleHash: 'title-1' }),
        makeExistingItem({ id: 'b', titleHash: 'title-1' }),
      ],
      filtered: identity,
    }

    expect(matchByTitle(context)).toEqual({
      outcome: 'ambiguous',
      source: 'title',
      count: 2,
    })
  })

  it('should pass when no candidate has matching title', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      candidates: [makeExistingItem({ titleHash: 'title-other' })],
      filtered: identity,
    }

    expect(matchByTitle(context)).toEqual({ outcome: 'pass' })
  })

  it('should pass when no titleHash', () => {
    const context: MatchStrategyContext = {
      incoming: makeIncomingItem({ guidHash: 'guid-1' }),
      candidates: [makeExistingItem({ titleHash: 'title-1' })],
      filtered: identity,
    }

    expect(matchByTitle(context)).toEqual({ outcome: 'pass' })
  })
})

describe('dateProximityFilter', () => {
  it('should allow match when dates are within threshold', () => {
    const now = new Date()
    const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: threeDaysAgo }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should reject match when dates exceed threshold', () => {
    const now = new Date()
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: thirtyDaysAgo }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({
      allow: false,
      reason: 'Date difference 30d exceeds 7d',
    })
  })

  it('should allow a guid match beyond the threshold when guids are reliable', () => {
    const now = new Date()
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: thirtyDaysAgo }),
      matchPolicy: { guidReliable: true, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should still reject a link match beyond the threshold when guids are reliable', () => {
    const now = new Date()
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'link',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: thirtyDaysAgo }),
      matchPolicy: { guidReliable: true, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({
      allow: false,
      reason: 'Date difference 30d exceeds 7d',
    })
  })

  it('should allow match when incoming has no publishedAt', () => {
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem(),
      candidate: makeExistingItem({ publishedAt: new Date() }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should allow match when candidate has no publishedAt', () => {
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: new Date() }),
      candidate: makeExistingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should allow match when neither has publishedAt', () => {
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem(),
      candidate: makeExistingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should allow match when dates are exactly at threshold', () => {
    const now = new Date()
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: sevenDaysAgo }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should reject match when dates are just beyond threshold', () => {
    const now = new Date()
    const justBeyond = new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000 + 1000))
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: justBeyond }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({
      allow: false,
      reason: 'Date difference 7d exceeds 7d',
    })
  })

  it('should respect custom dateProximityDays threshold', () => {
    const now = new Date()
    const twentyDaysAgo = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000)
    const value: CandidateFilterContext = {
      matchedBy: 'guid',
      incoming: makeIncomingItem({ publishedAt: now }),
      candidate: makeExistingItem({ publishedAt: twentyDaysAgo }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 30 },
    }

    expect(dateProximityFilter.evaluate(value)).toEqual({ allow: true })
  })

  it('should apply to guid and link matches', () => {
    expect(dateProximityFilter.appliesTo).toEqual(['guid', 'link'])
  })
})

describe('changeFilter', () => {
  it('should update when title changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ titleHash: 'title-1' }),
      incoming: makeIncomingItem({ titleHash: 'title-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when summary changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ summaryHash: 'sum-1' }),
      incoming: makeIncomingItem({ summaryHash: 'sum-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when content changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ contentHash: 'cnt-1' }),
      incoming: makeIncomingItem({ contentHash: 'cnt-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when enclosure changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ enclosureHash: 'enc-1' }),
      incoming: makeIncomingItem({ enclosureHash: 'enc-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when linkHash changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ linkHash: 'link-1' }),
      incoming: makeIncomingItem({ linkHash: 'link-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when guidFragmentHash changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ guidFragmentHash: 'gf-1' }),
      incoming: makeIncomingItem({ guidFragmentHash: 'gf-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when linkFragmentHash changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ linkFragmentHash: 'lf-1' }),
      incoming: makeIncomingItem({ linkFragmentHash: 'lf-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should not update when null and undefined are compared', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ titleHash: null, contentHash: null }),
      incoming: makeIncomingItem(),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })

  it('should update when content appears for the first time', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ contentHash: null }),
      incoming: makeIncomingItem({ contentHash: 'cnt-new' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when content disappears', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ enclosureHash: 'enc-1' }),
      incoming: makeIncomingItem({ enclosureHash: null }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  // In practice, the matching field (e.g. guidHash) is always equal between
  // incoming and existing. This test only verifies the filter's correctness
  // in isolation - it will never happen in the real pipeline.
  it('should update when guidHash differs', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ guidHash: 'guid-1' }),
      incoming: makeIncomingItem({ guidHash: 'guid-2' }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when multiple fields change at once', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({
        titleHash: 'title-1',
        linkHash: 'link-1',
        contentHash: 'cnt-1',
      }),
      incoming: makeIncomingItem({
        titleHash: 'title-2',
        linkHash: 'link-2',
        contentHash: 'cnt-2',
      }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should not update when all 8 hash fields match', () => {
    const hashes: ItemHashes = {
      guidHash: 'guid-1',
      guidFragmentHash: 'gf-1',
      linkHash: 'link-1',
      linkFragmentHash: 'lf-1',
      enclosureHash: 'enc-1',
      titleHash: 'title-1',
      contentHash: 'cnt-1',
      summaryHash: 'sum-1',
    }
    const value: UpdateFilterContext = {
      existing: makeExistingItem(hashes),
      incoming: makeIncomingItem(hashes),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })

  it('should update when publishedAt changes', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ publishedAt: new Date('2024-01-01') }),
      incoming: makeIncomingItem({ publishedAt: new Date('2024-01-02') }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  it('should update when publishedAt goes from null to a value', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem(),
      incoming: makeIncomingItem({ publishedAt: new Date('2024-01-01') }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(true)
  })

  // Use case: a feed with only <updated> never sends publishedAt, while the stored row
  // carries the fallback date the host wrote on insert.
  it('should not update when the incoming item has no publishedAt', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ publishedAt: new Date('2024-01-01') }),
      incoming: makeIncomingItem(),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })

  it('should not update when the incoming item has a null publishedAt', () => {
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ publishedAt: new Date('2024-01-01') }),
      incoming: makeIncomingItem({ publishedAt: null }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })

  it('should not update when publishedAt matches and all hashes match', () => {
    const hashes: ItemHashes = {
      guidHash: 'guid-1',
      guidFragmentHash: 'gf-1',
      linkHash: 'link-1',
      linkFragmentHash: 'lf-1',
      enclosureHash: 'enc-1',
      titleHash: 'title-1',
      contentHash: 'cnt-1',
      summaryHash: 'sum-1',
    }
    const publishedAt = new Date('2024-01-01')
    const value: UpdateFilterContext = {
      existing: makeExistingItem({ ...hashes, publishedAt }),
      incoming: makeIncomingItem({ ...hashes, publishedAt }),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })

  it('should not update when both publishedAt are undefined and all hashes match', () => {
    const hashes: ItemHashes = {
      guidHash: 'guid-1',
      guidFragmentHash: 'gf-1',
      linkHash: 'link-1',
      linkFragmentHash: 'lf-1',
      enclosureHash: 'enc-1',
      titleHash: 'title-1',
      contentHash: 'cnt-1',
      summaryHash: 'sum-1',
    }
    const value: UpdateFilterContext = {
      existing: makeExistingItem(hashes),
      incoming: makeIncomingItem(hashes),
      matchedBy: 'guid',
    }

    expect(changeFilter.shouldUpdate(value)).toBe(false)
  })
})

describe('applyCandidateFilters', () => {
  it('should return all candidates when no filters apply', () => {
    const candidates = [makeExistingItem({ id: 'a' }), makeExistingItem({ id: 'b' })]
    const filter: CandidateFilter = {
      name: 'irrelevant',
      appliesTo: ['enclosure'],
      evaluate: () => {
        return { allow: false, reason: 'blocked' }
      },
    }
    const result = applyCandidateFilters({
      candidates,
      matchedBy: 'guid',
      filters: [filter],
      incoming: makeIncomingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    })

    expect(result).toEqual(candidates)
  })

  it('should filter candidates using applicable filter', () => {
    const candidates = [
      makeExistingItem({ id: 'a', titleHash: 'title-1' }),
      makeExistingItem({ id: 'b', titleHash: 'title-2' }),
    ]
    const filter: CandidateFilter = {
      name: 'titleMatch',
      appliesTo: ['guid'],
      evaluate: (context) => {
        if (context.candidate.titleHash !== context.incoming.titleHash) {
          return { allow: false, reason: 'Title mismatch' }
        }

        return { allow: true }
      },
    }
    const result = applyCandidateFilters({
      candidates,
      matchedBy: 'guid',
      filters: [filter],
      incoming: makeIncomingItem({ titleHash: 'title-1' }),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    })
    const expected = [candidates[0]]

    expect(result).toEqual(expected)
  })

  it('should apply filter to all match types', () => {
    const filter: CandidateFilter = {
      name: 'blockAll',
      appliesTo: ['guid', 'link', 'enclosure', 'title'],
      evaluate: () => {
        return { allow: false, reason: 'blocked' }
      },
    }
    const candidates = [makeExistingItem({ id: 'a' })]
    const result = applyCandidateFilters({
      candidates,
      matchedBy: 'title',
      filters: [filter],
      incoming: makeIncomingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    })

    expect(result).toHaveLength(0)
  })

  it('should apply filters sequentially', () => {
    const filterA: CandidateFilter = {
      name: 'removeB',
      appliesTo: ['guid', 'link', 'enclosure', 'title'],
      evaluate: (context) => {
        return context.candidate.id === 'b'
          ? { allow: false, reason: 'removed b' }
          : { allow: true }
      },
    }
    const filterB: CandidateFilter = {
      name: 'removeC',
      appliesTo: ['guid', 'link', 'enclosure', 'title'],
      evaluate: (context) => {
        return context.candidate.id === 'c'
          ? { allow: false, reason: 'removed c' }
          : { allow: true }
      },
    }
    const candidates = [
      makeExistingItem({ id: 'a' }),
      makeExistingItem({ id: 'b' }),
      makeExistingItem({ id: 'c' }),
    ]
    const result = applyCandidateFilters({
      candidates,
      matchedBy: 'guid',
      filters: [filterA, filterB],
      incoming: makeIncomingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    })
    const expected = [candidates[0]]

    expect(result).toEqual(expected)
  })

  it('should return empty array when all candidates are removed', () => {
    const filter: CandidateFilter = {
      name: 'blockAll',
      appliesTo: ['guid', 'link', 'enclosure', 'title'],
      evaluate: () => {
        return { allow: false, reason: 'blocked' }
      },
    }
    const candidates = [makeExistingItem({ id: 'a' }), makeExistingItem({ id: 'b' })]
    const result = applyCandidateFilters({
      candidates,
      matchedBy: 'guid',
      filters: [filter],
      incoming: makeIncomingItem(),
      matchPolicy: { guidReliable: false, linkReliable: true, dateProximityDays: 7 },
    })

    expect(result).toHaveLength(0)
  })

  it('should pass correct context to filter evaluate function', () => {
    const contexts: Array<CandidateFilterContext> = []
    const filter: CandidateFilter = {
      name: 'spy',
      appliesTo: ['guid', 'link', 'enclosure', 'title'],
      evaluate: (context) => {
        contexts.push(context)
        return { allow: true }
      },
    }
    const candidate = makeExistingItem({ id: 'a' })
    const incoming = makeIncomingItem({ guidHash: 'guid-1' })
    const matchPolicy: MatchPolicy = {
      guidReliable: false,
      linkReliable: false,
      dateProximityDays: 7,
    }
    applyCandidateFilters({
      candidates: [candidate],
      matchedBy: 'link',
      filters: [filter],
      incoming,
      matchPolicy,
    })
    const expected: CandidateFilterContext = {
      matchedBy: 'link',
      incoming,
      candidate,
      matchPolicy,
    }

    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toEqual(expected)
  })
})

describe('agreesOnTitleAndSignals', () => {
  it('should return true when title and link are equal', () => {
    const incoming = makeHashes({ titleHash: 'title-1', linkHash: 'link-1' })
    const candidate = makeHashes({ titleHash: 'title-1', linkHash: 'link-1' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(true)
  })

  it('should return false when the titles differ', () => {
    const incoming = makeHashes({ titleHash: 'title-1', linkHash: 'link-1' })
    const candidate = makeHashes({ titleHash: 'title-2', linkHash: 'link-1' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })

  it('should return false when neither has a title', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-1' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })

  it('should return false when only the candidate has an enclosure', () => {
    const incoming = makeHashes({ titleHash: 'title-1' })
    const candidate = makeHashes({ titleHash: 'title-1', enclosureHash: 'enc-1' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })

  it('should return false when the links differ', () => {
    const incoming = makeHashes({ titleHash: 'title-1', linkHash: 'link-1' })
    const candidate = makeHashes({ titleHash: 'title-1', linkHash: 'link-2' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })

  it('should return false when the link fragments differ', () => {
    const incoming = makeHashes({ titleHash: 'title-1', linkFragmentHash: 'fragment-1' })
    const candidate = makeHashes({ titleHash: 'title-1', linkFragmentHash: 'fragment-2' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })

  it('should return false when the guid fragments differ', () => {
    const incoming = makeHashes({ titleHash: 'title-1', guidFragmentHash: 'fragment-1' })
    const candidate = makeHashes({ titleHash: 'title-1', guidFragmentHash: 'fragment-2' })

    expect(agreesOnTitleAndSignals(incoming, candidate)).toBe(false)
  })
})

describe('agreesOnOwnSignal', () => {
  it('should return true for a link no other item has', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-1' })
    const guidTwins = [makeHashes({ linkHash: 'link-2' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(true)
  })

  it('should return true for an enclosure no other item has', () => {
    const incoming = makeHashes({ linkHash: 'link-1', enclosureHash: 'enc-1' })
    const candidate = makeHashes({ linkHash: 'link-1', enclosureHash: 'enc-1' })
    const guidTwins = [makeHashes({ linkHash: 'link-1', enclosureHash: 'enc-2' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(true)
  })

  it('should return true for a guid fragment no other item has', () => {
    const incoming = makeHashes({ guidFragmentHash: 'fragment-1' })
    const candidate = makeHashes({ guidFragmentHash: 'fragment-1' })
    const guidTwins = [makeHashes({ guidFragmentHash: 'fragment-2' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(true)
  })

  it('should return false for a link another item has', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-1' })
    const guidTwins = [makeHashes({ linkHash: 'link-1' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(false)
  })

  it('should return false when only the title agrees', () => {
    const incoming = makeHashes({ titleHash: 'title-1' })
    const candidate = makeHashes({ titleHash: 'title-1' })
    const guidTwins = [makeHashes({ titleHash: 'title-2' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(false)
  })

  it('should return false when the candidate has another link', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-3' })
    const guidTwins = [makeHashes({ linkHash: 'link-2' })]

    expect(agreesOnOwnSignal(incoming, candidate, guidTwins)).toBe(false)
  })
})

describe('isFragmentSibling', () => {
  const stored = makeExistingItem({
    guidFragmentHash: 'guid-fragment-1',
    linkHash: 'link-1',
    linkFragmentHash: 'link-fragment-1',
    publishedAt: new Date('2026-01-01T00:00:00Z'),
  })

  it('should return true when the guid fragment and link fragment differ', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: 'guid-fragment-2',
      linkFragmentHash: 'link-fragment-2',
    }

    expect(isFragmentSibling(incoming, stored)).toBe(true)
  })

  it('should return true when the guid fragment and link differ', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: 'guid-fragment-2',
      linkHash: 'link-2',
    }

    expect(isFragmentSibling(incoming, stored)).toBe(true)
  })

  it('should return false when the link is the same', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: 'guid-fragment-2',
    }

    expect(isFragmentSibling(incoming, stored)).toBe(false)
  })

  it('should return false when the guid fragment is the same', () => {
    const incoming = {
      ...stored,
      linkFragmentHash: 'link-fragment-2',
    }

    expect(isFragmentSibling(incoming, stored)).toBe(false)
  })

  it('should return false when the incoming item has no guid fragment', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: null,
      linkFragmentHash: 'link-fragment-2',
    }

    expect(isFragmentSibling(incoming, stored)).toBe(false)
  })

  it('should return false when the stored item has no guid fragment', () => {
    const incoming = {
      ...stored,
      linkFragmentHash: 'link-fragment-2',
    }
    const candidate = {
      ...stored,
      guidFragmentHash: null,
    }

    expect(isFragmentSibling(incoming, candidate)).toBe(false)
  })

  it('should return false when the incoming item has no date', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: 'guid-fragment-2',
      linkFragmentHash: 'link-fragment-2',
      publishedAt: undefined,
    }

    expect(isFragmentSibling(incoming, stored)).toBe(false)
  })

  it('should return false when the stored item has no date', () => {
    const incoming = {
      ...stored,
      guidFragmentHash: 'guid-fragment-2',
      linkFragmentHash: 'link-fragment-2',
    }
    const candidate = {
      ...stored,
      publishedAt: undefined,
    }

    expect(isFragmentSibling(incoming, candidate)).toBe(false)
  })
})

describe('agreesOnUniqueIdentifier', () => {
  const signal = (uniquenessRate: number): FeedProfileSignal => {
    return { ...zeroSignal, effective: { presenceRate: 1, uniquenessRate } }
  }

  const profileWith = (
    rates: Partial<Record<'guid' | 'link' | 'enclosure' | 'title', number>>,
  ): FeedProfile => {
    return {
      guid: signal(rates.guid ?? 0),
      link: signal(rates.link ?? 0),
      enclosure: signal(rates.enclosure ?? 0),
      title: signal(rates.title ?? 0),
    }
  }

  it('should return true when both items share a unique guid', () => {
    const incoming = makeHashes({ guidHash: 'guid-1' })
    const candidate = makeHashes({ guidHash: 'guid-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 1 }))).toBe(true)
  })

  it('should return false when unique guids differ', () => {
    const incoming = makeHashes({ guidHash: 'guid-1' })
    const candidate = makeHashes({ guidHash: 'guid-2' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 1 }))).toBe(false)
  })

  it('should ignore volatile fields when the unique guid agrees', () => {
    const incoming = makeHashes({
      guidHash: 'guid-1',
      titleHash: 'title-1',
      enclosureHash: 'enc-1',
    })
    const candidate = makeHashes({
      guidHash: 'guid-1',
      titleHash: 'title-2',
      enclosureHash: 'enc-2',
    })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 1 }))).toBe(true)
  })

  it('should return false when the shared guid is not unique across the feed', () => {
    const incoming = makeHashes({ guidHash: 'guid-1', linkHash: 'link-1' })
    const candidate = makeHashes({ guidHash: 'guid-1', linkHash: 'link-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 0.5, link: 1 }))).toBe(
      false,
    )
  })

  it('should return false when there is no guid, even with a shared unique link', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ link: 1 }))).toBe(false)
  })

  it('should return false when unique links differ', () => {
    const incoming = makeHashes({ linkHash: 'link-1' })
    const candidate = makeHashes({ linkHash: 'link-2' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ link: 1 }))).toBe(false)
  })

  it('should return false when the shared link is not unique across the feed', () => {
    const incoming = makeHashes({ linkHash: 'hub-link' })
    const candidate = makeHashes({ linkHash: 'hub-link' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ link: 0.3 }))).toBe(false)
  })

  it('should return false when only a non-strong identifier (title) is shared', () => {
    const incoming = makeHashes({ titleHash: 'title-1' })
    const candidate = makeHashes({ titleHash: 'title-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ title: 1 }))).toBe(false)
  })

  it('should prioritise a disagreeing unique guid over an agreeing link (false-merge guard)', () => {
    const incoming = makeHashes({ guidHash: 'guid-x', linkHash: 'shared-link' })
    const candidate = makeHashes({ guidHash: 'guid-y', linkHash: 'shared-link' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 1, link: 1 }))).toBe(
      false,
    )
  })

  it('should skip an identifier present on only one side', () => {
    const incoming = makeHashes({ guidHash: 'guid-1' })
    const candidate = makeHashes({ linkHash: 'link-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ guid: 1, link: 1 }))).toBe(
      false,
    )
  })

  it('should return false when there is no guid, even with a shared unique enclosure', () => {
    const incoming = makeHashes({ enclosureHash: 'enc-1' })
    const candidate = makeHashes({ enclosureHash: 'enc-1' })

    expect(agreesOnUniqueIdentifier(incoming, candidate, profileWith({ enclosure: 1 }))).toBe(false)
  })
})
