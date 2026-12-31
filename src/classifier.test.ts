import { describe, expect, it } from 'bun:test'
import {
  buildFingerprints,
  classifyItems,
  collectIdentityHashes,
  composeIncomingItems,
  deduplicateItemsByFingerprint,
  excludeCandidateEnclosure,
  excludeEnclosureFromIdentity,
  findReconciliationCandidate,
  hasAmbiguousIdentity,
  matchFallbackInserts,
  reconcileInserts,
  scoreItem,
} from './classifier.js'
import { computeItemHashes } from './hashes.js'
import type {
  ClassifyItemsInput,
  ClassifyItemsResult,
  ExistingItem,
  FallbackMatchContext,
  FingerprintedItem,
  FingerprintLevel,
  IncomingItem,
  InsertAction,
  ItemHashes,
  MatchResult,
  NewItem,
} from './types.js'

const hashRegex = /^[a-f0-9]{32}$/

const recasedTitles: Array<string> = ['Hello World', ' Hello  World ']

const unchangedStoredTitles: Array<string | undefined> = [
  'Tom &amp; Jerry',
  ' Tom  &amp; Jerry ',
  'Tom & Jerry', // Decoded by the caller before storing.
  undefined, // Not passed by the caller.
]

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

const makeMatchable = (input: NewItem & { id?: string } = {}): ExistingItem => {
  const { id = 'item-1', ...hashableFields } = input
  return { id, ...computeItemHashes(hashableFields), enclosures: hashableFields.enclosures }
}

const makeIncoming = (overrides: Partial<IncomingItem> = {}): IncomingItem => {
  return { ...makeHashes(), ...overrides }
}

const makeExistingItem = (overrides: Partial<ExistingItem> = {}): ExistingItem => {
  return { id: 'existing-1', ...makeHashes(), ...overrides }
}

// Stand-in for an injected cleaner (e.g. urlpurify): removes utm_ params.
const stripUtm = (url: string): string => {
  const parsed = new URL(url)

  for (const key of [...parsed.searchParams.keys()]) {
    if (key.startsWith('utm_')) {
      parsed.searchParams.delete(key)
    }
  }

  return parsed.toString()
}

// Marks every url it is handed, so a hash of an unmarked url shows a skipped hook.
const markUrl = (url: string): string => {
  return url.replace('//example.com', '//marked.example.com')
}

const blankAnswers = [
  '',
  ' ',
  '\u0001', // SOH, which trim() keeps
]

describe('scoreItem', () => {
  it('should sum weights for multiple hashes', () => {
    const value = makeHashes({ guidHash: 'g1', linkHash: 'l1', titleHash: 't1' })

    expect(scoreItem(value)).toBe(32 + 8 + 4)
  })

  it('should return max score when all hashes present', () => {
    const value = makeHashes({
      guidHash: 'g1',
      enclosureHash: 'e1',
      linkHash: 'l1',
      titleHash: 't1',
      contentHash: 'c1',
      summaryHash: 's1',
    })

    expect(scoreItem(value)).toBe(32 + 16 + 8 + 4 + 2 + 1)
  })

  it('should weight guid highest', () => {
    expect(scoreItem(makeHashes({ guidHash: 'g1' }))).toBe(32)
  })

  it('should return 0 for empty hashes', () => {
    expect(scoreItem(makeHashes())).toBe(0)
  })

  it('should return 0 when only fragment hashes are present', () => {
    const value = makeHashes({ guidFragmentHash: 'gf1', linkFragmentHash: 'lf1' })

    expect(scoreItem(value)).toBe(0)
  })
})

describe('composeIncomingItems', () => {
  it('should map items to hashed pairs', () => {
    const value: Array<NewItem> = [
      { guid: 'guid-1', title: 'Title 1' },
      { link: 'https://example.com/post' },
    ]
    const expected = [
      {
        guid: 'guid-1',
        title: 'Title 1',
        ...computeItemHashes({ guid: 'guid-1', title: 'Title 1' }),
      },
      {
        link: 'https://example.com/post',
        ...computeItemHashes({ link: 'https://example.com/post' }),
      },
    ]

    expect(composeIncomingItems(value)).toEqual(expected)
  })

  it('should pass matchUrlFn through to hash computation', () => {
    const value: Array<NewItem> = [{ link: 'https://example.com/post?utm_source=rss' }]
    const expected: Array<IncomingItem> = [
      {
        link: 'https://example.com/post?utm_source=rss',
        ...makeHashes({ linkHash: '1d990bb353ea3e44e1e1b66dc6c0b41f' }),
      },
    ]

    expect(composeIncomingItems(value, stripUtm)).toEqual(expected)
  })

  it('should return empty array for empty input', () => {
    expect(composeIncomingItems([])).toHaveLength(0)
  })
})

describe('buildFingerprints', () => {
  it('should build fingerprints for all items at given level', () => {
    const value: Array<IncomingItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }) },
      { guid: 'g2', ...makeHashes({ guidHash: 'gh2' }) },
    ]
    const expected: Array<FingerprintedItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }), fingerprint: 'g:gh1' },
      { guid: 'g2', ...makeHashes({ guidHash: 'gh2' }), fingerprint: 'g:gh2' },
    ]

    expect(buildFingerprints(value, 'guid')).toEqual(expected)
  })

  it('should drop items with no fingerprint', () => {
    const value: Array<IncomingItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }) },
      { ...makeHashes() },
      { title: 'Title', ...makeHashes({ titleHash: 'th1' }) },
    ]
    const expected: Array<FingerprintedItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'g:gh1|gf:|l:|lf:|e:|t:' },
      {
        title: 'Title',
        ...makeHashes({ titleHash: 'th1' }),
        fingerprint: 'g:|gf:|l:|lf:|e:|t:th1',
      },
    ]

    expect(buildFingerprints(value, 'title')).toEqual(expected)
  })

  it('should return empty array when no items have fingerprint', () => {
    const value: Array<IncomingItem> = [{ ...makeHashes() }]

    expect(buildFingerprints(value, 'guid')).toHaveLength(0)
  })

  it('should return empty array for empty input', () => {
    expect(buildFingerprints([], 'guid')).toHaveLength(0)
  })
})

describe('deduplicateItemsByFingerprint', () => {
  it('should keep first item when duplicates have equal scores', () => {
    const value: Array<FingerprintedItem> = [
      { guid: 'g1', content: 'first', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
      { guid: 'g1', content: 'second', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
    ]
    const expected: Array<FingerprintedItem> = [
      { guid: 'g1', content: 'first', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
    ]

    expect(deduplicateItemsByFingerprint(value)).toEqual(expected)
  })

  it('should keep richer item when scores differ', () => {
    const value: Array<FingerprintedItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
      {
        guid: 'g1',
        link: 'https://example.com',
        ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }),
        fingerprint: 'key1',
      },
    ]
    const expected: Array<FingerprintedItem> = [
      {
        guid: 'g1',
        link: 'https://example.com',
        ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }),
        fingerprint: 'key1',
      },
    ]

    expect(deduplicateItemsByFingerprint(value)).toEqual(expected)
  })

  it('should keep richer item when it comes first', () => {
    const value: Array<FingerprintedItem> = [
      {
        guid: 'g1',
        link: 'https://example.com',
        ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }),
        fingerprint: 'key1',
      },
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
    ]
    const expected: Array<FingerprintedItem> = [
      {
        guid: 'g1',
        link: 'https://example.com',
        ...makeHashes({ guidHash: 'gh1', linkHash: 'lh1' }),
        fingerprint: 'key1',
      },
    ]

    expect(deduplicateItemsByFingerprint(value)).toEqual(expected)
  })

  it('should keep items with different fingerprints', () => {
    const value: Array<FingerprintedItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
      { guid: 'g2', ...makeHashes({ guidHash: 'gh2' }), fingerprint: 'key2' },
    ]
    const expected: Array<FingerprintedItem> = [
      { guid: 'g1', ...makeHashes({ guidHash: 'gh1' }), fingerprint: 'key1' },
      { guid: 'g2', ...makeHashes({ guidHash: 'gh2' }), fingerprint: 'key2' },
    ]

    expect(deduplicateItemsByFingerprint(value)).toEqual(expected)
  })

  it('should return empty array for empty input', () => {
    expect(deduplicateItemsByFingerprint([])).toHaveLength(0)
  })
})

describe('findReconciliationCandidate', () => {
  describe('happy paths', () => {
    it('should return link match when GUID differs but link and all content match', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        summaryHash: 'same-summary',
        enclosureHash: 'same-enclosure',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        summaryHash: 'same-summary',
        enclosureHash: 'same-enclosure',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should return reconciled match when both GUIDs are null and link differs but all content matches', () => {
      const incoming = makeIncoming({
        linkHash: 'new-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        linkHash: 'old-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    const samePost: Partial<ItemHashes> = {
      guidHash: 'guid',
      guidFragmentHash: 'fragment-1',
      linkHash: 'link',
      titleHash: 'title',
      contentHash: 'content',
    }
    const date = new Date('2024-01-01T00:00:00Z')

    const fragmentPairs: Array<[string | null, string | null]> = [
      ['fragment-1', 'fragment-2'],
      ['fragment-1', null],
      [null, 'fragment-1'],
    ]

    it.each(fragmentPairs)(
      'should return link match when only the GUID fragment changed from %p to %p',
      (existingFragment, incomingFragment) => {
        const incoming = makeIncoming({
          ...samePost,
          guidFragmentHash: incomingFragment,
          publishedAt: date,
        })
        const existing = makeExistingItem({
          ...samePost,
          guidFragmentHash: existingFragment,
          publishedAt: date,
        })
        const expected: MatchResult = { match: existing, matchedBy: 'link' }

        expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
      },
    )

    it('should not match when only the link fragment changed', () => {
      const incoming = makeIncoming({
        ...samePost,
        linkFragmentHash: 'fragment-2',
        publishedAt: date,
      })
      const existing = makeExistingItem({
        ...samePost,
        linkFragmentHash: 'fragment-1',
        publishedAt: date,
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    const datePairs: Array<[Date | undefined, Date | undefined]> = [
      [date, undefined],
      [undefined, date],
      [undefined, undefined],
    ]

    it.each(datePairs)(
      'should not match on a new GUID fragment when the dates are %p and %p',
      (incomingDate, existingDate) => {
        const incoming = makeIncoming({
          ...samePost,
          guidFragmentHash: 'fragment-2',
          publishedAt: incomingDate,
        })
        const existing = makeExistingItem({
          ...samePost,
          publishedAt: existingDate,
        })

        expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
      },
    )

    it('should not match when only one content field matches (below minReconciliationFields)', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })
  })

  describe('sad paths', () => {
    it('should return undefined when titleHash differs', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'different-title',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'original-title',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when contentHash differs', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'new-content',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'old-content',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when summaryHash differs', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        summaryHash: 'new-summary',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        summaryHash: 'old-summary',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when enclosureHash differs', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        enclosureHash: 'new-enclosure',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        enclosureHash: 'old-enclosure',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when publishedAt differs and only the text matches', () => {
      const incoming = makeIncoming({
        guidHash: null,
        linkHash: 'new-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt: new Date('2024-01-02T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: null,
        linkHash: 'old-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when both GUID and link differ and GUIDs are non-null', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'new-link',
        titleHash: 'same-title',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'old-link',
        titleHash: 'same-title',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when both GUID and link match (nothing to reconcile)', () => {
      const incoming = makeIncoming({
        guidHash: 'same-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
      })
      const existing = makeExistingItem({
        guidHash: 'same-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should return undefined when one contentHash is null and the other has a value', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        summaryHash: 'has-summary',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })
  })

  describe('edge cases', () => {
    it('should not match when all content hashes are null on both sides (below minReconciliationFields)', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should match when both publishedAt are undefined', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should return link match when publishedAt differs but link and content match', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: new Date('2024-01-02T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should return reconciled match when one publishedAt is missing and the text matches', () => {
      const incoming = makeIncoming({
        guidHash: null,
        linkHash: 'new-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: null,
        linkHash: 'old-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should not match when GUID differs but link is null on both sides (no anchor)', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should not match when both GUIDs and both links are null (nothing differs)', () => {
      const incoming = makeIncoming({
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const existing = makeExistingItem({
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should match when GUID goes from null to a value but link is the same', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should match when both GUIDs are null and links differ', () => {
      const incoming = makeIncoming({
        linkHash: 'new-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        linkHash: 'old-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should not match when both GUIDs are null and links are the same (nothing to reconcile)', () => {
      const incoming = makeIncoming({
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should treat null and undefined publishedAt as equal', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: null,
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should not match when publishedAt differs by milliseconds and only the text matches', () => {
      const incoming = makeIncoming({
        guidHash: null,
        linkHash: 'new-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt: new Date('2024-01-01T00:00:00.001Z'),
      })
      const existing = makeExistingItem({
        guidHash: null,
        linkHash: 'old-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt: new Date('2024-01-01T00:00:00.000Z'),
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should not match Case 2 when only titleHash and enclosureHash match (no body hash)', () => {
      const incoming = makeIncoming({
        linkHash: 'new-link',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })
      const existing = makeExistingItem({
        linkHash: 'old-link',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should match Case 2 when titleHash and summaryHash match', () => {
      const incoming = makeIncoming({
        linkHash: 'new-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
      })
      const existing = makeExistingItem({
        linkHash: 'old-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should still match Case 1 when only titleHash and enclosureHash match', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'link' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should match when guid==link on both sides, both differ, and content+body hash match', () => {
      const incoming = makeIncoming({
        guidHash: 'new-url',
        linkHash: 'new-url',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        guidHash: 'old-url',
        linkHash: 'old-url',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should match when guid==link on both sides with summaryHash instead of contentHash', () => {
      const incoming = makeIncoming({
        guidHash: 'new-url',
        linkHash: 'new-url',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
      })
      const existing = makeExistingItem({
        guidHash: 'old-url',
        linkHash: 'old-url',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
      })
      const expected: MatchResult = { match: existing, matchedBy: 'reconciled' }

      expect(findReconciliationCandidate(incoming, existing)).toEqual(expected)
    })

    it('should not match when guid != link on incoming side', () => {
      const incoming = makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'new-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        guidHash: 'old-url',
        linkHash: 'old-url',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should not match when guid != link on existing side', () => {
      const incoming = makeIncoming({
        guidHash: 'new-url',
        linkHash: 'new-url',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
      const existing = makeExistingItem({
        guidHash: 'old-guid',
        linkHash: 'old-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })

    it('should not match when guid==link on both sides but no body hash', () => {
      const incoming = makeIncoming({
        guidHash: 'new-url',
        linkHash: 'new-url',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })
      const existing = makeExistingItem({
        guidHash: 'old-url',
        linkHash: 'old-url',
        titleHash: 'same-title',
        enclosureHash: 'same-enc',
      })

      expect(findReconciliationCandidate(incoming, existing)).toBeUndefined()
    })
  })
})

describe('hasAmbiguousIdentity', () => {
  it('should return true when incoming guidHash belongs to a different existing item', () => {
    const incoming = makeIncoming({ guidHash: 'guid-a', linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'guid-old',
      linkHash: 'same-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'guid-a', linkHash: 'other-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      true,
    )
  })

  it('should return true when incoming linkHash belongs to a different existing item', () => {
    const incoming = makeIncoming({ guidHash: 'same-guid', linkHash: 'link-b' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'same-guid',
      linkHash: 'link-old',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'other-guid', linkHash: 'link-b' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      true,
    )
  })

  it('should return false when changed guidHash does not belong to any other existing item', () => {
    const incoming = makeIncoming({ guidHash: 'brand-new-guid', linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'old-guid',
      linkHash: 'same-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'unrelated-guid', linkHash: 'other-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      false,
    )
  })

  it('should return false when changed linkHash does not belong to any other existing item', () => {
    const incoming = makeIncoming({ guidHash: 'same-guid', linkHash: 'brand-new-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'same-guid',
      linkHash: 'old-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'other-guid', linkHash: 'unrelated-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      false,
    )
  })

  it('should return false when no other existing items exist', () => {
    const incoming = makeIncoming({ guidHash: 'new-guid', linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'old-guid',
      linkHash: 'same-link',
    })

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes([candidate]))).toBe(
      false,
    )
  })

  it('should return false when changed field is null', () => {
    const incoming = makeIncoming({ linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'old-guid',
      linkHash: 'same-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: null }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      false,
    )
  })

  it('should return false when identity fields match the candidate (nothing changed)', () => {
    const incoming = makeIncoming({ guidHash: 'same-guid', linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'same-guid',
      linkHash: 'same-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'same-guid', linkHash: 'same-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      false,
    )
  })

  it('should return true when both guid and link changed and one conflicts', () => {
    const incoming = makeIncoming({ guidHash: 'guid-a', linkHash: 'link-b' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'guid-old',
      linkHash: 'link-old',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'guid-a', linkHash: 'other-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      true,
    )
  })

  it('should return false when both guid and link changed but neither conflicts', () => {
    const incoming = makeIncoming({ guidHash: 'new-guid', linkHash: 'new-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'old-guid',
      linkHash: 'old-link',
    })
    const existingItems: Array<ExistingItem> = [
      candidate,
      makeExistingItem({ id: 'other', guidHash: 'unrelated-guid', linkHash: 'unrelated-link' }),
    ]

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes(existingItems))).toBe(
      false,
    )
  })

  it('should return false for empty existing items', () => {
    const incoming = makeIncoming({ guidHash: 'new-guid', linkHash: 'same-link' })
    const candidate = makeExistingItem({
      id: 'candidate',
      guidHash: 'old-guid',
      linkHash: 'same-link',
    })

    expect(hasAmbiguousIdentity(incoming, candidate, collectIdentityHashes([]))).toBe(false)
  })
})

describe('reconcileInserts', () => {
  it('should return empty arrays when inserts is empty', () => {
    const result = reconcileInserts([], [makeExistingItem()], new Set())

    expect(result).toEqual({ reconciledInserts: [], reconciledUpdates: [] })
  })

  it('should return all inserts unchanged when existingItems is empty', () => {
    const insert = {
      item: makeIncoming({ linkHash: 'link-1' }),
      fingerprintHash: 'fp-1',
    }
    const result = reconcileInserts([insert], [], new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should skip existing items already in claimedExistingIds', () => {
    const insert = {
      item: makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      }),
      fingerprintHash: 'fp-1',
    }
    const existing = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-guid',
      linkHash: 'same-link',
      titleHash: 'same-title',
      publishedAt: new Date('2024-01-01T00:00:00Z'),
    })
    // existing-1 is already claimed by the main classification loop.
    const result = reconcileInserts([insert], [existing], new Set(['existing-1']))

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should reconcile multiple inserts to different existing items', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert1 = {
      item: makeIncoming({
        guidHash: 'new-1',
        linkHash: 'link-1',
        titleHash: 'title-1',
        contentHash: 'content-1',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const insert2 = {
      item: makeIncoming({
        guidHash: 'new-2',
        linkHash: 'link-2',
        titleHash: 'title-2',
        contentHash: 'content-2',
        publishedAt,
      }),
      fingerprintHash: 'fp-2',
    }
    const existing1 = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-1',
      linkHash: 'link-1',
      titleHash: 'title-1',
      contentHash: 'content-1',
      publishedAt,
    })
    const existing2 = makeExistingItem({
      id: 'existing-2',
      guidHash: 'old-2',
      linkHash: 'link-2',
      titleHash: 'title-2',
      contentHash: 'content-2',
      publishedAt,
    })

    const result = reconcileInserts([insert1, insert2], [existing1, existing2], new Set())

    expect(result.reconciledInserts).toHaveLength(0)
    expect(result.reconciledUpdates).toHaveLength(2)
    expect(result.reconciledUpdates[0].existingItemId).toBe('existing-1')
    expect(result.reconciledUpdates[1].existingItemId).toBe('existing-2')
  })

  it.todo('should populate full update content including matchedBy on reconciled updates', () => {
    // Reconcile one insert and assert the whole reconciledUpdates entry with toEqual:
    // item, fingerprintHash, existingItemId, and matchedBy ('link' for the
    // guid-changed case, 'reconciled' for the null-guid link-changed case).
  })

  it('should not reconcile when ambiguity guard blocks the match', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert = {
      item: makeIncoming({
        guidHash: 'guid-a',
        linkHash: 'same-link',
        titleHash: 'same-title',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const candidate = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-guid',
      linkHash: 'same-link',
      titleHash: 'same-title',
      publishedAt,
    })
    // Another existing item already owns the incoming guidHash.
    const conflicting = makeExistingItem({
      id: 'existing-2',
      guidHash: 'guid-a',
      linkHash: 'other-link',
    })

    const result = reconcileInserts([insert], [candidate, conflicting], new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  // Use case: a feed that re-dates a guide every week under a new guid left several copies of
  // it in the window before reconciliation could catch them.
  it('should reconcile into the most recent copy when several link matches qualify', () => {
    const insert = {
      item: makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: new Date('2024-01-22T00:00:00Z'),
      }),
      fingerprintHash: 'fp-1',
    }
    const copies = [
      { id: 'existing-1', guidHash: 'old-1', publishedAt: new Date('2024-01-01T00:00:00Z') },
      { id: 'existing-2', guidHash: 'old-2', publishedAt: new Date('2024-01-15T00:00:00Z') },
      { id: 'existing-3', guidHash: 'old-3', publishedAt: new Date('2024-01-08T00:00:00Z') },
    ].map((copy) => {
      return makeExistingItem({
        ...copy,
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
    })

    const result = reconcileInserts([insert], copies, new Set())

    const expected: ReturnType<typeof reconcileInserts<IncomingItem>> = {
      reconciledInserts: [],
      reconciledUpdates: [
        {
          item: insert.item,
          fingerprintHash: 'fp-1',
          existingItemId: 'existing-2',
          matchedBy: 'link',
        },
      ],
    }

    expect(result).toEqual(expected)
  })

  // Copies share a date when only the guid rotates; serial ids grow with insertion, so the
  // higher one is the newer copy and the comparison must be numeric, not lexicographic.
  it('should break a date tie between copies by the higher numeric id', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert = {
      item: makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const copies = [10, 9, 11].map((id) => {
      return makeExistingItem({
        id,
        guidHash: `old-${id}`,
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      })
    })

    const result = reconcileInserts([insert], copies, new Set())

    const expected: ReturnType<typeof reconcileInserts<IncomingItem>> = {
      reconciledInserts: [],
      reconciledUpdates: [
        {
          item: insert.item,
          fingerprintHash: 'fp-1',
          existingItemId: 11,
          matchedBy: 'link',
        },
      ],
    }

    expect(result).toEqual(expected)
  })

  it('should not reconcile when several text-only matches qualify', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert = {
      item: makeIncoming({
        guidHash: null,
        linkHash: 'new-link',
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const copies = ['existing-1', 'existing-2'].map((id) => {
      return makeExistingItem({
        id,
        guidHash: null,
        linkHash: `old-link-${id}`,
        titleHash: 'same-title',
        summaryHash: 'same-summary',
        publishedAt,
      })
    })

    const result = reconcileInserts([insert], copies, new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should not reconcile when two inserts target the same existing item (ambiguous)', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert1 = {
      item: makeIncoming({
        guidHash: 'new-1',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const insert2 = {
      item: makeIncoming({
        guidHash: 'new-2',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-2',
    }
    const existing = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-guid',
      linkHash: 'same-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      publishedAt,
    })

    const result = reconcileInserts([insert1, insert2], [existing], new Set())

    expect(result.reconciledInserts).toHaveLength(2)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should reconcile unique target and reject competing inserts for the same target', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    // Insert 1 and 2 both target existing-1 (ambiguous).
    const insert1 = {
      item: makeIncoming({
        guidHash: 'new-1',
        linkHash: 'link-shared',
        titleHash: 'title-shared',
        contentHash: 'content-shared',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const insert2 = {
      item: makeIncoming({
        guidHash: 'new-2',
        linkHash: 'link-shared',
        titleHash: 'title-shared',
        contentHash: 'content-shared',
        publishedAt,
      }),
      fingerprintHash: 'fp-2',
    }
    // Insert 3 uniquely targets existing-2.
    const insert3 = {
      item: makeIncoming({
        guidHash: 'new-3',
        linkHash: 'link-unique',
        titleHash: 'title-unique',
        contentHash: 'content-unique',
        publishedAt,
      }),
      fingerprintHash: 'fp-3',
    }
    const existing1 = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-1',
      linkHash: 'link-shared',
      titleHash: 'title-shared',
      contentHash: 'content-shared',
      publishedAt,
    })
    const existing2 = makeExistingItem({
      id: 'existing-2',
      guidHash: 'old-2',
      linkHash: 'link-unique',
      titleHash: 'title-unique',
      contentHash: 'content-unique',
      publishedAt,
    })

    const result = reconcileInserts([insert1, insert2, insert3], [existing1, existing2], new Set())

    expect(result.reconciledInserts).toHaveLength(2)
    expect(result.reconciledInserts[0]).toBe(insert1)
    expect(result.reconciledInserts[1]).toBe(insert2)
    expect(result.reconciledUpdates).toHaveLength(1)
    expect(result.reconciledUpdates[0].existingItemId).toBe('existing-2')
  })

  it('should produce same result regardless of existing item order', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert = {
      item: makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const existing1 = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-1',
      linkHash: 'same-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      publishedAt,
    })
    const existing2 = makeExistingItem({
      id: 'existing-2',
      guidHash: 'old-2',
      linkHash: 'same-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      publishedAt,
    })

    const forward = reconcileInserts([insert], [existing1, existing2], new Set())
    const reversed = reconcileInserts([insert], [existing2, existing1], new Set())

    const expected: ReturnType<typeof reconcileInserts<IncomingItem>> = {
      reconciledInserts: [],
      reconciledUpdates: [
        {
          item: insert.item,
          fingerprintHash: 'fp-1',
          existingItemId: 'existing-2',
          matchedBy: 'link',
        },
      ],
    }

    expect(forward).toEqual(expected)
    expect(reversed).toEqual(expected)
  })

  it('should produce same result regardless of insert order', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert1 = {
      item: makeIncoming({
        guidHash: 'new-1',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const insert2 = {
      item: makeIncoming({
        guidHash: 'new-2',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt,
      }),
      fingerprintHash: 'fp-2',
    }
    const existing = makeExistingItem({
      id: 'existing-1',
      guidHash: 'old-guid',
      linkHash: 'same-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      publishedAt,
    })

    const forward = reconcileInserts([insert1, insert2], [existing], new Set())
    const reversed = reconcileInserts([insert2, insert1], [existing], new Set())

    expect(forward.reconciledInserts).toHaveLength(2)
    expect(forward.reconciledUpdates).toHaveLength(0)
    expect(reversed.reconciledInserts).toHaveLength(2)
    expect(reversed.reconciledUpdates).toHaveLength(0)
  })

  it('should not reconcile when publishedAt is an invalid date on both sides', () => {
    const invalidDate = new Date(Number.NaN)
    const insert = {
      item: makeIncoming({
        guidHash: null,
        linkHash: 'new-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        publishedAt: invalidDate,
      }),
      fingerprintHash: 'fp-1',
    }
    const existing = makeExistingItem({
      guidHash: null,
      linkHash: 'old-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      publishedAt: invalidDate,
    })

    const result = reconcileInserts([insert], [existing], new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should not reconcile when a hash is null on one side and undefined on the other', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const insert = {
      item: makeIncoming({
        guidHash: 'new-guid',
        linkHash: 'same-link',
        titleHash: 'same-title',
        contentHash: 'same-content',
        summaryHash: null,
        publishedAt,
      }),
      fingerprintHash: 'fp-1',
    }
    const existing = makeExistingItem({
      guidHash: 'old-guid',
      linkHash: 'same-link',
      titleHash: 'same-title',
      contentHash: 'same-content',
      summaryHash: undefined,
      publishedAt,
    })

    const result = reconcileInserts([insert], [existing], new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  // The batches below are large enough to use the index instead of the scan,
  // checking that both paths give the same result.

  it('should reconcile a large batch of inserts to their existing items', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const inserts = Array.from({ length: 100 }, (_, index) => ({
      item: makeIncoming({
        guidHash: `new-${index}`,
        linkHash: `link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt,
      }),
      fingerprintHash: `fp-${index}`,
    }))
    const existingItems = Array.from({ length: 100 }, (_, index) => {
      return makeExistingItem({
        id: `existing-${index}`,
        guidHash: `old-${index}`,
        linkHash: `link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt,
      })
    })

    const result = reconcileInserts(inserts, existingItems, new Set())

    expect(result.reconciledInserts).toHaveLength(0)
    expect(result.reconciledUpdates).toHaveLength(100)
    expect(result.reconciledUpdates[0].existingItemId).toBe('existing-0')
    expect(result.reconciledUpdates[99].existingItemId).toBe('existing-99')
  })

  it('should keep every insert of a large batch that has no single match', () => {
    const inserts = Array.from({ length: 1000 }, (_, index) => ({
      item: makeIncoming({
        guidHash: `new-${index}`,
        linkHash: `new-${index}`,
        titleHash: 'same-title',
        contentHash: 'same-content',
      }),
      fingerprintHash: `fp-${index}`,
    }))
    const existingItems = Array.from({ length: 1000 }, (_, index) => {
      return makeExistingItem({
        id: `existing-${index}`,
        guidHash: `old-${index}`,
        linkHash: `old-${index}`,
        titleHash: 'same-title',
        contentHash: 'same-content',
      })
    })

    const result = reconcileInserts(inserts, existingItems, new Set())

    expect(result.reconciledInserts).toHaveLength(1000)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should not reconcile a large batch when every publishedAt is an invalid date', () => {
    const invalidDate = new Date(Number.NaN)
    const inserts = Array.from({ length: 100 }, (_, index) => ({
      item: makeIncoming({
        guidHash: null,
        linkHash: `new-link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt: invalidDate,
      }),
      fingerprintHash: `fp-${index}`,
    }))
    const existingItems = Array.from({ length: 100 }, (_, index) => {
      return makeExistingItem({
        id: `existing-${index}`,
        guidHash: null,
        linkHash: `old-link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt: invalidDate,
      })
    })

    const result = reconcileInserts(inserts, existingItems, new Set())

    expect(result.reconciledInserts).toHaveLength(100)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should build the candidate index over duplicate and identifier-less existing items', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const existingItems = Array.from({ length: 100 }, (_, index) => {
      // First two items have no guid or link and the same content, so they
      // land in one bucket and add nothing to the owner counts.
      if (index < 2) {
        return makeExistingItem({
          id: `existing-${index}`,
          titleHash: 'shared-title',
          contentHash: 'shared-content',
          summaryHash: 'shared-summary',
          publishedAt,
        })
      }

      // The next two share a guid hash, so the second one raises its count.
      if (index < 4) {
        return makeExistingItem({
          id: `existing-${index}`,
          guidHash: 'dup-guid',
          linkHash: `link-${index}`,
          titleHash: `title-${index}`,
          contentHash: `content-${index}`,
          publishedAt,
        })
      }

      return makeExistingItem({
        id: `existing-${index}`,
        guidHash: `guid-${index}`,
        linkHash: `link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt,
      })
    })
    // Large enough to use the index. The inserts match nothing because their
    // publishedAt differs from every existing item.
    const inserts = Array.from({ length: 100 }, (_, index) => ({
      item: makeIncoming({
        guidHash: `insert-${index}`,
        linkHash: `insert-link-${index}`,
        titleHash: `insert-title-${index}`,
        contentHash: `insert-content-${index}`,
        publishedAt: new Date('2025-06-01T00:00:00Z'),
      }),
      fingerprintHash: `fp-${index}`,
    }))

    const result = reconcileInserts(inserts, existingItems, new Set())

    expect(result.reconciledInserts).toHaveLength(100)
    expect(result.reconciledUpdates).toHaveLength(0)
  })

  it('should keep the ambiguity guard in a large batch', () => {
    const publishedAt = new Date('2024-01-01T00:00:00Z')
    const inserts = Array.from({ length: 100 }, (_, index) => ({
      item: makeIncoming({
        // Insert 0 uses the guid that existing-1 owns, so its match against
        // existing-0 is rejected as ambiguous.
        guidHash: index === 0 ? 'old-1' : `new-${index}`,
        linkHash: `link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt,
      }),
      fingerprintHash: `fp-${index}`,
    }))
    const existingItems = Array.from({ length: 100 }, (_, index) => {
      return makeExistingItem({
        id: `existing-${index}`,
        guidHash: `old-${index}`,
        linkHash: `link-${index}`,
        titleHash: `title-${index}`,
        contentHash: `content-${index}`,
        publishedAt,
      })
    })

    const result = reconcileInserts(inserts, existingItems, new Set())

    expect(result.reconciledInserts).toHaveLength(1)
    expect(result.reconciledInserts[0].fingerprintHash).toBe('fp-0')
    expect(result.reconciledUpdates).toHaveLength(99)
  })
})

describe('matchFallbackInserts', () => {
  const makeInsert = (guid: string, publishedAt?: Date): InsertAction => {
    return {
      item: makeIncoming({ guidHash: guid, publishedAt }),
      fingerprintHash: `fp-${guid}`,
    }
  }

  const makeCandidate = (id: string, publishedAt?: Date): ExistingItem => {
    return makeExistingItem({ id, guidHash: `guid-${id}`, publishedAt })
  }

  describe('happy paths', () => {
    it('should turn an insert into a fallback update when fallbackMatchFn returns a candidate id', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-02T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))
      const expected: Awaited<ReturnType<typeof matchFallbackInserts>> = {
        fallbackInserts: [],
        fallbackUpdates: [
          {
            item: insert.item,
            fingerprintHash: 'fp-new-guid',
            existingItemId: 'existing-1',
            matchedBy: 'fallback',
          },
        ],
      }

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: async () => 'existing-1',
        fallbackWindowDays: 2,
      })

      expect(result).toEqual(expected)
    })

    it('should accept a synchronous fallbackMatchFn', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => 'existing-1',
        fallbackWindowDays: 2,
      })

      expect(result.fallbackUpdates).toHaveLength(1)
    })

    it('should match a numeric id returned as a string and keep the stored id', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeExistingItem({
        id: 42,
        guidHash: 'old-guid',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      const expected: Awaited<ReturnType<typeof matchFallbackInserts>> = {
        fallbackInserts: [],
        fallbackUpdates: [
          {
            item: insert.item,
            fingerprintHash: 'fp-new-guid',
            existingItemId: 42,
            matchedBy: 'fallback',
          },
        ],
      }

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => '42',
        fallbackWindowDays: 2,
      })

      expect(result).toEqual(expected)
    })

    it('should offer only unclaimed existing items published within the window', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-10T00:00:00Z'))
      const inWindow = makeCandidate('in-window', new Date('2024-01-08T00:00:00Z'))
      const outOfWindow = makeCandidate('out-of-window', new Date('2024-01-07T23:59:59Z'))
      const claimed = makeCandidate('claimed', new Date('2024-01-10T00:00:00Z'))
      const contexts: Array<FallbackMatchContext> = []

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [inWindow, outOfWindow, claimed],
        claimedExistingIds: new Set(['claimed']),
        fallbackMatchFn: (context) => {
          contexts.push(context)
        },
        fallbackWindowDays: 2,
      })

      expect(contexts).toEqual([{ incoming: insert.item, candidates: [inWindow] }])
    })
  })

  describe('sad paths', () => {
    it('should keep the insert when fallbackMatchFn returns nothing', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => undefined,
        fallbackWindowDays: 2,
      })

      expect(result).toEqual({ fallbackInserts: [insert], fallbackUpdates: [] })
    })

    it('should keep the insert when fallbackMatchFn returns null', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => null,
        fallbackWindowDays: 2,
      })

      expect(result).toEqual({ fallbackInserts: [insert], fallbackUpdates: [] })
    })

    it('should keep the insert when fallbackMatchFn returns an id outside the candidates', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-10T00:00:00Z'))
      const inWindow = makeCandidate('in-window', new Date('2024-01-10T00:00:00Z'))
      const outOfWindow = makeCandidate('out-of-window', new Date('2023-01-01T00:00:00Z'))

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [inWindow, outOfWindow],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => 'out-of-window',
        fallbackWindowDays: 2,
      })

      expect(result).toEqual({ fallbackInserts: [insert], fallbackUpdates: [] })
    })

    it('should propagate an error thrown by fallbackMatchFn', () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))
      const throwing = () => {
        return matchFallbackInserts({
          inserts: [insert],
          existingItems: [existing],
          claimedExistingIds: new Set(),
          fallbackMatchFn: () => {
            throw new Error('Classifier unavailable')
          },
          fallbackWindowDays: 2,
        })
      }

      expect(throwing()).rejects.toThrow('Classifier unavailable')
    })
  })

  describe('edge cases', () => {
    it('should not call fallbackMatchFn when no candidate is within the window', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-10T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))
      let callCount = 0

      const result = await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => {
          callCount++

          return 'existing-1'
        },
        fallbackWindowDays: 2,
      })

      expect(callCount).toBe(0)
      expect(result).toEqual({ fallbackInserts: [insert], fallbackUpdates: [] })
    })

    it('should not call fallbackMatchFn when fallbackWindowDays is NaN', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))
      let callCount = 0

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => {
          callCount++

          return 'existing-1'
        },
        fallbackWindowDays: Number.NaN,
      })

      expect(callCount).toBe(0)
    })

    it('should not call fallbackMatchFn for an insert without publishedAt', async () => {
      const insert = makeInsert('new-guid')
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))
      let callCount = 0

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => {
          callCount++

          return 'existing-1'
        },
        fallbackWindowDays: 2,
      })

      expect(callCount).toBe(0)
    })

    it('should not offer existing items without publishedAt', async () => {
      const insert = makeInsert('new-guid', new Date('2024-01-01T00:00:00Z'))
      const dated = makeCandidate('dated', new Date('2024-01-01T00:00:00Z'))
      const dateless = makeCandidate('dateless')
      const contexts: Array<FallbackMatchContext> = []

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [dated, dateless],
        claimedExistingIds: new Set(),
        fallbackMatchFn: (context) => {
          contexts.push(context)
        },
        fallbackWindowDays: 2,
      })

      expect(contexts).toEqual([{ incoming: insert.item, candidates: [dated] }])
    })

    it('should not offer an existing item when the insert guid belongs to another existing item', async () => {
      const insert = makeInsert('guid-owner', new Date('2024-01-01T00:00:00Z'))
      const owner = makeCandidate('owner', new Date('2023-01-01T00:00:00Z'))
      const other = makeCandidate('other', new Date('2024-01-01T00:00:00Z'))
      let callCount = 0

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [owner, other],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => {
          callCount++

          return 'other'
        },
        fallbackWindowDays: 2,
      })

      expect(callCount).toBe(0)
    })

    it('should not offer an existing item when the insert link belongs to another existing item', async () => {
      const insert: InsertAction = {
        item: makeIncoming({
          guidHash: 'new-guid',
          linkHash: 'link-owner',
          publishedAt: new Date('2024-01-01T00:00:00Z'),
        }),
        fingerprintHash: 'fp-new-guid',
      }
      const owner = makeExistingItem({
        id: 'owner',
        linkHash: 'link-owner',
        publishedAt: new Date('2023-01-01T00:00:00Z'),
      })
      const other = makeExistingItem({
        id: 'other',
        linkHash: 'link-other',
        publishedAt: new Date('2024-01-01T00:00:00Z'),
      })
      let callCount = 0

      await matchFallbackInserts({
        inserts: [insert],
        existingItems: [owner, other],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => {
          callCount++

          return 'other'
        },
        fallbackWindowDays: 2,
      })

      expect(callCount).toBe(0)
    })

    it('should keep both inserts when they match the same existing item', async () => {
      const first = makeInsert('new-guid-1', new Date('2024-01-01T00:00:00Z'))
      const second = makeInsert('new-guid-2', new Date('2024-01-01T00:00:00Z'))
      const existing = makeCandidate('existing-1', new Date('2024-01-01T00:00:00Z'))

      const result = await matchFallbackInserts({
        inserts: [first, second],
        existingItems: [existing],
        claimedExistingIds: new Set(),
        fallbackMatchFn: () => 'existing-1',
        fallbackWindowDays: 2,
      })

      expect(result).toEqual({ fallbackInserts: [first, second], fallbackUpdates: [] })
    })
  })
})

describe('classifyItems', () => {
  describe('basic classification', () => {
    it('should insert all items when no existing items', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'Post 1' },
          { guid: 'guid-2', title: 'Post 2' },
        ],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              guid: 'guid-1',
              title: 'Post 1',
              ...computeItemHashes({ guid: 'guid-1', title: 'Post 1' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: {
              guid: 'guid-2',
              title: 'Post 2',
              ...computeItemHashes({ guid: 'guid-2', title: 'Post 2' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when item matches existing by guid and content changed', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Updated Title', content: 'New content' }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Old Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: {
              guid: 'guid-1',
              title: 'Updated Title',
              content: 'New content',
              ...computeItemHashes({
                guid: 'guid-1',
                title: 'Updated Title',
                content: 'New content',
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Regression: a publisher fixed the letter case of an image URL inside the
    // item body. The lowercased summary hash made both versions hash-identical,
    // so the correction was classified as a no-op and never reached the
    // existing item.
    it('should update when summary differs only in letter case', async () => {
      const storedSummary = '<p><img src="https://example.com/posts/my-image.png"></p>'
      const correctedSummary = '<p><img src="https://example.com/posts/My-Image.png"></p>'
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Post 1', summary: correctedSummary }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post 1',
            summary: storedSummary,
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: {
              guid: 'guid-1',
              title: 'Post 1',
              summary: correctedSummary,
              ...computeItemHashes({
                guid: 'guid-1',
                title: 'Post 1',
                summary: correctedSummary,
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it.each(recasedTitles)(
      'should update a stored "hello world" when the title is %p',
      async (title) => {
        const value: ClassifyItemsInput = {
          newItems: [{ guid: 'guid-1', title }],
          existingItems: [
            { ...makeMatchable({ guid: 'guid-1', title: 'hello world' }), title: 'hello world' },
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: {
                guid: 'guid-1',
                title,
                ...computeItemHashes({ guid: 'guid-1', title }),
              },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'item-1',
              matchedBy: 'guid',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      },
    )

    it.each(unchangedStoredTitles)(
      'should not update when the stored title is %p',
      async (title) => {
        const value: ClassifyItemsInput = {
          newItems: [{ guid: 'guid-1', title: 'Tom &amp; Jerry' }],
          existingItems: [
            { ...makeMatchable({ guid: 'guid-1', title: 'Tom &amp; Jerry' }), title },
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      },
    )

    it('should not insert a title that differs only in letter case from two stored copies', async () => {
      const stored: NewItem = {
        guid: 'guid-1',
        title: 'hello world',
      }
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Hello World' }],
        existingItems: [
          { ...makeMatchable({ id: 'existing-1', ...stored }), title: 'hello world' },
          { ...makeMatchable({ id: 'existing-2', ...stored }), title: 'hello world' },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should handle mix of inserts, updates, and skips', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'Unchanged Title' },
          { guid: 'guid-2', title: 'Changed Title', content: 'New' },
          { guid: 'guid-3', title: 'Brand New' },
        ],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Unchanged Title',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'guid-2',
            title: 'Old Title',
            content: 'Old',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              guid: 'guid-3',
              title: 'Brand New',
              ...computeItemHashes({ guid: 'guid-3', title: 'Brand New' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [
          {
            item: {
              guid: 'guid-2',
              title: 'Changed Title',
              content: 'New',
              ...computeItemHashes({ guid: 'guid-2', title: 'Changed Title', content: 'New' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should omit matched items with no changes', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Same Title', content: 'Same content' }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Same Title',
            content: 'Same content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should skip update when existing null hashes match incoming undefined hashes', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Post Title' }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post Title',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // When GUID is the identifier, fields below it (like link) are
    // effectively content and should trigger an update when they change.
    it('should update when only link differs but content is identical', async () => {
      const feedItem = {
        guid: 'guid-1',
        link: 'https://example.com/new',
        title: 'Post Title',
        content: 'Same content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/old',
            title: 'Post Title',
            content: 'Same content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should produce same classification regardless of feed item order', async () => {
      const insertItem = {
        guid: 'guid-new',
        title: 'New Post',
      }
      const updateItem = {
        guid: 'guid-2',
        title: 'Changed Title',
        content: 'New content',
      }
      const skipItem = {
        guid: 'guid-1',
        title: 'Unchanged',
      }
      const existingItems = [
        makeMatchable({
          id: 'existing-1',
          guid: 'guid-1',
          title: 'Unchanged',
        }),
        makeMatchable({
          id: 'existing-2',
          guid: 'guid-2',
          title: 'Old Title',
          content: 'Old content',
        }),
      ]
      const forward = await classifyItems({
        newItems: [insertItem, updateItem, skipItem],
        existingItems,
      })
      const reversed = await classifyItems({
        newItems: [skipItem, updateItem, insertItem],
        existingItems,
      })
      expect(forward.fingerprintLevel).toBe(reversed.fingerprintLevel)
      expect(forward.inserts).toEqual(reversed.inserts)
      expect(forward.updates).toEqual(reversed.updates)
    })

    it('should preserve extra fields in output', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post',
        customField: 'extra',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should filter out items with no identity', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ content: 'Only content, no identifiable fields' }],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should return empty output for empty feed', async () => {
      const value: ClassifyItemsInput = {
        newItems: [],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should filter unidentifiable items without affecting level', async () => {
      const feedItem1 = {
        guid: 'guid-1',
        title: 'Post 1',
      }
      const feedItem2 = { content: 'Only content' }
      const feedItem3 = {
        guid: 'guid-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem1, feedItem2, feedItem3],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem1, ...computeItemHashes(feedItem1) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItem3, ...computeItemHashes(feedItem3) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should throw when fingerprintLevel is invalid at runtime', () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Post' }],
        existingItems: [],
        // @ts-expect-error: This is for testing purposes.
        fingerprintLevel: 'not-a-level',
      }
      const throwing = () => {
        return classifyItems(value)
      }

      expect(throwing()).rejects.toThrow()
    })
  })

  describe('deduplication', () => {
    it('should deduplicate duplicate new items into single insert', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'Post' },
          { guid: 'guid-1', title: 'Post' },
        ],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              guid: 'guid-1',
              title: 'Post',
              ...computeItemHashes({ guid: 'guid-1', title: 'Post' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not downgrade level due to duplicate new items', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem, feedItem],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should dedup all-identical items to single insert', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem, feedItem, feedItem, feedItem, feedItem],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should collapse title-only items with same title to single insert', async () => {
      const feedItemA = {
        title: 'Same Title',
        content: 'Content A',
      }
      const feedItemB = {
        title: 'Same Title',
        content: 'Content B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should collapse items with same guid and title but different content to single insert', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          {
            guid: 'guid-1',
            link: 'https://example.com/event',
            title: 'Event',
            content: 'Date: Jan',
          },
          {
            guid: 'guid-1',
            link: 'https://example.com/event',
            title: 'Event',
            content: 'Date: Feb',
          },
          {
            guid: 'guid-1',
            link: 'https://example.com/event',
            title: 'Event',
            content: 'Date: Mar',
          },
        ],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              guid: 'guid-1',
              link: 'https://example.com/event',
              title: 'Event',
              content: 'Date: Jan',
              ...computeItemHashes({
                guid: 'guid-1',
                link: 'https://example.com/event',
                title: 'Event',
                content: 'Date: Jan',
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should collapse no-guid items with same link and title but different content to single insert', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { link: 'https://example.com/post', title: 'Post', content: 'Version 1' },
          { link: 'https://example.com/post', title: 'Post', content: 'Version 2' },
          { link: 'https://example.com/post', title: 'Post', content: 'Version 3' },
        ],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              link: 'https://example.com/post',
              title: 'Post',
              content: 'Version 1',
              ...computeItemHashes({
                link: 'https://example.com/post',
                title: 'Post',
                content: 'Version 1',
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should dedup batch duplicates and skip already-existing items in same pass', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'Title A' },
          { guid: 'guid-1', title: 'Title A' },
          { guid: 'guid-1', title: 'Title A' },
          { guid: 'guid-2', title: 'Title B' },
          { guid: 'guid-2', title: 'Title B' },
          { guid: 'guid-2', title: 'Title B' },
        ],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Title A',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              guid: 'guid-2',
              title: 'Title B',
              ...computeItemHashes({ guid: 'guid-2', title: 'Title B' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should keep richer duplicate and produce update when it matches existing', async () => {
      const feedItemRich = {
        guid: 'guid-1',
        title: 'Post Title',
        content: 'New content',
      }
      const feedItemPoor = {
        guid: 'guid-1',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemRich, feedItemPoor],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItemRich, ...computeItemHashes(feedItemRich) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should dedup two items whose links normalize to the same value', async () => {
      const feedItemA = {
        link: 'https://example.com/post?utm_source=rss',
        title: 'Post',
      }
      const feedItemB = {
        link: 'http://www.example.com/post/',
        title: 'Post',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        matchUrlFn: stripUtm,
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA, stripUtm) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should hash every url of an item in its matchUrlFn form', async () => {
      const feedItem = {
        guid: 'https://example.com/post#comments',
        link: 'https://example.com/link#top',
        enclosures: [{ url: 'https://example.com/episode.mp3', type: 'audio/mpeg' }],
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [],
        matchUrlFn: markUrl,
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: {
              ...feedItem,
              ...makeHashes({
                guidHash: '99102ffe94f08ac7da83c6970bd4a2fe',
                guidFragmentHash: '7d067102882e6054de4b100464457a81',
                linkHash: '31dd5af4a957314f57c3b8e8d39ae165',
                linkFragmentHash: '57301990b5677f5c0457379fa3af5a7c',
                enclosureHash: 'a6b41f891ec59ec49f8cc5c1459abfc4',
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not hand a guid that is no url to matchUrlFn', async () => {
      const feedItem = { guid: 'tag://example.com,2026:1' }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [],
        matchUrlFn: markUrl,
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it.each(blankAnswers)('should insert both items when matchUrlFn answers %j', async (answer) => {
      const feedItemA = {
        guid: 'https://example.com/1',
        title: 'Post',
        content: 'First',
      }
      const feedItemB = {
        guid: 'https://example.com/2',
        title: 'Post',
        content: 'Second',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        matchUrlFn: () => answer,
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA, () => '') },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB, () => '') },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should reject with what matchUrlFn throws', () => {
      const value: ClassifyItemsInput = {
        newItems: [{ link: 'https://example.com/post', title: 'Post' }],
        existingItems: [],
        matchUrlFn: () => {
          throw new Error('Matcher unavailable')
        },
      }
      const throwing = () => classifyItems(value)

      expect(throwing()).rejects.toThrow('Matcher unavailable')
    })
  })

  describe('level computation', () => {
    it('should downgrade fingerprintLevel when collisions exist at input level', async () => {
      const feedItemA = {
        link: 'https://example.com/shared',
        title: 'Post A',
      }
      const feedItemB = {
        link: 'https://example.com/shared',
        title: 'Post B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should preserve fingerprintLevel when level is stable', async () => {
      const feedItem1 = {
        guid: 'guid-1',
        title: 'Post 1',
      }
      const feedItem2 = {
        guid: 'guid-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem1, feedItem2],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem1, ...computeItemHashes(feedItem1) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItem2, ...computeItemHashes(feedItem2) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should produce distinct fingerprintHashes for hub new items with shared link and level=title', async () => {
      const feedItemA = {
        link: 'https://example.com/hub',
        title: 'Article A',
      }
      const feedItemB = {
        link: 'https://example.com/hub',
        title: 'Article B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      const result = await classifyItems(value)

      expect(result).toEqual(expected)
      expect(result.inserts[0].fingerprintHash).not.toBe(result.inserts[1].fingerprintHash)
    })

    it('should downgrade level when new item collides with existing item', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'New Article',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            title: 'Article B',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade level on hub onset with single existing item', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'New Article',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Old Article',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should pick link when some items lack guid', async () => {
      const feedItem1 = {
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        title: 'Post 1',
      }
      const feedItem2 = {
        link: 'https://example.com/post-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem1, feedItem2],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem1, ...computeItemHashes(feedItem1) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItem2, ...computeItemHashes(feedItem2) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade from link to linkFragment when fragments resolve collision', async () => {
      const feedItemA = {
        link: 'https://example.com/page#section-a',
        title: 'Section A',
      }
      const feedItemB = {
        link: 'https://example.com/page#section-b',
        title: 'Section B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade guid to guidFragment when guid fragments differ', async () => {
      const feedItemA = {
        guid: 'https://example.com/post#v1',
        title: 'Version 1',
      }
      const feedItemB = {
        guid: 'https://example.com/post#v2',
        title: 'Version 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade guid to enclosure when guid collides without fragments', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Episode 1',
      }
      const feedItemB = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/ep2.mp3' }],
        title: 'Episode 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should prefer enclosure over title when link collides and enclosure resolves', async () => {
      const feedItemA = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Episode 1',
      }
      const feedItemB = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/ep2.mp3' }],
        title: 'Episode 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not upgrade level when fingerprintLevel is already deeper', async () => {
      const feedItem1 = {
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        title: 'Post 1',
      }
      const feedItem2 = {
        guid: 'guid-2',
        link: 'https://example.com/post-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem1, feedItem2],
        existingItems: [],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem1, ...computeItemHashes(feedItem1) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItem2, ...computeItemHashes(feedItem2) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade guid to link when guid collides but links differ', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        link: 'https://example.com/post-1',
        title: 'Post 1',
      }
      const feedItemB = {
        guid: 'shared-guid',
        link: 'https://example.com/post-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade guid to title when guid and link both collide', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        link: 'https://example.com/shared-link',
        title: 'Post 1',
      }
      const feedItemB = {
        guid: 'shared-guid',
        link: 'https://example.com/shared-link',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade guid to title when guid collides and no links exist', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        title: 'Post 1',
      }
      const feedItemB = {
        guid: 'shared-guid',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not change fingerprintLevel when feed and existing are both empty', async () => {
      const value: ClassifyItemsInput = {
        newItems: [],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not change fingerprintLevel when only unidentifiable items arrive with existing history', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ content: 'Only content, no identifiable fields' }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post 1',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade fingerprintLevel when feed is empty but existing items collide', async () => {
      const value: ClassifyItemsInput = {
        newItems: [],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/page',
            title: 'Title A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/page',
            title: 'Title B',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should produce collision-free fingerprintHashes after level downgrade', async () => {
      const feedItem1 = {
        link: 'https://example.com/page#s1',
        title: 'Section 1',
      }
      const feedItem2 = {
        link: 'https://example.com/page#s2',
        title: 'Section 2',
      }
      const feedItem3 = {
        link: 'https://example.com/page#s3',
        title: 'Section 3',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem1, feedItem2, feedItem3],
        existingItems: [],
        fingerprintLevel: 'link',
      }

      const result = await classifyItems(value)
      const fingerprintHashes = result.inserts.map((item) => item.fingerprintHash)

      expect(result.fingerprintLevel).toBe('linkFragment')
      expect(fingerprintHashes.length).toBe(3)
      expect(new Set(fingerprintHashes).size).toBe(3)
    })

    it('should downgrade guid to link when new items lack guids', async () => {
      const feedItemA = {
        link: 'https://example.com/post-1',
        title: 'Post 1',
      }
      const feedItemB = {
        link: 'https://example.com/post-2',
        title: 'Post 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade link to enclosure when new items lack guids and links', async () => {
      const feedItemA = {
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Episode 1',
      }
      const feedItemB = {
        enclosures: [{ url: 'https://example.com/ep2.mp3' }],
        title: 'Episode 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade enclosure to title when new items lack guids links and enclosures', async () => {
      const feedItemA = {
        title: 'Post 1',
        content: 'Content 1',
      }
      const feedItemB = {
        title: 'Post 2',
        content: 'Content 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'enclosure',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade past linkFragment to title when fragments are identical', async () => {
      const feedItemA = {
        link: 'https://example.com/page#comments',
        title: 'Post A',
      }
      const feedItemB = {
        link: 'https://example.com/page#comments',
        title: 'Post B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade past guidFragment when guid fragments are identical', async () => {
      const feedItemA = {
        guid: 'https://example.com/post#comments',
        link: 'https://example.com/post-a',
        title: 'Post A',
      }
      const feedItemB = {
        guid: 'https://example.com/post#comments',
        link: 'https://example.com/post-b',
        title: 'Post B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade to title when guid and enclosure both collide', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/logo.jpg' }],
        title: 'Post A',
      }
      const feedItemB = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/logo.jpg' }],
        title: 'Post B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should cascade from guid past multiple levels to linkFragment', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        link: 'https://example.com/page#section-a',
        title: 'A',
      }
      const feedItemB = {
        guid: 'shared-guid',
        link: 'https://example.com/page#section-b',
        title: 'B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should prefer guidFragment over linkFragment when both could resolve', async () => {
      const feedItemA = {
        guid: 'https://example.com/post#v1',
        link: 'https://example.com/page#section-a',
        title: 'V1',
      }
      const feedItemB = {
        guid: 'https://example.com/post#v2',
        link: 'https://example.com/page#section-b',
        title: 'V2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should auto-compute level from existing items when feed is empty and no fingerprintLevel provided', async () => {
      const value: ClassifyItemsInput = {
        newItems: [],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post 1',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'guid-2',
            title: 'Post 2',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })

  describe('matching and gating', () => {
    it('should match via guid when channel has no link hashes', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Updated', content: 'New content' }],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Old',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: {
              guid: 'guid-1',
              title: 'Updated',
              content: 'New content',
              ...computeItemHashes({ guid: 'guid-1', title: 'Updated', content: 'New content' }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match via enclosure on low-uniqueness channel', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/episode.mp3' }],
        title: 'Updated Episode',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/episode.mp3' }],
            title: 'Old Episode',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/other.mp3' }],
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should skip link matching on low-uniqueness channel when item has guid', async () => {
      const feedItem = {
        guid: 'guid-new',
        link: 'https://example.com/shared',
        title: 'New Post',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            guid: 'guid-old',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            guid: 'guid-old-2',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert two items when links differ only by fragment', async () => {
      const feedItemA = {
        link: 'https://example.com/page#Earth2',
        title: 'Earth2',
      }
      const feedItemB = {
        link: 'https://example.com/page#LimeVPN',
        title: 'LimeVPN',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert hub feed item instead of merging when level prevents it', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'New Article',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            title: 'Article B',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when level active and fingerprint matches', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via enclosure when level is enclosure', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Episode 1 Updated',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/ep1.mp3' }],
            title: 'Episode 1',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/ep2.mp3' }],
            title: 'Episode 2',
          }),
        ],
        fingerprintLevel: 'enclosure',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert link-only item with changed title when level active', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'New Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Old Title',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when fragment added and level active', async () => {
      const feedItem = {
        link: 'https://example.com/post#comments',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when fragment differs and level is linkFragment', async () => {
      const feedItem = {
        link: 'https://example.com/post#comments',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
          }),
        ],
        fingerprintLevel: 'linkFragment',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not merge hub items even without level', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'Article C',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            title: 'Article B',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update by guid when the title changes and level is title', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'New Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Old Title',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when guid matches despite different enclosures', async () => {
      const feedItem = {
        guid: 'guid-1',
        enclosures: [{ url: 'https://example.com/new.mp3' }],
        title: 'Updated',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            enclosures: [{ url: 'https://example.com/old.mp3' }],
            title: 'Original',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when level is title and title matches', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Same Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Same Title',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not hide guid collisions in existing items', async () => {
      const feedItem = {
        guid: 'shared-guid',
        title: 'Article A Updated',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'shared-guid',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'shared-guid',
            title: 'Article B',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when guid matches despite different enclosures without fingerprintLevel', async () => {
      const feedItem = {
        guid: 'guid-1',
        enclosures: [{ url: 'https://example.com/new.mp3' }],
        title: 'Updated',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            enclosures: [{ url: 'https://example.com/old.mp3' }],
            title: 'Original',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update only the level-matching existing item on hub channel', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'Article C',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
            content: 'Old A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            title: 'Article C',
            content: 'Old C',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update title-only item when content changes', async () => {
      const feedItem = {
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'title',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when guid appears on existing item under level', async () => {
      const feedItem = {
        guid: 'guid-1',
        link: 'https://example.com/post',
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when guid disappears from existing item under level', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when link match is blocked by enclosure conflict', async () => {
      const feedItem = {
        link: 'https://example.com/show',
        enclosures: [{ url: 'https://example.com/ep2.mp3' }],
        title: 'Episode 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/show',
            enclosures: [{ url: 'https://example.com/ep1.mp3' }],
            title: 'Episode 1',
          }),
        ],
        fingerprintLevel: 'enclosure',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when link match blocked by enclosure conflict on high-uniqueness channel', async () => {
      const fillerItems = Array.from({ length: 19 }, (_, index) => {
        return makeMatchable({
          id: `filler-${index}`,
          link: `https://example.com/post-${index}`,
          title: `Post ${index}`,
        })
      })
      const feedItem = {
        link: 'https://example.com/show',
        enclosures: [{ url: 'https://example.com/ep2.mp3' }],
        title: 'Episode 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          ...fillerItems,
          makeMatchable({
            id: 'existing-target',
            link: 'https://example.com/show',
            enclosures: [{ url: 'https://example.com/ep1.mp3' }],
            title: 'Episode 1',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when title-only item has ambiguous match against multiple existing items', async () => {
      const feedItem = {
        title: 'Shared Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            title: 'Shared Title',
            content: 'Content A',
          }),
          makeMatchable({
            id: 'existing-2',
            title: 'Shared Title',
            content: 'Content B',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when enclosure-only item has ambiguous match against multiple existing items', async () => {
      const feedItem = {
        enclosures: [{ url: 'https://example.com/shared.mp3' }],
        title: 'New Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/shared.mp3' }],
            title: 'Title A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            enclosures: [{ url: 'https://example.com/shared.mp3' }],
            title: 'Title B',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match by enclosure instead of link when batch duplicates lower uniqueness', async () => {
      const existingItem = {
        id: 'existing-1',
        link: 'https://example.com/ep',
        enclosures: [{ url: 'https://example.com/audio.mp3' }],
        title: 'Episode 1',
        content: 'Old notes',
      }
      const targetItem = {
        link: 'https://example.com/ep',
        enclosures: [{ url: 'https://example.com/audio.mp3' }],
        title: 'Episode 1',
        content: 'New notes',
      }
      const fillerItem = {
        link: 'https://example.com/ep',
        enclosures: [{ url: 'https://example.com/filler.mp3' }],
        title: 'Filler',
      }
      const value: ClassifyItemsInput = {
        newItems: [targetItem, fillerItem, fillerItem, fillerItem],
        existingItems: [makeMatchable(existingItem)],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...fillerItem, ...computeItemHashes(fillerItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [
          {
            item: { ...targetItem, ...computeItemHashes(targetItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match by guid when guid and link point to different existing items', async () => {
      const feedItem = {
        guid: 'G1',
        link: 'https://example.com/L1',
        title: 'Updated',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-a',
            guid: 'G1',
            link: 'https://example.com/LA',
            title: 'Post A',
          }),
          makeMatchable({
            id: 'existing-b',
            guid: 'GB',
            link: 'https://example.com/L1',
            title: 'Post 1',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-a',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert link-only item with missing title due to level collision', async () => {
      const feedItem = { link: 'https://example.com/post' }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Original Title',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should treat linkUniquenessRate exactly 0.95 as high-uniqueness', async () => {
      const targetExisting = makeMatchable({
        id: 'target',
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'Old content',
      })
      const uniques = Array.from({ length: 17 }, (_, index) => {
        return makeMatchable({
          id: `u${index}`,
          guid: `g-${index}`,
          link: `https://example.com/u${index}`,
          title: `U${index}`,
        })
      })
      const duplicate1 = makeMatchable({
        id: 'd1',
        guid: 'gd-1',
        link: 'https://example.com/dup',
        title: 'Dup1',
      })
      const duplicate2 = makeMatchable({
        id: 'd2',
        guid: 'gd-2',
        link: 'https://example.com/dup',
        title: 'Dup2',
      })
      const feedItem = {
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [targetExisting, ...uniques, duplicate1, duplicate2],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'target',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should treat linkUniquenessRate below 0.95 as low-uniqueness', async () => {
      const targetExisting = makeMatchable({
        id: 'target',
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'Old content',
      })
      const uniques = Array.from({ length: 16 }, (_, index) => {
        return makeMatchable({
          id: `u${index}`,
          guid: `g-${index}`,
          link: `https://example.com/u${index}`,
          title: `U${index}`,
        })
      })
      const duplicate1 = makeMatchable({
        id: 'd1',
        guid: 'gd-1',
        link: 'https://example.com/dup',
        title: 'Dup1',
      })
      const duplicate2 = makeMatchable({
        id: 'd2',
        guid: 'gd-2',
        link: 'https://example.com/dup',
        title: 'Dup2',
      })
      const duplicate3 = makeMatchable({
        id: 'd3',
        guid: 'gd-3',
        link: 'https://example.com/dup',
        title: 'Dup3',
      })
      const feedItem = {
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [targetExisting, ...uniques, duplicate1, duplicate2, duplicate3],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'target',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match via link when link uniqueness is high', async () => {
      const targetExisting = makeMatchable({
        id: 'target',
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'Old content',
      })
      const filler = Array.from({ length: 11 }, (_, index) => {
        return makeMatchable({
          id: `h${index}`,
          guid: `hg-${index}`,
          link: `https://example.com/h${index}`,
          title: `H${index}`,
        })
      })
      const feedItem = {
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [targetExisting, ...filler],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'target',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match via enclosure when raw duplicates reduce link uniqueness', async () => {
      const targetExisting = makeMatchable({
        id: 'target',
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'Old content',
      })
      const filler = Array.from({ length: 11 }, (_, index) => {
        return makeMatchable({
          id: `h${index}`,
          guid: `hg-${index}`,
          link: `https://example.com/h${index}`,
          title: `H${index}`,
        })
      })
      const feedItem = {
        link: 'https://example.com/target',
        enclosures: [{ url: 'https://example.com/e.mp3' }],
        title: 'Episode',
        content: 'New content',
      }
      const duplicateItem = {
        guid: 'dup-guid',
        link: 'https://example.com/shared',
        title: 'Dup',
      }
      const duplicates = Array.from({ length: 19 }, () => duplicateItem)
      const value: ClassifyItemsInput = {
        newItems: [feedItem, ...duplicates],
        existingItems: [targetExisting, ...filler],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...duplicateItem, ...computeItemHashes(duplicateItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'target',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update the guid-matched item when guid and link signals point to different existing items', async () => {
      // Incoming shares guid with item a and (coincidentally) link with item b.
      // Guid is authoritative and unique, so this is item a with a changed link;
      // inserting instead would create a second row with guid g1 (a duplicate).
      const feedItem = {
        guid: 'g1',
        link: 'https://example.com/b',
        title: 'A',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'a',
            guid: 'g1',
            link: 'https://example.com/a',
            title: 'A',
          }),
          makeMatchable({
            id: 'b',
            guid: 'g2',
            link: 'https://example.com/b',
            title: 'B',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'a',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update a republished item when trusted guid and link match despite far-apart dates', async () => {
      const feedItem = {
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        enclosures: [{ url: 'https://cdn.example.com/new-image.jpg' }],
        title: 'Reused Title',
        publishedAt: new Date('2026-06-01T00:00:00Z'),
      }
      const existing = makeMatchable({
        id: 'existing-1',
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        enclosures: [{ url: 'https://example.com/old-image.jpg' }],
        title: 'Reused Title',
        publishedAt: new Date('2026-01-01T00:00:00Z'),
      })
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [{ ...existing, publishedAt: new Date('2026-01-01T00:00:00Z') }],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert a date-bumped link match outside the default proximity window', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post',
        publishedAt: new Date('2020-01-20T00:00:00Z'),
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          {
            ...makeMatchable({ id: 'existing-1', link: 'https://example.com/post', title: 'Post' }),
            publishedAt: new Date('2020-01-01T00:00:00Z'),
          },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update a date-bumped link match within a custom dateProximityDays window', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post',
        publishedAt: new Date('2020-01-20T00:00:00Z'),
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          {
            ...makeMatchable({ id: 'existing-1', link: 'https://example.com/post', title: 'Post' }),
            publishedAt: new Date('2020-01-01T00:00:00Z'),
          },
        ],
        dateProximityDays: 30,
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })

  describe('update scenarios', () => {
    // When GUID is the identifier, fields below it (like link) are
    // effectively content and should trigger an update when they change.
    it('should update when GUID matches but link changes and content is the same', async () => {
      const feedItem = {
        guid: 'same-guid',
        link: 'https://new-domain.com/post',
        title: 'Post Title',
        content: '<p>Same content</p>',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'same-guid',
            link: 'https://old-domain.com/post',
            title: 'Post Title',
            content: '<p>Same content</p>',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Use case: an Atom feed with only <updated> never carries publishedAt, while the stored
    // item has the date the host filled in on insert.
    it('should not update when the incoming item has no publishedAt and nothing else changed', async () => {
      const feedItem = {
        guid: 'urn:uuid:6f12b0e0-a63a-11f1-962e-c054b014e66b',
        link: 'https://example.com/sports/post-1',
        title: 'Post Title',
        summary: '<p>Same summary</p>',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          {
            ...makeMatchable({ id: 'existing-1', ...feedItem }),
            publishedAt: new Date('2026-09-01T19:58:52Z'),
          },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // A feed that mints a new guid and a new date on every render, while the link and the
    // text stay the same, is the same post each time.
    it('should update by link when the guid and the date change but the link and content match', async () => {
      const feedItem = {
        guid: '1788412984019 - 500',
        link: 'https://example.com/observe/post-500.html',
        title: 'Observation 534',
        content: '<p>Same content</p>',
        publishedAt: new Date('2026-09-03T05:23:04Z'),
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          {
            ...makeMatchable({ id: 'existing-1', ...feedItem, guid: '1788409384019 - 500' }),
            publishedAt: new Date('2026-09-03T04:23:04Z'),
          },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // URL-type GUIDs share the same guidHash (fragment stripped) but
    // differ in guidFragmentHash. The changeFilter should detect this.
    it('should update when only GUID fragment changes', async () => {
      const feedItem = {
        guid: 'https://example.com/post#v2',
        link: 'https://example.com/post',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'https://example.com/post#v1',
            link: 'https://example.com/post',
            title: 'Post Title',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should match by link when all items share a guid across scans', async () => {
      const feedItemA = {
        guid: 'shared-guid',
        link: 'https://example.com/post-1',
        title: 'Post 1',
        content: 'New content A',
      }
      const feedItemB = {
        guid: 'shared-guid',
        link: 'https://example.com/post-2',
        title: 'Post 2',
        content: 'New content B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'shared-guid',
            link: 'https://example.com/post-1',
            title: 'Post 1',
            content: 'Old content A',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'shared-guid',
            link: 'https://example.com/post-2',
            title: 'Post 2',
            content: 'Old content B',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: Some media sites use URL-format GUIDs with a rotating
    // fragment (e.g., #4 → #5 → #6) that changes across scans. The base URL
    // stays the same so guidHash (fragment-stripped) is identical. The item
    // should match by guidHash and changeFilter should detect the
    // guidFragmentHash difference, producing an update (not an insert).
    it('should update when URL-format GUID fragment rotates but base stays the same', async () => {
      const feedItem = {
        guid: 'https://www.example.com/news/10628994#5',
        link: 'https://www.example.com/news/10628994',
        title: 'News Article',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'https://www.example.com/news/10628994#4',
            link: 'https://www.example.com/news/10628994',
            title: 'News Article',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via link on high-uniqueness channel without explicit fingerprintLevel', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when only summary changes', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post Title',
        summary: 'New summary',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post Title',
            summary: 'Old summary',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when enclosure is added to existing item', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Podcast Episode',
        enclosures: [{ url: 'https://example.com/episode.mp3' }],
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Podcast Episode',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via link-only item on low-uniqueness channel', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Post Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/post',
            title: 'Other Article',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update multiple existing items on hub channel in single batch', async () => {
      const feedItemA = {
        link: 'https://example.com/hub',
        title: 'Article A',
        content: 'New A',
      }
      const feedItemB = {
        link: 'https://example.com/hub',
        title: 'Article B',
        content: 'New B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/hub',
            title: 'Article A',
            content: 'Old A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/hub',
            title: 'Article B',
            content: 'Old B',
          }),
        ],
        fingerprintLevel: 'title',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should auto-compute title level and update correct hub item without explicit fingerprintLevel', async () => {
      const feedItem = {
        link: 'https://example.com/hub',
        title: 'Article B',
        content: 'New B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/hub',
            title: 'Article A',
            content: 'Old A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/hub',
            title: 'Article B',
            content: 'Old B',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade to enclosure and update correct item when guid collision disambiguated by enclosure', async () => {
      const feedItem = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Ep 1',
        content: 'New notes',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-a',
            guid: 'shared-guid',
            enclosures: [{ url: 'https://example.com/ep1.mp3' }],
            title: 'Ep 1',
            content: 'Old notes',
          }),
          makeMatchable({
            id: 'existing-b',
            guid: 'shared-guid',
            enclosures: [{ url: 'https://example.com/ep2.mp3' }],
            title: 'Ep 2',
            content: 'Old notes',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-a',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade to guidFragment and update correct item when guid fragments disambiguate', async () => {
      const feedItem = {
        guid: 'https://example.com/post#v1',
        title: 'Version 1',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'v1',
            guid: 'https://example.com/post#v1',
            title: 'Version 1',
            content: 'Old content',
          }),
          makeMatchable({
            id: 'v2',
            guid: 'https://example.com/post#v2',
            title: 'Version 2',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'v1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade to linkFragment and update correct item when link fragments disambiguate on high-uniqueness channel', async () => {
      const base = 'https://example.com/page'
      const feedItem = {
        link: `${base}#s1`,
        title: 'Section 1',
        content: 'New content',
      }
      const filler = Array.from({ length: 19 }, (_, index) => {
        return makeMatchable({
          id: `u${index}`,
          link: `https://example.com/u${index}`,
          title: `U${index}`,
        })
      })
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 's1',
            link: `${base}#s1`,
            title: 'Section 1',
            content: 'Old content',
          }),
          makeMatchable({
            id: 's2',
            link: `${base}#s2`,
            title: 'Section 2',
            content: 'Old content',
          }),
          ...filler,
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 's1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'linkFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade to link and update correct item when guid collision narrowed by link', async () => {
      const feedItem = {
        guid: 'shared-guid',
        link: 'https://example.com/post-1',
        title: 'Post 1',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'shared-guid',
            link: 'https://example.com/post-1',
            title: 'Post 1',
            content: 'Old content',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'shared-guid',
            link: 'https://example.com/post-2',
            title: 'Post 2',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when only title changes', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'New Title',
        content: 'Same content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Old Title',
            content: 'Same content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when guid+link match but enclosure changed (CDN migration)', async () => {
      const feedItems = [
        {
          guid: 'guid-1',
          link: 'https://example.com/post-1',
          enclosures: [{ url: 'https://cdn.example.com/new-image.jpg' }],
          title: 'Post 1',
          content: 'Content 1',
        },
        {
          guid: 'guid-2',
          link: 'https://example.com/post-2',
          enclosures: [{ url: 'https://cdn.example.com/new-image-2.jpg' }],
          title: 'Post 2',
          content: 'Content 2',
        },
      ]
      const value: ClassifyItemsInput = {
        newItems: feedItems,
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/post-1',
            enclosures: [{ url: 'https://example.com/old-image.jpg' }],
            title: 'Post 1',
            content: 'Content 1',
          }),
          makeMatchable({
            id: 'existing-2',
            guid: 'guid-2',
            link: 'https://example.com/post-2',
            enclosures: [{ url: 'https://example.com/old-image-2.jpg' }],
            title: 'Post 2',
            content: 'Content 2',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItems[0], ...computeItemHashes(feedItems[0]) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
          {
            item: { ...feedItems[1], ...computeItemHashes(feedItems[1]) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-2',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when guid+link match but enclosure and title changed', async () => {
      const feedItem = {
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        enclosures: [{ url: 'https://cdn.example.com/new-image.jpg' }],
        title: 'Updated Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/post-1',
            enclosures: [{ url: 'https://example.com/old-image.jpg' }],
            title: 'Original Title',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })

  describe('level and pre-match interactions', () => {
    it('should prevent level downgrade when pre-match excludes enclosure-matched existing item', async () => {
      const feedItem = {
        link: 'https://example.com/show',
        enclosures: [{ url: 'https://example.com/ep1.mp3' }],
        title: 'Ep 1 Remastered',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/show',
            enclosures: [{ url: 'https://example.com/ep1.mp3' }],
            title: 'Ep 1',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/show',
            enclosures: [{ url: 'https://example.com/ep2.mp3' }],
            title: 'Ep 2',
          }),
        ],
        fingerprintLevel: 'enclosure',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'enclosure',
          },
        ],
        fingerprintLevel: 'enclosure',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should keep fingerprintLevel guidFragment when guid fragments resolve collision', async () => {
      const feedItemA = {
        guid: 'https://example.com/post#v1',
        title: 'Version 1',
      }
      const feedItemB = {
        guid: 'https://example.com/post#v2',
        title: 'Version 2',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'guidFragment',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade from enclosure to title when enclosures collide', async () => {
      const feedItemA = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/logo.jpg' }],
        title: 'Post A',
      }
      const feedItemB = {
        link: 'https://example.com/shared',
        enclosures: [{ url: 'https://example.com/logo.jpg' }],
        title: 'Post B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [],
        fingerprintLevel: 'enclosure',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not downgrade level when existing item matches incoming exactly', async () => {
      const feedItem = {
        link: 'https://example.com/post',
        title: 'Same Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Same Title',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not downgrade level when guid match resolves the collision', async () => {
      const feedItem = {
        guid: 'guid-1',
        link: 'https://example.com/post',
        title: 'New Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/post',
            title: 'Old Title',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should downgrade level on hub onset but still update the matching item', async () => {
      const feedItemUpdate = {
        link: 'https://example.com/shared',
        title: 'Article A',
        content: 'New content',
      }
      const feedItemNew = {
        link: 'https://example.com/shared',
        title: 'Article B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemUpdate, feedItemNew],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
            content: 'Old content',
          }),
        ],
        fingerprintLevel: 'link',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemNew, ...computeItemHashes(feedItemNew) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [
          {
            item: { ...feedItemUpdate, ...computeItemHashes(feedItemUpdate) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })

  describe('real-world edge cases', () => {
    it('should treat whitespace-only guid and title as no identity', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ guid: '   ', title: '   ', content: 'Some content' }],
        existingItems: [],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update a linkblog post whose guid and link point to an external site', async () => {
      const feedItem = {
        guid: 'https://example.org/some-article/',
        link: 'https://example.org/some-article/',
        title: 'Some Article',
        content: '<p>Updated commentary</p>',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'https://example.org/some-article/',
            link: 'https://example.org/some-article/',
            title: 'Some Article',
            content: '<p>Original commentary</p>',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should prefer isDefault enclosure over positional first for matching', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Episode',
        content: 'New show notes',
        enclosures: [
          { url: 'https://example.com/new-thumbnail.jpg' },
          { url: 'https://example.com/audio.mp3', isDefault: true },
        ],
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Episode',
            content: 'Old show notes',
            enclosures: [
              { url: 'https://example.com/old-thumbnail.jpg' },
              { url: 'https://example.com/audio.mp3', isDefault: true },
            ],
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when feed item shares no fields with existing item', async () => {
      const feedItem = {
        guid: 'guid-new',
        title: 'New Post',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-old',
            title: 'Old Post',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when guid is reused with different enclosure (trusts GUID per RSS spec)', async () => {
      const feedItem = {
        guid: 'shared-guid',
        enclosures: [{ url: 'https://example.com/new-episode.mp3' }],
        title: 'New Episode',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'shared-guid',
            enclosures: [{ url: 'https://example.com/old-episode.mp3' }],
            title: 'Old Episode',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when link disappears from feed item between scans', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post Title',
        content: 'Updated content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when enclosure is removed from feed item between scans', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Episode',
        content: 'Updated notes',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Episode',
            content: 'Old notes',
            enclosures: [{ url: 'https://example.com/ep.mp3' }],
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should merge a far-apart guid reuse on a trusted-guid feed (accepted residual)', async () => {
      // On a feed whose guids pass the uniqueness gate, the date proximity
      // window no longer guards guid reuse: a guid reappearing months later is
      // treated as a republished edit and merged. Every measured production
      // family with this shape was a republish, and feeds that genuinely reuse
      // guids stay below the gate.
      const now = new Date()
      const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000)
      const feedItem = {
        guid: 'guid-1',
        title: 'New Episode',
        content: 'New content',
        publishedAt: now,
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          {
            ...makeMatchable({
              id: 'existing-1',
              guid: 'guid-1',
              title: 'Old Episode',
              content: 'Old content',
            }),
            publishedAt: sixtyDaysAgo,
          },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should work with numeric existing item IDs', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Updated',
        content: 'New content',
      }
      const existingItem: ExistingItem = {
        id: 42,
        ...computeItemHashes({ guid: 'guid-1', title: 'Old', content: 'Old content' }),
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [existingItem],
      }
      const result = await classifyItems(value)

      expect(result.updates).toHaveLength(1)
      expect(result.updates[0].existingItemId).toBe(42)
    })

    it('should insert when guid changes but title stays the same', async () => {
      const feedItem = {
        guid: 'new-guid',
        title: 'Same Title',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'old-guid',
            title: 'Same Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when incoming loses content', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post Title',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update via guid when incoming loses summary', async () => {
      const feedItem = {
        guid: 'guid-1',
        title: 'Post Title',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Post Title',
            summary: 'Old summary',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert when link match is ambiguous on high-uniqueness channel', async () => {
      const feedItem = {
        link: 'https://example.com/shared',
        title: 'New Article',
      }
      const filler = Array.from({ length: 19 }, (_, index) => {
        return makeMatchable({
          id: `u${index}`,
          link: `https://example.com/u${index}`,
          title: `U${index}`,
        })
      })
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/shared',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/shared',
            title: 'Article B',
          }),
          ...filler,
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update when isDefault enclosure toggle changes selected enclosure (trusts GUID)', async () => {
      const feedItem = {
        guid: 'G',
        enclosures: [
          { url: 'https://example.com/audio.mp3' },
          { url: 'https://example.com/thumb.jpg', isDefault: true },
        ],
        title: 'Episode',
        content: 'New',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'G',
            enclosures: [
              { url: 'https://example.com/audio.mp3', isDefault: true },
              { url: 'https://example.com/thumb.jpg' },
            ],
            title: 'Episode',
            content: 'Old',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should insert a retitled item that shares only a placeholder image enclosure', async () => {
      // A shared decorative image (a site logo) is not evidence of identity,
      // so a guid-less link-less item with a different title is a new item.
      const feedItem = {
        enclosures: [{ url: 'https://example.com/logo.jpg' }],
        title: 'New Post',
        content: 'New',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            enclosures: [{ url: 'https://example.com/logo.jpg' }],
            title: 'Old Post',
            content: 'Old',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'title',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: Some broken CMS feeds use the blog index
    // URL as the GUID for every item. All items share one GUID, but have
    // different links and titles. The fingerprint level should downgrade from
    // guid to link since guid is useless for disambiguation.
    it('should downgrade to link when all items share a single GUID', async () => {
      const sharedGuid = 'https://example.com/blog//'
      const feedItemA = {
        guid: sharedGuid,
        link: 'https://example.com/blog/post-a',
        title: 'Post A',
      }
      const feedItemB = {
        guid: sharedGuid,
        link: 'https://example.com/blog/post-b',
        title: 'Post B',
      }
      const feedItemC = {
        guid: sharedGuid,
        link: 'https://example.com/blog/post-c',
        title: 'Post C',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB, feedItemC],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
          {
            item: { ...feedItemC, ...computeItemHashes(feedItemC) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: Extension of the broken CMS pattern above — same feed, but
    // now existing items from a prior scan are present. The single shared GUID
    // forces downgrade to link-level fingerprinting, and items should match
    // existing items by link to produce updates.
    it('should downgrade and match by link when all items share a single GUID with existing items', async () => {
      const sharedGuid = 'https://example.com/blog//'
      const feedItemA = {
        guid: sharedGuid,
        link: 'https://example.com/blog/post-a',
        title: 'Post A',
        content: 'Updated content A',
      }
      const feedItemB = {
        guid: sharedGuid,
        link: 'https://example.com/blog/post-b',
        title: 'Post B',
        content: 'Updated content B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [
          makeMatchable({
            id: 'existing-a',
            guid: sharedGuid,
            link: 'https://example.com/blog/post-a',
            title: 'Post A',
            content: 'Old content A',
          }),
          makeMatchable({
            id: 'existing-b',
            guid: sharedGuid,
            link: 'https://example.com/blog/post-b',
            title: 'Post B',
            content: 'Old content B',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-a',
            matchedBy: 'guid',
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-b',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'link',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: Many podcast feeds set <link> to the show homepage for every
    // episode instead of an episode-specific URL. Each episode has a unique
    // GUID but all share one link. GUID matching should still work since GUIDs
    // are unique — the low link uniqueness only affects link-based strategies.
    it('should match by guid when all items share a single link', async () => {
      const sharedLink = 'https://example.com/show'
      const feedItemA = {
        guid: 'episode-100',
        link: sharedLink,
        title: 'Episode 100',
        content: 'New show notes',
      }
      const feedItemB = {
        guid: 'episode-101',
        link: sharedLink,
        title: 'Episode 101',
        content: 'New show notes B',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [
          makeMatchable({
            id: 'existing-100',
            guid: 'episode-100',
            link: sharedLink,
            title: 'Episode 100',
            content: 'Old show notes',
          }),
          makeMatchable({
            id: 'existing-101',
            guid: 'episode-101',
            link: sharedLink,
            title: 'Episode 101',
            content: 'Old show notes B',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItemA, ...computeItemHashes(feedItemA) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-100',
            matchedBy: 'guid',
          },
          {
            item: { ...feedItemB, ...computeItemHashes(feedItemB) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-101',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: 644 channels (22%) where GUID and link are the identical
    // string (e.g., guid="https://example.com/post", link="https://example.com/post").
    // guidHash and linkHash end up identical. Matching should still work since
    // the GUID strategy runs first and finds a unique match.
    it('should match when guid and link are identical strings', async () => {
      const postUrl = 'https://example.com/post-1'
      const feedItem = {
        guid: postUrl,
        link: postUrl,
        title: 'Post 1',
        content: 'New content',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: postUrl,
            link: postUrl,
            title: 'Post 1',
            content: 'Old content',
          }),
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'existing-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    // Real-world: Some video podcast feeds have no GUIDs and no links. Items
    // have only title + enclosure. Some items share a title but have different
    // enclosure URLs, so enclosure
    // is the disambiguating signal. The fingerprint level should downgrade
    // to enclosure and items should match existing items correctly.
    it('should match by enclosure when items have no guid and no link', async () => {
      const feedItemA = {
        title: 'Find Freedom',
        summary: 'Updated sermon notes A',
        enclosures: [{ url: 'https://example.com/media/sermon-a.mp4' }],
      }
      const feedItemB = {
        title: 'Find Freedom',
        summary: 'Updated sermon notes B',
        enclosures: [{ url: 'https://example.com/media/sermon-b.mp4' }],
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB],
        existingItems: [
          makeMatchable({
            id: 'existing-a',
            title: 'Find Freedom',
            summary: 'Old sermon notes A',
            enclosures: [{ url: 'https://example.com/media/sermon-a.mp4' }],
          }),
          makeMatchable({
            id: 'existing-b',
            title: 'Find Freedom',
            summary: 'Old sermon notes B',
            enclosures: [{ url: 'https://example.com/media/sermon-b.mp4' }],
          }),
        ],
      }
      const result = await classifyItems(value)

      const updatedItemIds = result.updates
        .map((update) => update.existingItemId)
        .sort((a, b) => String(a).localeCompare(String(b)))

      expect(result.inserts).toHaveLength(0)
      expect(result.updates).toHaveLength(2)
      expect(updatedItemIds).toEqual(['existing-a', 'existing-b'])
      expect(result.fingerprintLevel).toBe('enclosure')
    })

    // Real-world: Forum feeds expose each thread reply as a separate feed item.
    // Within a single scan, multiple items share the same link (thread URL) and
    // title (thread title) but have unique GUIDs and different summaries. These
    // are distinct items, not duplicates.
    it('should treat forum replies sharing link and title as distinct items', async () => {
      const threadLink = 'https://forum.example.com/t/shutdown-option-missing/45754'
      const threadTitle = 'Application Launcher is Missing Shutdown Option'
      const replyA = {
        guid: 'forum.example.com-post-140876',
        link: threadLink,
        title: threadTitle,
        summary: '<p>To the left of Session there are normally options for shutting down</p>',
      }
      const replyB = {
        guid: 'forum.example.com-post-140889',
        link: threadLink,
        title: threadTitle,
        summary: '<p>I have the same problem on KDE Linux on master</p>',
      }
      const replyC = {
        guid: 'forum.example.com-post-140896',
        link: threadLink,
        title: threadTitle,
        summary: '<p>Lock / logout / switch user</p>',
      }
      const value: ClassifyItemsInput = {
        newItems: [replyA, replyB, replyC],
        existingItems: [],
        fingerprintLevel: 'guid',
      }
      const result = await classifyItems(value)

      expect(result.inserts).toHaveLength(3)
      expect(result.updates).toHaveLength(0)
      expect(result.fingerprintLevel).toBe('guid')
    })
  })

  describe('multi-scan replay', () => {
    it('should change nothing when one of several stored copies equals the item', async () => {
      const item = {
        link: 'https://example.com/post-1',
        title: 'First post',
      }
      const january5 = new Date('2026-01-05T00:00:00Z')
      const january9 = new Date('2026-01-09T00:00:00Z')
      const value: ClassifyItemsInput = {
        newItems: [{ ...item, publishedAt: january5 }],
        existingItems: [
          { ...makeMatchable({ ...item, id: 'a' }), publishedAt: january9 },
          { ...makeMatchable({ ...item, id: 'b' }), publishedAt: january5 },
        ],
      }
      const expected: ClassifyItemsResult = { inserts: [], updates: [], fingerprintLevel: 'link' }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should change nothing when stored copies share a guid the feed keeps unique', async () => {
      const item = {
        guid: 'guid-1',
        title: 'First post',
      }
      const january19 = new Date('2026-01-19T00:00:00Z')
      const january28 = new Date('2026-01-28T00:00:00Z')
      const others = Array.from({ length: 38 }, (_, index) => ({ guid: `other-${index}` }))
      const value: ClassifyItemsInput = {
        newItems: [{ ...item, publishedAt: january19 }, ...others],
        existingItems: [
          { ...makeMatchable({ ...item, id: 'a' }), publishedAt: january28 },
          { ...makeMatchable({ ...item, id: 'b' }), publishedAt: january19 },
          ...others.map((other) => makeMatchable({ ...other, id: other.guid })),
        ],
      }
      const expected: ClassifyItemsResult = { inserts: [], updates: [], fingerprintLevel: 'guid' }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not overwrite the stored copy that equals the item with another item', async () => {
      const post = {
        link: 'https://example.com/post-1',
        title: 'First post',
        content: 'Text',
      }
      const january4 = new Date('2026-01-04T00:00:00Z')
      const january5 = new Date('2026-01-05T00:00:00Z')
      const value: ClassifyItemsInput = {
        newItems: [
          { ...post, guid: 'guid-1', publishedAt: january5 },
          { ...post, guid: 'guid-2', publishedAt: january5 },
        ],
        existingItems: [
          { ...makeMatchable({ ...post, guid: 'guid-1', id: 'a' }), publishedAt: january4 },
          { ...makeMatchable({ ...post, guid: 'guid-1', id: 'b' }), publishedAt: january5 },
        ],
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['a'])
    })

    it('should insert an item that differs from each of several stored copies', async () => {
      const item = {
        link: 'https://example.com/post-1',
        title: 'First post',
      }
      const value: ClassifyItemsInput = {
        newItems: [{ ...item, content: 'New text' }],
        existingItems: [
          makeMatchable({ ...item, id: 'a', content: 'First text' }),
          makeMatchable({ ...item, id: 'b', content: 'Second text' }),
        ],
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(1)
      expect(updates).toHaveLength(0)
    })

    it('should downgrade level on hub onset across scans', async () => {
      const scan1 = await classifyItems({
        newItems: [{ link: 'https://example.com/hub', title: 'Article A' }],
        existingItems: [],
      })

      expect(scan1.fingerprintLevel).toBe('link')
      expect(scan1.inserts).toHaveLength(1)

      const scan2 = await classifyItems({
        newItems: [
          { link: 'https://example.com/hub', title: 'Article A', content: 'Updated' },
          { link: 'https://example.com/hub', title: 'Article B' },
        ],
        existingItems: [
          makeMatchable({
            id: 'a',
            link: 'https://example.com/hub',
            title: 'Article A',
          }),
        ],
        fingerprintLevel: scan1.fingerprintLevel,
      })

      expect(scan2.fingerprintLevel).toBe('title')
      expect(scan2.inserts).toHaveLength(1)
      expect(scan2.updates).toHaveLength(1)
    })

    it('should not upgrade level when collisions disappear in subsequent scan', async () => {
      const scan3 = await classifyItems({
        newItems: [{ link: 'https://example.com/unique-new', title: 'New Post' }],
        existingItems: [
          makeMatchable({
            id: 'a',
            link: 'https://example.com/hub',
            title: 'Article A',
          }),
          makeMatchable({
            id: 'b',
            link: 'https://example.com/hub',
            title: 'Article B',
          }),
        ],
        fingerprintLevel: 'title',
      })

      expect(scan3.fingerprintLevel).toBe('title')
    })

    it('should downgrade level when guid is recycled in later scan', async () => {
      const scan1 = await classifyItems({
        newItems: [
          { guid: 'guid-1', link: 'https://example.com/post-1', title: 'Post 1' },
          { guid: 'guid-2', link: 'https://example.com/post-2', title: 'Post 2' },
        ],
        existingItems: [],
      })

      expect(scan1.fingerprintLevel).toBe('guid')
      expect(scan1.inserts).toHaveLength(2)

      const scan2 = await classifyItems({
        newItems: [
          { guid: 'guid-1', link: 'https://example.com/post-1', title: 'Updated' },
          { guid: 'guid-1', link: 'https://example.com/post-new', title: 'New' },
        ],
        existingItems: [
          makeMatchable({
            id: 'p1',
            guid: 'guid-1',
            link: 'https://example.com/post-1',
            title: 'Post 1',
          }),
          makeMatchable({
            id: 'p2',
            guid: 'guid-2',
            link: 'https://example.com/post-2',
            title: 'Post 2',
          }),
        ],
        fingerprintLevel: scan1.fingerprintLevel,
      })

      expect(scan2.fingerprintLevel).toBe('link')
      expect(scan2.updates).toHaveLength(1)
      expect(scan2.inserts).toHaveLength(1)
    })

    // Real-world: News liveblog feeds have items with a stable GUID and link,
    // but the title changes every scan as the headline is updated. Each scan
    // should produce an update because the title hash differs.
    it('should produce update on each scan when liveblog title keeps changing', async () => {
      const scan1 = await classifyItems({
        newItems: [
          {
            guid: 'liveblog-monday-110',
            link: 'https://example.com/newsticker/liveblog-monday-110.html',
            title: 'Liveblog: ++ Breaking development A ++',
          },
        ],
        existingItems: [],
      })

      expect(scan1.inserts).toHaveLength(1)

      const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert) => {
        return { id: 'liveblog-1', ...insert.item }
      })

      const scan2 = await classifyItems({
        newItems: [
          {
            guid: 'liveblog-monday-110',
            link: 'https://example.com/newsticker/liveblog-monday-110.html',
            title: 'Liveblog: ++ Breaking development B ++',
          },
        ],
        existingItems: afterScan1,
        fingerprintLevel: scan1.fingerprintLevel,
      })

      expect(scan2.updates).toHaveLength(1)
      expect(scan2.inserts).toHaveLength(0)

      const afterScan2: Array<ExistingItem> = [{ id: 'liveblog-1', ...scan2.updates[0].item }]

      const scan3 = await classifyItems({
        newItems: [
          {
            guid: 'liveblog-monday-110',
            link: 'https://example.com/newsticker/liveblog-monday-110.html',
            title: 'Liveblog: ++ Breaking development C ++',
          },
        ],
        existingItems: afterScan2,
        fingerprintLevel: scan2.fingerprintLevel,
      })

      expect(scan3.updates).toHaveLength(1)
      expect(scan3.inserts).toHaveLength(0)
    })

    // The sibling check needs a date on both items, and makeMatchable stores none.
    const makeDatedMatchable = (input: NewItem & { id: string }): ExistingItem => {
      return { ...makeMatchable(input), publishedAt: input.publishedAt ?? undefined }
    }

    const makeComment = (post: number, comment: number) => {
      return {
        guid: `https://example.com/?p=${post}#comment-${comment}`,
        link: `https://example.com/post-${post}/#comment-${comment}`,
        title: `By: Reader ${comment}`,
        content: `Comment ${comment}`,
        publishedAt: new Date(Date.UTC(2026, 0, comment)),
      }
    }

    it('should insert a second comment on a post whose first comment is stored', async () => {
      const posts = Array.from({ length: 10 }, (_, index) => index + 1)
      const value: ClassifyItemsInput = {
        newItems: [makeComment(1, 11), ...posts.slice(1).map((post) => makeComment(post, post))],
        existingItems: posts.map((post) => {
          return makeDatedMatchable({ ...makeComment(post, post), id: `comment-${post}` })
        }),
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [
          {
            item: { ...makeComment(1, 11), ...computeItemHashes(makeComment(1, 11)) },
            fingerprintHash: expect.stringMatching(hashRegex),
          },
        ],
        updates: [],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should update a stored comment when its text is edited', async () => {
      const feedItem = {
        ...makeComment(1, 1),
        content: 'Edited comment',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItem],
        existingItems: [makeDatedMatchable({ ...makeComment(1, 1), id: 'comment-1' })],
        fingerprintLevel: 'guid',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'comment-1',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    const makePage = (page: number, anchor: string, content: string): NewItem => {
      return {
        guid: `https://example.com/page-${page}.html#${anchor}`,
        link: `https://example.com/page-${page}.html#${anchor}`,
        title: `Page ${page}`,
        content,
        publishedAt: new Date(Date.UTC(2026, 0, page)),
      }
    }

    // Items without a fragment, enough for the feed's guids to count as unique.
    const posts = Array.from({ length: 40 }, (_, index): NewItem => {
      return {
        guid: `https://example.com/post-${index}`,
        link: `https://example.com/post-${index}`,
        title: `Post ${index}`,
      }
    })
    const storedPosts = posts.map((post, index) => makeMatchable({ ...post, id: `post-${index}` }))

    it('should update every item when all anchors are generated anew and one text is edited', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          makePage(1, 'orgdee8c8d', 'Edited text'),
          makePage(2, 'org1f0a2b3', 'Second text'),
        ],
        existingItems: [
          makeDatedMatchable({ ...makePage(1, 'org649b812', 'First text'), id: 'page-1' }),
          makeDatedMatchable({ ...makePage(2, 'org7c4d5e6', 'Second text'), id: 'page-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates, fingerprintLevel } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1', 'page-2'])
      expect(fingerprintLevel).toBe('guid')
    })

    it('should insert every comment when no stored comment is left in the feed', async () => {
      const value: ClassifyItemsInput = {
        newItems: [makeComment(1, 11), makeComment(2, 12)],
        existingItems: [
          makeDatedMatchable({ ...makeComment(1, 1), id: 'comment-1' }),
          makeDatedMatchable({ ...makeComment(2, 2), id: 'comment-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates, fingerprintLevel } = await classifyItems(value)

      expect(inserts).toHaveLength(2)
      expect(updates).toHaveLength(0)
      expect(fingerprintLevel).toBe('guidFragment')
    })

    it('should insert every comment when a post without a fragment is unchanged', async () => {
      const post: NewItem = {
        guid: 'https://example.com/post-9',
        link: 'https://example.com/post-9',
        title: 'Post 9',
        publishedAt: new Date(Date.UTC(2026, 0, 9)),
      }
      const value: ClassifyItemsInput = {
        newItems: [post, makeComment(1, 11), makeComment(2, 12)],
        existingItems: [
          makeDatedMatchable({ ...post, id: 'post-9' }),
          makeDatedMatchable({ ...makeComment(1, 1), id: 'comment-1' }),
          makeDatedMatchable({ ...makeComment(2, 2), id: 'comment-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(2)
      expect(updates).toHaveLength(0)
    })

    it('should insert a second comment with the title of the first when another comment is stored', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ ...makeComment(1, 11), title: 'By: Reader 1' }, makeComment(2, 2)],
        existingItems: [
          makeDatedMatchable({ ...makeComment(1, 1), id: 'comment-1' }),
          makeDatedMatchable({ ...makeComment(2, 2), id: 'comment-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(1)
      expect(updates).toHaveLength(0)
    })

    it('should insert every comment when one has the title of a stored comment on another post', async () => {
      const value: ClassifyItemsInput = {
        newItems: [makeComment(1, 11), { ...makeComment(2, 12), title: 'By: Reader 1' }],
        existingItems: [
          makeDatedMatchable({ ...makeComment(1, 1), id: 'comment-1' }),
          makeDatedMatchable({ ...makeComment(2, 2), id: 'comment-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(2)
      expect(updates).toHaveLength(0)
    })

    it('should update every item when all anchors and dates are new and one title is edited', async () => {
      const edited: NewItem = {
        ...makePage(1, 'orgdee8c8d', 'First text'),
        title: 'Edited page 1',
        publishedAt: new Date(Date.UTC(2026, 1, 1)),
      }
      const renewed: NewItem = {
        ...makePage(2, 'org1f0a2b3', 'Second text'),
        publishedAt: new Date(Date.UTC(2026, 1, 1)),
      }
      const value: ClassifyItemsInput = {
        newItems: [edited, renewed],
        existingItems: [
          makeDatedMatchable({ ...makePage(1, 'org649b812', 'First text'), id: 'page-1' }),
          makeDatedMatchable({ ...makePage(2, 'org7c4d5e6', 'Second text'), id: 'page-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1', 'page-2'])
    })

    it('should insert an edited item once when every build generates the anchors anew', async () => {
      const makeEdited = (anchor: string): NewItem => {
        return {
          ...makePage(1, anchor, 'First text'),
          title: 'Edited page 1',
          publishedAt: new Date(Date.UTC(2026, 1, 1)),
        }
      }
      const stored = makeDatedMatchable({
        ...makePage(1, 'org649b812', 'First text'),
        id: 'page-1',
      })
      const first = await classifyItems({
        newItems: [makeEdited('orgdee8c8d')],
        existingItems: [stored],
      })
      const second = await classifyItems({
        newItems: [makeEdited('org1f0a2b3')],
        existingItems: [
          stored,
          makeDatedMatchable({ ...makeEdited('orgdee8c8d'), id: 'page-1-edited' }),
        ],
        fingerprintLevel: first.fingerprintLevel,
      })
      const updatedIds = second.updates.map((update) => update.existingItemId)

      expect(first.inserts).toHaveLength(1)
      expect(second.inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1-edited'])
    })

    // Real-world: a shop feed uses the time of the last change as a product's anchor and its date.
    it('should update a product when its anchor and date are new and its title is the same', async () => {
      const makeProduct = (time: number): NewItem => {
        return {
          guid: `https://example.com/products/shirt#${time}`,
          link: `https://example.com/products/shirt#${time}`,
          title: 'Regular light blue shirt',
          publishedAt: new Date(time * 1000),
        }
      }
      const value: ClassifyItemsInput = {
        newItems: [makeProduct(1798552803)],
        existingItems: [makeDatedMatchable({ ...makeProduct(1783198804), id: 'shirt' })],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['shirt'])
    })

    it('should update an untitled item when its anchor and date are new', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          {
            ...makePage(1, 'orgdee8c8d', 'Edited text'),
            title: undefined,
            publishedAt: new Date(Date.UTC(2026, 1, 1)),
          },
        ],
        existingItems: [
          makeDatedMatchable({
            ...makePage(1, 'org649b812', 'First text'),
            title: undefined,
            id: 'page-1',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1'])
    })

    it('should insert a titled comment when its anchor and date are new and the stored one is untitled', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          {
            ...makePage(1, 'comment-2', 'Second text'),
            title: 'By: Anna',
            publishedAt: new Date(Date.UTC(2026, 1, 1)),
          },
        ],
        existingItems: [
          makeDatedMatchable({
            ...makePage(1, 'comment-1', 'First text'),
            title: undefined,
            id: 'comment-1',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(1)
      expect(updates).toHaveLength(0)
    })

    it('should update an item when its anchor and title are new and its date is the same', async () => {
      const value: ClassifyItemsInput = {
        newItems: [{ ...makePage(1, 'orgdee8c8d', 'First text'), title: 'Edited page 1' }],
        existingItems: [
          makeDatedMatchable({ ...makePage(1, 'org649b812', 'First text'), id: 'page-1' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1'])
    })

    it('should update two items of one page when both anchors are generated anew', async () => {
      const makeSection = (name: string, anchor: string): NewItem => {
        return { ...makePage(1, anchor, `Text of ${name}`), title: name }
      }
      const value: ClassifyItemsInput = {
        newItems: [makeSection('Intro', 'orgdee8c8d'), makeSection('Setup', 'org1f0a2b3')],
        existingItems: [
          makeDatedMatchable({ ...makeSection('Intro', 'org649b812'), id: 'intro' }),
          makeDatedMatchable({ ...makeSection('Setup', 'org7c4d5e6'), id: 'setup' }),
        ],
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['intro', 'setup'])
    })

    const otherItemFields: Array<Partial<NewItem>> = [
      { publishedAt: new Date(Date.UTC(2026, 0, 1, 1)) },
      { link: 'https://example.com/other-page.html#second' },
      { title: 'Other title' },
      { content: 'Other text' },
      { enclosures: [{ url: 'https://example.com/other.mp3', type: 'audio/mpeg' }] },
    ]

    it.each(otherItemFields)(
      'should insert an item with a new anchor on a stored page when it also differs by %j',
      async (fields) => {
        const kept = {
          ...makePage(1, 'kept', 'Kept text'),
          title: 'Kept',
        }
        const value: ClassifyItemsInput = {
          newItems: [{ ...makePage(1, 'second', 'Text'), ...fields }, kept],
          existingItems: [
            makeDatedMatchable({ ...makePage(1, 'first', 'Text'), id: 'first' }),
            makeDatedMatchable({ ...kept, id: 'kept' }),
          ],
        }
        const { inserts, updates } = await classifyItems(value)

        expect(inserts).toHaveLength(1)
        expect(updates).toHaveLength(0)
      },
    )

    it('should insert an item equal to a stored one but for its anchor when the feed lists both', async () => {
      const value: ClassifyItemsInput = {
        newItems: [makePage(1, 'second', 'Text'), makePage(1, 'first', 'Text')],
        existingItems: [makeDatedMatchable({ ...makePage(1, 'first', 'Text'), id: 'first' })],
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(1)
      expect(updates).toHaveLength(0)
    })

    it('should update an item whose text holds its anchor when the anchor is generated anew', async () => {
      const value: ClassifyItemsInput = {
        newItems: [makePage(1, 'orgdee8c8d', '<h2 id="orgdee8c8d">Title</h2>')],
        existingItems: [
          makeDatedMatchable({
            ...makePage(1, 'org649b812', '<h2 id="org649b812">Title</h2>'),
            id: 'page-1',
          }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['page-1'])
    })

    // Real-world: a site builder's shop feed carries no dates and gives a few products a new anchor
    // while every other product keeps its own.
    it('should update an undated product with a new anchor when another product keeps its own', async () => {
      const makeProduct = (page: number, anchor: string): NewItem => {
        return { ...makePage(page, anchor, `Product ${page}`), publishedAt: undefined }
      }
      const keptProduct = makeProduct(1, 'NTmZsevc')
      const value: ClassifyItemsInput = {
        newItems: [keptProduct, makeProduct(2, '79yjEBgT')],
        existingItems: [
          makeMatchable({ ...keptProduct, id: 'product-1' }),
          makeMatchable({ ...makeProduct(2, 'yrvwUsTL'), id: 'product-2' }),
        ],
        fingerprintLevel: 'guid',
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['product-2'])
    })

    it('should not overwrite a stored topic with a new reply to it', async () => {
      const topic = {
        guid: 'https://example.com/topic-1',
        link: 'https://example.com/topic-1',
        title: 'Topic',
        content: 'Question',
      }
      const makeReply = (reply: number) => {
        return {
          guid: `https://example.com/topic-1#p${reply}`,
          link: `https://example.com/topic-1#p${reply}`,
          title: `Reply ${reply}`,
          content: `Answer ${reply}`,
          publishedAt: new Date(Date.UTC(2026, 0, reply)),
        }
      }
      // The stored fragment that comes again is what turns the sibling check on.
      const keptPage = makePage(1, 'intro', 'First text')
      const value: ClassifyItemsInput = {
        newItems: [...posts, keptPage, makeReply(3)],
        existingItems: [
          ...storedPosts,
          makeDatedMatchable({ ...keptPage, id: 'page-1' }),
          makeMatchable({ ...topic, id: 'topic' }),
          makeDatedMatchable({ ...makeReply(2), id: 'reply-2' }),
        ],
      }
      const { inserts, updates } = await classifyItems(value)

      expect(inserts).toHaveLength(1)
      expect(updates).toHaveLength(0)
    })

    it('should update an article when its guid and link both count revisions', async () => {
      const makeRevision = (revision: number): NewItem => {
        return {
          guid: `https://example.com/article#${revision}`,
          link: `https://example.com/article#${revision}`,
          title: `Title ${revision}`,
          publishedAt: new Date(Date.UTC(2026, 0, 1)),
        }
      }
      const value: ClassifyItemsInput = {
        newItems: [...posts, makeRevision(8)],
        existingItems: [...storedPosts, makeDatedMatchable({ ...makeRevision(2), id: 'article' })],
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['article'])
    })

    it('should update an episode with the same audio file and a new fragment', async () => {
      const makeEpisode = (fragment: number): NewItem => {
        return {
          guid: `https://example.com/episode#${fragment}`,
          link: `https://example.com/episode#${fragment}`,
          title: 'Episode',
          content: `Notes ${fragment}`,
          publishedAt: new Date(Date.UTC(2026, 0, 1)),
          enclosures: [{ url: 'https://example.com/episode.mp3', type: 'audio/mpeg' }],
        }
      }
      const value: ClassifyItemsInput = {
        newItems: [...posts, makeEpisode(3)],
        existingItems: [...storedPosts, makeDatedMatchable({ ...makeEpisode(2), id: 'episode' })],
      }
      const { inserts, updates } = await classifyItems(value)
      const updatedIds = updates.map((update) => update.existingItemId)

      expect(inserts).toHaveLength(0)
      expect(updatedIds).toEqual(['episode'])
    })

    it('should update an article whose guid counts revisions at the guidFragment level', async () => {
      const article = {
        link: 'https://example.com/news/articles/ck98zyyer83mo',
        title: 'Article title',
      }
      const feedItem = {
        ...article,
        guid: 'https://example.com/news/articles/ck98zyyer83mo#8',
        title: 'Edited title',
      }
      const unchangedItem = {
        guid: 'https://example.com/news/articles/c8d5zq0xw1po#0',
        link: 'https://example.com/news/articles/c8d5zq0xw1po',
        title: 'Unchanged article',
      }
      const value: ClassifyItemsInput = {
        newItems: [unchangedItem, feedItem],
        existingItems: [
          makeMatchable({ ...unchangedItem, id: 'unchanged' }),
          makeMatchable({
            ...article,
            guid: 'https://example.com/news/articles/ck98zyyer83mo#2',
            id: 'article',
          }),
        ],
        fingerprintLevel: 'guidFragment',
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: { ...feedItem, ...computeItemHashes(feedItem) },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'article',
            matchedBy: 'guid',
          },
        ],
        fingerprintLevel: 'guidFragment',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })

  describe('one guid shared by two items of a feed with unique guids', () => {
    const notices: Array<NewItem> = Array.from({ length: 25 }, (_, index) => {
      return {
        guid: `https://example.com/notices/${index}`,
        link: `https://example.com/notices/${index}`,
        title: `Notice ${index}`,
      }
    })
    const theses2021: NewItem = {
      guid: 'https://example.com/reference/index.html',
      link: 'https://example.com/reference/index.html',
      title: 'New theses, March 2021',
      publishedAt: new Date('2021-04-29T22:00:00Z'),
    }
    const theses2020: NewItem = {
      guid: 'https://example.com/reference/index.html',
      link: 'https://example.com/reference/index.html',
      title: 'New theses, March 2020',
      publishedAt: new Date('2020-06-16T22:00:00Z'),
    }

    const storeInserts = (result: ClassifyItemsResult<NewItem>): Array<ExistingItem> => {
      return result.inserts.map(({ item }, index) => {
        return { ...item, id: `stored-${index}`, publishedAt: item.publishedAt ?? undefined }
      })
    }

    it('should change nothing when the same feed is scanned again', async () => {
      const newItems = [...notices, theses2021, theses2020]
      const first = await classifyItems({ newItems, existingItems: [] })
      const second = await classifyItems({
        newItems,
        existingItems: storeInserts(first),
        fingerprintLevel: first.fingerprintLevel,
      })

      expect(first.inserts).toHaveLength(27)
      expect(second.inserts).toHaveLength(0)
      expect(second.updates).toHaveLength(0)
    })

    it('should change nothing when one of the two leaves the feed', async () => {
      const first = await classifyItems({
        newItems: [...notices, theses2021, theses2020],
        existingItems: [],
      })
      const second = await classifyItems({
        newItems: [...notices, theses2021],
        existingItems: storeInserts(first),
        fingerprintLevel: first.fingerprintLevel,
      })

      expect(second.inserts).toHaveLength(0)
      expect(second.updates).toHaveLength(0)
    })

    it('should insert the second item when only the first is stored', async () => {
      const first = await classifyItems({ newItems: [...notices, theses2020], existingItems: [] })
      const second = await classifyItems({
        newItems: [...notices, theses2021, theses2020],
        existingItems: storeInserts(first),
        fingerprintLevel: first.fingerprintLevel,
      })

      expect(second.inserts).toHaveLength(1)
      expect(second.inserts[0].item.title).toBe('New theses, March 2021')
      expect(second.updates).toHaveLength(0)
    })

    it('should insert a new item that replaces one of the two', async () => {
      const theses2022: NewItem = {
        ...theses2021,
        title: 'New theses, March 2022',
        publishedAt: new Date('2021-05-02T22:00:00Z'),
      }
      const first = await classifyItems({
        newItems: [...notices, theses2021, theses2020],
        existingItems: [],
      })
      const second = await classifyItems({
        newItems: [...notices, theses2022, theses2020],
        existingItems: storeInserts(first),
        fingerprintLevel: first.fingerprintLevel,
      })

      expect(second.inserts).toHaveLength(1)
      expect(second.inserts[0].item.title).toBe('New theses, March 2022')
      expect(second.updates).toHaveLength(0)
    })

    describe('both match one stored item on different fields', () => {
      const guid = 'https://example.com/reference/index.html'
      const link = 'https://example.com/episodes/1'
      const enclosures = [{ url: 'https://example.com/1.mp3', type: 'audio/mpeg' }]
      const stored: NewItem = { guid, link, enclosures, title: 'Episode' }
      const audioItem: NewItem = { guid, enclosures, title: 'Episode audio' }
      const linkItem: NewItem = { guid, link, title: 'Episode notes' }

      const scanAfterStored = async (newItems: Array<NewItem>) => {
        const first = await classifyItems({ newItems: [...notices, stored], existingItems: [] })
        const existingItems = storeInserts(first)
        const { fingerprintLevel } = first
        const second = await classifyItems({ newItems, existingItems, fingerprintLevel })

        return { existingItems, second }
      }

      it('should update it from the audio item when that comes first', async () => {
        const { second } = await scanAfterStored([...notices, audioItem, linkItem])

        expect(second.updates).toHaveLength(1)
        expect(second.updates[0].item.title).toBe('Episode audio')
        expect(second.updates[0].existingItemId).toBe('stored-25')
        expect(second.inserts).toHaveLength(1)
        expect(second.inserts[0].item.title).toBe('Episode notes')
      })

      it('should update it from the link item when that comes first', async () => {
        const { second } = await scanAfterStored([...notices, linkItem, audioItem])

        expect(second.updates).toHaveLength(1)
        expect(second.updates[0].item.title).toBe('Episode notes')
        expect(second.updates[0].existingItemId).toBe('stored-25')
        expect(second.inserts).toHaveLength(1)
        expect(second.inserts[0].item.title).toBe('Episode audio')
      })

      it('should insert the stored item itself when another item updates its row first', async () => {
        const first = await classifyItems({ newItems: [...notices, stored], existingItems: [] })
        const second = await classifyItems({
          newItems: [...notices, { ...linkItem, enclosures: [{ url: `${link}.jpg` }] }, stored],
          existingItems: storeInserts(first).map((item) => ({ ...item, enclosures: undefined })),
          fingerprintLevel: first.fingerprintLevel,
        })

        expect(second.updates).toHaveLength(1)
        expect(second.updates[0].item.title).toBe('Episode notes')
        expect(second.inserts).toHaveLength(1)
        expect(second.inserts[0].item.title).toBe('Episode')
      })

      it('should change nothing when the same feed is scanned again', async () => {
        const newItems = [...notices, audioItem, linkItem]
        const { existingItems, second } = await scanAfterStored(newItems)
        const [update] = second.updates
        const [insert] = second.inserts
        const third = await classifyItems({
          newItems,
          existingItems: [
            ...existingItems.filter((existing) => existing.id !== update.existingItemId),
            { ...update.item, id: update.existingItemId, publishedAt: undefined },
            { ...insert.item, id: 'stored-26', publishedAt: undefined },
          ],
          fingerprintLevel: second.fingerprintLevel,
        })

        expect(third.inserts).toHaveLength(0)
        expect(third.updates).toHaveLength(0)
      })

      describe('one of them is edited later', () => {
        const audioRow = makeMatchable({ ...audioItem, id: 'audio-row' })
        const audioRowWithLink = makeMatchable({ ...audioItem, link, id: 'audio-row' })
        const linkRow = makeMatchable({ ...linkItem, id: 'link-row' })
        const editedLinkItem: NewItem = { ...linkItem, content: 'Edited notes' }

        const scanAfterEdit = async (newItems: Array<NewItem>, rows: Array<ExistingItem>) => {
          const noticeRows = notices.map((notice, index) => {
            return makeMatchable({ ...notice, id: `notice-${index}` })
          })

          const { inserts, updates } = await classifyItems({
            newItems: [...notices, ...newItems],
            existingItems: [...noticeRows, ...rows],
            fingerprintLevel: 'guid',
          })

          return { inserts, updatedIds: updates.map((update) => update.existingItemId) }
        }

        it('should update its row when the audio item comes first', async () => {
          const { inserts, updatedIds } = await scanAfterEdit(
            [audioItem, editedLinkItem],
            [audioRow, linkRow],
          )

          expect(inserts).toHaveLength(0)
          expect(updatedIds).toEqual(['link-row'])
        })

        it('should update its row when the audio item comes last', async () => {
          const { inserts, updatedIds } = await scanAfterEdit(
            [editedLinkItem, audioItem],
            [audioRow, linkRow],
          )

          expect(inserts).toHaveLength(0)
          expect(updatedIds).toEqual(['link-row'])
        })

        it('should insert a new item without a title and keep the stored one that left', async () => {
          const storedNote: NewItem = { guid, link, content: 'Notes for part one' }
          const newNote: NewItem = { guid, link, content: 'Notes for part two' }
          const { inserts, updatedIds } = await scanAfterEdit(
            [audioItem, newNote],
            [audioRowWithLink, makeMatchable({ ...storedNote, id: 'note-row' })],
          )

          expect(inserts).toHaveLength(1)
          expect(inserts[0].item.content).toBe('Notes for part two')
          expect(updatedIds).toEqual(['audio-row'])
        })

        it('should insert it when its title is new', async () => {
          const { inserts, updatedIds } = await scanAfterEdit(
            [audioItem, { ...linkItem, title: 'Episode notes, part two' }],
            [audioRowWithLink, linkRow],
          )

          expect(inserts).toHaveLength(1)
          expect(inserts[0].item.title).toBe('Episode notes, part two')
          expect(updatedIds).toEqual(['audio-row'])
        })
      })
    })

    it('should update both items when only their links change', async () => {
      const episodes: Array<NewItem> = [
        {
          guid: 'https://example.com/reference/index.html',
          link: 'https://example.com/episodes/1',
          title: 'Episode 1',
          enclosures: [{ url: 'https://example.com/1.mp3', type: 'audio/mpeg' }],
        },
        {
          guid: 'https://example.com/reference/index.html',
          link: 'https://example.com/episodes/2',
          title: 'Episode 2',
          enclosures: [{ url: 'https://example.com/2.mp3', type: 'audio/mpeg' }],
        },
      ]
      const first = await classifyItems({
        newItems: [...notices, ...episodes],
        existingItems: [],
      })
      const second = await classifyItems({
        newItems: [
          ...notices,
          { ...episodes[0], link: 'https://example.com/shows/1' },
          { ...episodes[1], link: 'https://example.com/shows/2' },
        ],
        existingItems: storeInserts(first),
        fingerprintLevel: first.fingerprintLevel,
      })

      expect(second.inserts).toHaveLength(0)
      expect(second.updates).toHaveLength(2)
    })
  })

  describe('fallback matching', () => {
    it('should offer unmatched inserts to fallbackMatchFn and skip claimed existing items', async () => {
      const matched = makeMatchable({ id: 'matched', guid: 'guid-1', title: 'First post' })
      const unmatched = makeMatchable({ id: 'unmatched', guid: 'guid-2', title: 'Second post' })
      const publishedAt = new Date('2024-01-01T00:00:00Z')
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'First post, edited', publishedAt },
          { guid: 'guid-3', title: 'Second post, renamed', publishedAt },
        ],
        existingItems: [
          { ...matched, publishedAt },
          { ...unmatched, publishedAt },
        ],
        fallbackMatchFn: ({ candidates }) => candidates[0].id,
      }

      const result = await classifyItems(value)
      const summary = result.updates.map((update) => [update.existingItemId, update.matchedBy])

      expect(result.inserts).toHaveLength(0)
      expect(summary).toEqual([
        ['matched', 'guid'],
        ['unmatched', 'fallback'],
      ])
    })

    it('should not offer an existing item that reconciliation already claimed', async () => {
      const publishedAt = new Date('2024-01-01T00:00:00Z')
      const reconciled = makeMatchable({
        id: 'reconciled',
        guid: 'old-guid',
        link: 'https://example.com/post-1',
        title: 'First post',
        content: '<p>First post body</p>',
      })
      const candidateIds: Array<Array<ExistingItem['id']>> = []
      const value: ClassifyItemsInput = {
        newItems: [
          {
            guid: 'new-guid',
            link: 'https://example.com/post-1',
            title: 'First post',
            content: '<p>First post body</p>',
            publishedAt,
          },
          { guid: 'other-guid', title: 'Second post', publishedAt },
        ],
        existingItems: [{ ...reconciled, publishedAt }],
        fallbackMatchFn: ({ candidates }) => {
          candidateIds.push(candidates.map((candidate) => candidate.id))
        },
      }

      const result = await classifyItems(value)
      const summary = result.updates.map((update) => [update.existingItemId, update.matchedBy])

      expect(summary).toEqual([['reconciled', 'link']])
      expect(candidateIds).toHaveLength(0)
    })

    it('should default the window to 2 days and widen it with fallbackWindowDays', async () => {
      const existing = makeMatchable({ id: 'existing-1', guid: 'guid-1', title: 'Old title' })
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-2', title: 'New title', publishedAt: new Date('2024-01-04T00:00:00Z') },
        ],
        existingItems: [{ ...existing, publishedAt: new Date('2024-01-01T00:00:00Z') }],
        fallbackMatchFn: () => 'existing-1',
      }

      const narrow = await classifyItems(value)
      const wide = await classifyItems({ ...value, fallbackWindowDays: 7 })

      expect(narrow.updates).toHaveLength(0)
      expect(wide.updates).toHaveLength(1)
    })
  })

  describe('invariants', () => {
    it('should produce unique fingerprintHashes across inserts and updates', async () => {
      const value: ClassifyItemsInput = {
        newItems: [
          { guid: 'guid-1', title: 'Updated', content: 'New' },
          { guid: 'guid-new', title: 'Brand New' },
          { guid: 'guid-3', title: 'Also New' },
        ],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            guid: 'guid-1',
            title: 'Old',
            content: 'Old',
          }),
        ],
      }

      const result = await classifyItems(value)
      const allHashes = [...result.inserts, ...result.updates].map((item) => {
        return item.fingerprintHash
      })

      expect(allHashes.length).toBeGreaterThan(0)
      expect(new Set(allHashes).size).toBe(allHashes.length)
    })

    it('should not target same existing item in multiple updates', async () => {
      const feedItemA = {
        link: 'https://example.com/hub',
        title: 'Article A',
        content: 'New A',
      }
      const feedItemB = {
        link: 'https://example.com/hub',
        title: 'Article B',
        content: 'New B',
      }
      const feedItemC = {
        link: 'https://example.com/hub',
        title: 'Article C',
        content: 'New C',
      }
      const value: ClassifyItemsInput = {
        newItems: [feedItemA, feedItemB, feedItemC],
        existingItems: [
          makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/hub',
            title: 'Article A',
            content: 'Old A',
          }),
          makeMatchable({
            id: 'existing-2',
            link: 'https://example.com/hub',
            title: 'Article B',
            content: 'Old B',
          }),
          makeMatchable({
            id: 'existing-3',
            link: 'https://example.com/hub',
            title: 'Article C',
            content: 'Old C',
          }),
        ],
        fingerprintLevel: 'title',
      }

      const result = await classifyItems(value)
      const targetIds = result.updates.map((update) => {
        return update.existingItemId
      })

      expect(targetIds.length).toBeGreaterThan(0)
      expect(new Set(targetIds).size).toBe(targetIds.length)
    })

    const levels: Array<FingerprintLevel> = [
      'guid',
      'guidFragment',
      'link',
      'linkFragment',
      'enclosure',
      'title',
    ]

    it.each(levels)(
      'should never resolve fingerprintLevel stronger than input %s',
      async (level) => {
        const feedItems = [
          { guid: 'guid-1', link: 'https://example.com/p1', title: 'Post 1' },
          { guid: 'guid-2', link: 'https://example.com/p2', title: 'Post 2' },
        ]
        const result = await classifyItems({
          newItems: feedItems,
          existingItems: [],
          fingerprintLevel: level,
        })

        expect(result.fingerprintLevel).toBe(level)
      },
    )

    it('should produce same result regardless of existing item order', async () => {
      const feedItem = {
        guid: 'guid-2',
        link: 'https://example.com/post-2',
        enclosures: [{ url: 'https://cdn.example.com/image-2.jpg' }],
        title: 'Post 2',
        content: 'Updated content',
      }
      const existingA = makeMatchable({
        id: 'existing-1',
        guid: 'guid-1',
        link: 'https://example.com/post-1',
        title: 'Post 1',
      })
      const existingB = makeMatchable({
        id: 'existing-2',
        guid: 'guid-2',
        link: 'https://example.com/post-2',
        enclosures: [{ url: 'https://example.com/old-image-2.jpg' }],
        title: 'Post 2',
        content: 'Old content',
      })
      const base: Omit<ClassifyItemsInput, 'existingItems'> = {
        newItems: [feedItem],
        fingerprintLevel: 'guid',
      }
      const resultForward = await classifyItems({
        ...base,
        existingItems: [existingA, existingB],
      })
      const resultReversed = await classifyItems({
        ...base,
        existingItems: [existingB, existingA],
      })

      expect(resultForward.inserts).toHaveLength(resultReversed.inserts.length)
      expect(resultForward.updates).toHaveLength(resultReversed.updates.length)
      expect(resultForward.fingerprintLevel).toBe(resultReversed.fingerprintLevel)
    })
  })

  describe('reconciliation', () => {
    const makeExisting = (input: NewItem & { id?: string }): ExistingItem => {
      const { id = 'item-1', ...fields } = input
      return { id, ...computeItemHashes(fields), publishedAt: fields.publishedAt ?? undefined }
    }

    describe('happy paths', () => {
      it('should reclassify insert as update when guid differs but link + content + publishedAt match', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'new-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          summary: 'Summary',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              summary: 'Summary',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reclassify insert as update when both GUIDs are null and link differs but content matches', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          link: 'https://new-domain.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://old-domain.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'reconciled',
            },
          ],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile multiple inserts against different existing items', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'new-guid-1',
          link: 'https://example.com/post-1',
          title: 'Post 1',
          content: '<p>Content 1</p>',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'new-guid-2',
          link: 'https://example.com/post-2',
          title: 'Post 2',
          content: '<p>Content 2</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid-1',
              link: 'https://example.com/post-1',
              title: 'Post 1',
              content: '<p>Content 1</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-2',
              guid: 'old-guid-2',
              link: 'https://example.com/post-2',
              title: 'Post 2',
              content: '<p>Content 2</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem1, ...computeItemHashes(feedItem1) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-2',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })
    })

    describe('sad paths', () => {
      it('should not reconcile when publishedAt differs', async () => {
        const feedItem = {
          guid: 'new-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          publishedAt: new Date('2024-01-02T00:00:00Z'),
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              publishedAt: new Date('2024-01-01T00:00:00Z'),
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile when only the text matches and publishedAt differs', async () => {
        const feedItem = {
          link: 'https://example.com/post-2',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt: new Date('2024-01-02T00:00:00Z'),
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://example.com/post-1',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-01T00:00:00Z'),
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile when both GUIDs are null and link differs but content differs', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          link: 'https://new-domain.com/post',
          title: 'Different Title',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://old-domain.com/post',
              title: 'Original Title',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile when both guid and link differ', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'new-guid',
          link: 'https://new-domain.com/post',
          title: 'Post Title',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://old-domain.com/post',
              title: 'Post Title',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile when existing item is already targeted by another update', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'same-guid',
          link: 'https://example.com/post',
          title: 'New Title',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'different-guid',
          link: 'https://example.com/post',
          title: 'Original Title',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'same-guid',
              link: 'https://example.com/post',
              title: 'Original Title',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [
            {
              item: { ...feedItem1, ...computeItemHashes(feedItem1) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'guid',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile when no existing items exist', async () => {
        const feedItem = {
          guid: 'guid-1',
          link: 'https://example.com/post',
          title: 'Post Title',
          publishedAt: new Date('2024-01-01T00:00:00Z'),
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })
    })

    describe('edge cases', () => {
      it('should not match when one side has null content hash and the other has a value', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'new-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          summary: 'Has summary',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile item with enclosures when all content hashes match', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'new-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          enclosures: [{ url: 'https://example.com/audio.mp3' }],
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              enclosures: [{ url: 'https://example.com/audio.mp3' }],
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      // Real-world: 89,524 items have only a title (no summary, no content,
      // no enclosure). With minReconciliationFields=2, a title-only match
      // should never reconcile — one matching content field is below the
      // threshold, preventing false merges on generic titles like "Newsletter".
      it('should not reconcile title-only item even when title matches perfectly', async () => {
        const feedItem = {
          guid: 'new-guid',
          link: 'https://example.com/post',
          title: 'Newsletter',
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Newsletter',
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should update the most recent copy when several stored copies match by link', async () => {
        const feedItem = {
          guid: 'tag:example.com,2024-01-22:/guides/rates',
          link: 'https://example.com/guides/rates',
          title: 'Mortgage Rates',
          content: '<p>Content</p>',
          publishedAt: new Date('2024-01-22T00:00:00Z'),
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'tag:example.com,2024-01-08:/guides/rates',
              link: 'https://example.com/guides/rates',
              title: 'Mortgage Rates',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-08T00:00:00Z'),
            }),
            makeExisting({
              id: 'existing-2',
              guid: 'tag:example.com,2024-01-15:/guides/rates',
              link: 'https://example.com/guides/rates',
              title: 'Mortgage Rates',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-15T00:00:00Z'),
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-2',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })
    })

    describe('real-world patterns', () => {
      it('should handle alternating GUIDs across scans (guid A → B → A)', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItemA: NewItem = {
          guid: 'guid-a',
          link: 'https://example.com/post',
          title: 'Post',
          content: '<p>Content</p>',
          publishedAt,
        }
        const feedItemB: NewItem = {
          guid: 'guid-b',
          link: 'https://example.com/post',
          title: 'Post',
          content: '<p>Content</p>',
          publishedAt,
        }

        // Scan 1: item with guid A inserted.
        const scan1 = await classifyItems({
          newItems: [feedItemA],
          existingItems: [],
        })
        const expectedScan1: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItemA, ...computeItemHashes(feedItemA) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(scan1).toEqual(expectedScan1)

        // Scan 2: guid changed to B. Reconciliation catches it.
        const afterScan1: ExistingItem = {
          ...scan1.inserts[0].item,
          id: 'item-1',
          publishedAt,
        }
        const scan2 = await classifyItems({
          newItems: [feedItemB],
          existingItems: [afterScan1],
        })
        const expectedScan2: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItemB, ...computeItemHashes(feedItemB) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'item-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(scan2).toEqual(expectedScan2)

        // Scan 3: guid changed back to A. Reconciliation catches it again.
        const afterScan2: ExistingItem = {
          ...scan2.updates[0].item,
          id: 'item-1',
          publishedAt,
        }
        const scan3 = await classifyItems({
          newItems: [feedItemA],
          existingItems: [afterScan2],
        })
        const expectedScan3: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItemA, ...computeItemHashes(feedItemA) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'item-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(scan3).toEqual(expectedScan3)
      })

      it('should not merge distinct linkblog posts that each have guid == link to external sites', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const incomingPost = {
          guid: 'https://example.net/article-x/',
          link: 'https://example.net/article-x/',
          title: 'Article X',
          content: '<p>Notes on X</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [incomingPost],
          existingItems: [
            makeExisting({
              id: 'existing-y',
              guid: 'https://example.org/article-y/',
              link: 'https://example.org/article-y/',
              title: 'Article Y',
              content: '<p>Notes on Y</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...incomingPost, ...computeItemHashes(incomingPost) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile a linkblog post whose external URL migrated to a new host', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'https://new-host.com/post/',
          link: 'https://new-host.com/post/',
          title: 'Migrated Post',
          content: '<p>Same commentary</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'https://old-host.com/post/',
              link: 'https://old-host.com/post/',
              title: 'Migrated Post',
              content: '<p>Same commentary</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'reconciled',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should handle partial GUID instability (some stable, some change)', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const stableItem = {
          guid: 'stable-guid',
          link: 'https://example.com/stable',
          title: 'Stable Post',
          content: '<p>Updated content</p>',
          publishedAt,
        }
        const unstableItem = {
          guid: 'new-random-guid',
          link: 'https://example.com/unstable',
          title: 'Unstable Post',
          content: '<p>Unstable content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [stableItem, unstableItem],
          existingItems: [
            makeExisting({
              id: 'existing-stable',
              guid: 'stable-guid',
              link: 'https://example.com/stable',
              title: 'Stable Post',
              content: '<p>Old content</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-unstable',
              guid: 'old-random-guid',
              link: 'https://example.com/unstable',
              title: 'Unstable Post',
              content: '<p>Unstable content</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              // Stable item: matched by guid in main pipeline (content changed).
              item: { ...stableItem, ...computeItemHashes(stableItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-stable',
              matchedBy: 'guid',
            },
            {
              // Unstable item: reconciled by link (guid changed, content same).
              item: { ...unstableItem, ...computeItemHashes(unstableItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-unstable',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should handle GUID removed from feed (becomes null)', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }
        // GUID changed from 'old-guid' to null. Main pipeline can't match
        // (fingerprint includes GUID prefix). Reconciliation catches it
        // because link matches and all content is the same.
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should handle all GUIDs changing with mixed content changes', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'new-guid-1',
          link: 'https://example.com/post-1',
          title: 'Post 1',
          content: '<p>Content 1</p>',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'new-guid-2',
          link: 'https://example.com/post-2',
          title: 'Post 2',
          content: '<p>Content 2</p>',
          publishedAt,
        }
        // Item 3 has same link as existing but different content.
        const feedItem3 = {
          guid: 'new-guid-3',
          link: 'https://example.com/post-3',
          title: 'Changed Title',
          content: '<p>Changed Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2, feedItem3],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid-1',
              link: 'https://example.com/post-1',
              title: 'Post 1',
              content: '<p>Content 1</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-2',
              guid: 'old-guid-2',
              link: 'https://example.com/post-2',
              title: 'Post 2',
              content: '<p>Content 2</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-3',
              guid: 'old-guid-3',
              link: 'https://example.com/post-3',
              title: 'Post 3',
              content: '<p>Content 3</p>',
              publishedAt,
            }),
          ],
        }

        const expected: ClassifyItemsResult = {
          // Items 1 and 2: same content, reconciled as updates.
          // Item 3: content differs (title changed), stays as insert.
          inserts: [
            {
              item: { ...feedItem3, ...computeItemHashes(feedItem3) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [
            {
              item: { ...feedItem1, ...computeItemHashes(feedItem1) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-2',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      // Simulates feeds with random hex GUIDs regenerated on every build.
      // All other fields stay stable across 3 consecutive scans.
      it('should handle random hex GUIDs across 3 consecutive scans', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const post1 = {
          link: 'https://example.com/post-1',
          title: 'Post 1',
          content: '<p>Content 1</p>',
          publishedAt,
        }
        const post2 = {
          link: 'https://example.com/post-2',
          title: 'Post 2',
          content: '<p>Content 2</p>',
          publishedAt,
        }
        const post3 = {
          link: 'https://example.com/post-3',
          title: 'Post 3',
          content: '<p>Content 3</p>',
          publishedAt,
        }

        // Scan 1: first fetch, all items inserted.
        const scan1 = await classifyItems({
          newItems: [
            { guid: 'a1b2c3d4e5f6', ...post1 },
            { guid: 'b2c3d4e5f6a1', ...post2 },
            { guid: 'c3d4e5f6a1b2', ...post3 },
          ],
          existingItems: [],
        })

        expect(scan1.inserts).toHaveLength(3)
        expect(scan1.updates).toHaveLength(0)

        // Build existing items from scan 1 results.
        const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert, index) => ({
          ...insert.item,
          id: `item-${index + 1}`,
          publishedAt,
        }))

        // Scan 2: all GUIDs regenerated. Reconciliation catches all 3.
        const scan2 = await classifyItems({
          newItems: [
            { guid: 'f6e5d4c3b2a1', ...post1 },
            { guid: 'e5d4c3b2a1f6', ...post2 },
            { guid: 'd4c3b2a1f6e5', ...post3 },
          ],
          existingItems: afterScan1,
          fingerprintLevel: scan1.fingerprintLevel,
        })

        expect(scan2.inserts).toHaveLength(0)
        expect(scan2.updates).toHaveLength(3)
        expect(scan2.updates.every((u) => u.matchedBy === 'link')).toBe(true)

        // Build existing items from scan 2 results.
        const afterScan2: Array<ExistingItem> = scan2.updates.map((update) => ({
          ...update.item,
          id: update.existingItemId,
          publishedAt,
        }))

        // Scan 3: yet another set of random GUIDs. Still reconciles.
        const scan3 = await classifyItems({
          newItems: [
            { guid: '111111111111', ...post1 },
            { guid: '222222222222', ...post2 },
            { guid: '333333333333', ...post3 },
          ],
          existingItems: afterScan2,
          fingerprintLevel: scan2.fingerprintLevel,
        })

        expect(scan3.inserts).toHaveLength(0)
        expect(scan3.updates).toHaveLength(3)
        expect(scan3.updates.every((u) => u.matchedBy === 'link')).toBe(true)
      })

      it('should not reconcile when two inserts target the same existing item (ambiguous)', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'new-guid-1',
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'new-guid-2',
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }

        // Both inserts target the same existing item — ambiguous, neither reconciles.
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem1, ...computeItemHashes(feedItem1) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile when both GUIDs are null and link differs but content matches', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          link: 'https://example.com/new-link',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://example.com/old-link',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'reconciled',
            },
          ],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should update stale publishedAt so later reconciliation succeeds', async () => {
        // Scan 1: item stored.
        const scan1 = await classifyItems({
          newItems: [
            {
              guid: 'guid-1',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-01T00:00:00Z'),
            },
          ],
          existingItems: [],
        })

        const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert) => {
          return { ...insert.item, id: 'existing-1' }
        })

        // Scan 2: same hashes, only publishedAt changes → should update.
        const scan2 = await classifyItems({
          newItems: [
            {
              guid: 'guid-1',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-02T00:00:00Z'),
            },
          ],
          existingItems: afterScan1,
          fingerprintLevel: scan1.fingerprintLevel,
        })

        expect(scan2.inserts).toHaveLength(0)
        expect(scan2.updates).toHaveLength(1)
        expect(scan2.updates[0].existingItemId).toBe('existing-1')
        expect(scan2.updates[0].matchedBy).toBe('guid')

        const afterScan2: Array<ExistingItem> = [{ ...scan2.updates[0].item, id: 'existing-1' }]

        // Scan 3: GUID becomes unstable, link/content same, publishedAt
        // matches scan 2 → reconciliation should work.
        const scan3 = await classifyItems({
          newItems: [
            {
              guid: 'guid-new',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt: new Date('2024-01-02T00:00:00Z'),
            },
          ],
          existingItems: afterScan2,
          fingerprintLevel: scan2.fingerprintLevel,
        })

        expect(scan3.inserts).toHaveLength(0)
        expect(scan3.updates).toHaveLength(1)
        expect(scan3.updates[0].existingItemId).toBe('existing-1')
        expect(scan3.updates[0].matchedBy).toBe('link')
      })

      it('should not reconcile when new guid conflicts with another existing item', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'guid-new',
          link: 'https://example.com/post-1',
          title: 'Same Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'guid-old',
              link: 'https://example.com/post-1',
              title: 'Same Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-2',
              guid: 'guid-new',
              link: 'https://example.com/post-2',
              title: 'Different Title',
              content: '<p>Other content</p>',
              publishedAt,
            }),
          ],
        }

        // Incoming GUID is new (not guid-old), link matches existing-1, content matches.
        // Normal matching matches existing-2 by GUID. Reconciliation would try
        // existing-1 by link+content match, but incoming guid-new already belongs
        // to existing-2, so the ambiguity guard blocks it.
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-2',
              matchedBy: 'guid',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile Case 2 when incoming link belongs to another existing item', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          link: 'https://example.com/post-2',
          title: 'Same Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://example.com/post-1',
              title: 'Same Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
            makeExisting({
              id: 'existing-2',
              link: 'https://example.com/post-2',
              title: 'Different Title',
              content: '<p>Other content</p>',
              publishedAt,
            }),
          ],
        }

        // Both GUIDs null, link differs from existing-1, content matches.
        // But incoming link already belongs to existing-2 (ambiguity guard).
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'title',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not trigger Case 2 when incoming has GUID but existing does not', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'has-guid',
          link: 'https://example.com/new-link',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              link: 'https://example.com/old-link',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }

        // Incoming has GUID, existing does not. Not a Case 2 scenario
        // because both GUIDs must be null.
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'link',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile insert when existing item is targeted by a link-change update', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'same-guid',
          link: 'https://example.com/new-link',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'different-guid',
          link: 'https://example.com/old-link',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'same-guid',
              link: 'https://example.com/old-link',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }

        // Item 1 matches existing-1 by GUID (link changed → update via changeFilter).
        // Item 2 has same content as existing-1 but can't reconcile because
        // existing-1 is already targeted by item 1's update.
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [
            {
              item: { ...feedItem1, ...computeItemHashes(feedItem1) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'guid',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile insert when existing item is claimed by a no-op match', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem1 = {
          guid: 'same-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const feedItem2 = {
          guid: 'different-guid',
          link: 'https://example.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem1, feedItem2],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'same-guid',
              link: 'https://example.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }

        // Item 1 matches existing-1 by GUID with identical content (no-op, no
        // update emitted). Item 2 has same content but different GUID and can't
        // reconcile because existing-1 is already claimed by item 1's match.
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem2, ...computeItemHashes(feedItem2) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile when both GUID and link change but guid==link on both sides (domain migration)', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'https://new-domain.com/post',
          link: 'https://new-domain.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'https://old-domain.com/post',
              link: 'https://old-domain.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'reconciled',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should not reconcile domain migration when guid != link', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const feedItem = {
          guid: 'https://new-domain.com/?p=123',
          link: 'https://new-domain.com/post',
          title: 'Post Title',
          content: '<p>Content</p>',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'https://old-domain.com/?p=456',
              link: 'https://old-domain.com/post',
              title: 'Post Title',
              content: '<p>Content</p>',
              publishedAt,
            }),
          ],
        }
        const expected: ClassifyItemsResult = {
          inserts: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
            },
          ],
          updates: [],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should handle GUIDs disappearing then reappearing across 3 scans', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const post = {
          guid: 'original-guid',
          link: 'https://example.com/post',
          title: 'Post',
          content: '<p>Content</p>',
          publishedAt,
        }

        // Scan 1: item with GUID.
        const scan1 = await classifyItems({ newItems: [post], existingItems: [] })

        expect(scan1.inserts).toHaveLength(1)

        const afterScan1: ExistingItem = { ...scan1.inserts[0].item, id: 'item-1' }

        // Scan 2: GUID removed. Reconciliation catches it by link.
        const scan2 = await classifyItems({
          newItems: [{ ...post, guid: null }],
          existingItems: [afterScan1],
          fingerprintLevel: scan1.fingerprintLevel,
        })

        expect(scan2.inserts).toHaveLength(0)
        expect(scan2.updates).toHaveLength(1)
        expect(scan2.updates[0].matchedBy).toBe('link')

        const afterScan2: ExistingItem = { ...scan2.updates[0].item, id: 'item-1' }

        // Scan 3: GUID reappears. Reconciliation catches it again by link.
        const scan3 = await classifyItems({
          newItems: [post],
          existingItems: [afterScan2],
          fingerprintLevel: scan2.fingerprintLevel,
        })

        expect(scan3.inserts).toHaveLength(0)
        expect(scan3.updates).toHaveLength(1)
        expect(scan3.updates[0].matchedBy).toBe('link')
      })

      it('should handle link-only feed that adds GUIDs on scan 2', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')

        // Scan 1: no GUIDs, link-only items.
        const scan1 = await classifyItems({
          newItems: [
            {
              link: 'https://example.com/post-1',
              title: 'Post 1',
              content: '<p>Content 1</p>',
              publishedAt,
            },
            {
              link: 'https://example.com/post-2',
              title: 'Post 2',
              content: '<p>Content 2</p>',
              publishedAt,
            },
          ],
          existingItems: [],
        })

        expect(scan1.inserts).toHaveLength(2)

        const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert, index) => ({
          ...insert.item,
          id: `item-${index + 1}`,
        }))

        // Scan 2: GUIDs appear. Link still matches, reconciliation catches it.
        const scan2 = await classifyItems({
          newItems: [
            {
              guid: 'guid-1',
              link: 'https://example.com/post-1',
              title: 'Post 1',
              content: '<p>Content 1</p>',
              publishedAt,
            },
            {
              guid: 'guid-2',
              link: 'https://example.com/post-2',
              title: 'Post 2',
              content: '<p>Content 2</p>',
              publishedAt,
            },
          ],
          existingItems: afterScan1,
          fingerprintLevel: scan1.fingerprintLevel,
        })

        expect(scan2.inserts).toHaveLength(0)
        expect(scan2.updates).toHaveLength(2)
      })

      it('should handle growing feed with changing GUIDs on existing items', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const post1 = {
          link: 'https://example.com/post-1',
          title: 'Post 1',
          content: '<p>Content 1</p>',
          publishedAt,
        }
        const post2 = {
          link: 'https://example.com/post-2',
          title: 'Post 2',
          content: '<p>Content 2</p>',
          publishedAt,
        }
        const post3 = {
          link: 'https://example.com/post-3',
          title: 'Post 3',
          content: '<p>Content 3</p>',
          publishedAt,
        }
        const post4 = {
          link: 'https://example.com/post-4',
          title: 'Post 4',
          content: '<p>Content 4</p>',
          publishedAt,
        }
        const post5 = {
          link: 'https://example.com/post-5',
          title: 'Post 5',
          content: '<p>Content 5</p>',
          publishedAt,
        }

        // Scan 1: 3 items inserted.
        const scan1 = await classifyItems({
          newItems: [
            { guid: 'guid-1', ...post1 },
            { guid: 'guid-2', ...post2 },
            { guid: 'guid-3', ...post3 },
          ],
          existingItems: [],
        })

        expect(scan1.inserts).toHaveLength(3)

        const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert, index) => ({
          ...insert.item,
          id: `item-${index + 1}`,
        }))

        // Scan 2: 3 old items with new GUIDs + 2 genuinely new items.
        const scan2 = await classifyItems({
          newItems: [
            { guid: 'new-guid-1', ...post1 },
            { guid: 'new-guid-2', ...post2 },
            { guid: 'new-guid-3', ...post3 },
            { guid: 'guid-4', ...post4 },
            { guid: 'guid-5', ...post5 },
          ],
          existingItems: afterScan1,
          fingerprintLevel: scan1.fingerprintLevel,
        })

        // 3 old items reconciled + 2 genuinely new items inserted.
        expect(scan2.updates).toHaveLength(3)
        expect(scan2.inserts).toHaveLength(2)
      })

      it('should handle shrinking feed with changing GUIDs on remaining items', async () => {
        const publishedAt = new Date('2024-01-01T00:00:00Z')
        const post1 = {
          link: 'https://example.com/post-1',
          title: 'Post 1',
          content: '<p>Content 1</p>',
          publishedAt,
        }
        const post2 = {
          link: 'https://example.com/post-2',
          title: 'Post 2',
          content: '<p>Content 2</p>',
          publishedAt,
        }
        const post3 = {
          link: 'https://example.com/post-3',
          title: 'Post 3',
          content: '<p>Content 3</p>',
          publishedAt,
        }
        const post4 = {
          link: 'https://example.com/post-4',
          title: 'Post 4',
          content: '<p>Content 4</p>',
          publishedAt,
        }
        const post5 = {
          link: 'https://example.com/post-5',
          title: 'Post 5',
          content: '<p>Content 5</p>',
          publishedAt,
        }

        // Scan 1: 5 items inserted.
        const scan1 = await classifyItems({
          newItems: [
            { guid: 'guid-1', ...post1 },
            { guid: 'guid-2', ...post2 },
            { guid: 'guid-3', ...post3 },
            { guid: 'guid-4', ...post4 },
            { guid: 'guid-5', ...post5 },
          ],
          existingItems: [],
        })

        expect(scan1.inserts).toHaveLength(5)

        const afterScan1: Array<ExistingItem> = scan1.inserts.map((insert, index) => ({
          ...insert.item,
          id: `item-${index + 1}`,
        }))

        // Scan 2: only 3 items remain, all with new GUIDs.
        // The 2 removed items stay in existingItems but have no match.
        const scan2 = await classifyItems({
          newItems: [
            { guid: 'new-guid-1', ...post1 },
            { guid: 'new-guid-3', ...post3 },
            { guid: 'new-guid-5', ...post5 },
          ],
          existingItems: afterScan1,
          fingerprintLevel: scan1.fingerprintLevel,
        })

        // 3 remaining items reconciled. No inserts (removed items just unmatched).
        expect(scan2.updates).toHaveLength(3)
        expect(scan2.inserts).toHaveLength(0)
      })

      // Real-world: Some feeds use a "ID at URL" GUID format (e.g.,
      // "650 at https://www.example.com/en") where the embedded domain varies
      // between www/non-www or staging domains. The GUID doesn't start with
      // http, so it's treated as an opaque string — each variant hashes
      // differently. Link stays stable, all content matches.
      it('should reconcile when non-URL GUID embeds a varying domain', async () => {
        const publishedAt = new Date('2024-06-15T10:00:00Z')
        const feedItem = {
          guid: '650 at https://example.com/en',
          link: 'https://www.example.com/en/news/check-your-documents',
          title: 'Check Your Documents',
          summary: 'Please check your documents are valid.',
          publishedAt,
        }
        const value: ClassifyItemsInput = {
          newItems: [feedItem],
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: '650 at https://www.example.com/en',
              link: 'https://www.example.com/en/news/check-your-documents',
              title: 'Check Your Documents',
              summary: 'Please check your documents are valid.',
              publishedAt,
            }),
          ],
          fingerprintLevel: 'guid',
        }

        const expected: ClassifyItemsResult = {
          inserts: [],
          updates: [
            {
              item: { ...feedItem, ...computeItemHashes(feedItem) },
              fingerprintHash: expect.stringMatching(hashRegex),
              existingItemId: 'existing-1',
              matchedBy: 'link',
            },
          ],
          fingerprintLevel: 'guid',
        }

        expect(await classifyItems(value)).toEqual(expected)
      })

      it('should reconcile multiple items when domain migrates and guid==link', async () => {
        const feedItems = [
          {
            guid: 'https://new-domain.com/post-1',
            link: 'https://new-domain.com/post-1',
            title: 'Post 1',
            content: '<p>Content 1</p>',
            publishedAt: new Date('2024-01-01T00:00:00Z'),
          },
          {
            guid: 'https://new-domain.com/post-2',
            link: 'https://new-domain.com/post-2',
            title: 'Post 2',
            content: '<p>Content 2</p>',
            publishedAt: new Date('2024-01-02T00:00:00Z'),
          },
          {
            guid: 'https://new-domain.com/post-3',
            link: 'https://new-domain.com/post-3',
            title: 'Post 3',
            content: '<p>Content 3</p>',
            publishedAt: new Date('2024-01-03T00:00:00Z'),
          },
        ]
        const value: ClassifyItemsInput = {
          newItems: feedItems,
          existingItems: [
            makeExisting({
              id: 'existing-1',
              guid: 'https://old-domain.com/post-1',
              link: 'https://old-domain.com/post-1',
              title: 'Post 1',
              content: '<p>Content 1</p>',
              publishedAt: new Date('2024-01-01T00:00:00Z'),
            }),
            makeExisting({
              id: 'existing-2',
              guid: 'https://old-domain.com/post-2',
              link: 'https://old-domain.com/post-2',
              title: 'Post 2',
              content: '<p>Content 2</p>',
              publishedAt: new Date('2024-01-02T00:00:00Z'),
            }),
            makeExisting({
              id: 'existing-3',
              guid: 'https://old-domain.com/post-3',
              link: 'https://old-domain.com/post-3',
              title: 'Post 3',
              content: '<p>Content 3</p>',
              publishedAt: new Date('2024-01-03T00:00:00Z'),
            }),
          ],
          fingerprintLevel: 'guid',
        }

        const result = await classifyItems(value)

        expect(result.inserts).toHaveLength(0)
        expect(result.updates).toHaveLength(3)
        expect(result.updates[0].existingItemId).toBe('existing-1')
        expect(result.updates[0].matchedBy).toBe('reconciled')
        expect(result.updates[1].existingItemId).toBe('existing-2')
        expect(result.updates[2].existingItemId).toBe('existing-3')
      })
    })
  })

  describe('publishedAt coercion', () => {
    it('should not crash when publishedAt is a string and the item matches', async () => {
      const publishedAt = '2020-01-01T00:00:00Z'
      const value: ClassifyItemsInput = {
        // @ts-expect-error: This is for testing purposes.
        newItems: [{ guid: 'guid-1', title: 'Post', publishedAt }],
        // @ts-expect-error: This is for testing purposes.
        existingItems: [{ ...makeMatchable({ guid: 'guid-1', title: 'Post' }), publishedAt }],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should not report a spurious update when re-scanning an item with an invalid date', async () => {
      const publishedAt = new Date('not a date')
      const value: ClassifyItemsInput = {
        newItems: [{ guid: 'guid-1', title: 'Post', publishedAt }],
        existingItems: [{ ...makeMatchable({ guid: 'guid-1', title: 'Post' }), publishedAt }],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })

    it('should reconcile a guid change when both dates are invalid', async () => {
      const publishedAt = new Date('not a date')
      const value: ClassifyItemsInput = {
        newItems: [
          {
            guid: 'new-guid',
            link: 'https://example.com/post',
            title: 'Post',
            content: 'Body',
            publishedAt,
          },
        ],
        existingItems: [
          {
            ...makeMatchable({
              guid: 'old-guid',
              link: 'https://example.com/post',
              title: 'Post',
              content: 'Body',
            }),
            publishedAt,
          },
        ],
      }
      const expected: ClassifyItemsResult = {
        inserts: [],
        updates: [
          {
            item: {
              guid: 'new-guid',
              link: 'https://example.com/post',
              title: 'Post',
              content: 'Body',
              publishedAt: null,
              ...computeItemHashes({
                guid: 'new-guid',
                link: 'https://example.com/post',
                title: 'Post',
                content: 'Body',
              }),
            },
            fingerprintHash: expect.stringMatching(hashRegex),
            existingItemId: 'item-1',
            matchedBy: 'link',
          },
        ],
        fingerprintLevel: 'guid',
      }

      expect(await classifyItems(value)).toEqual(expected)
    })
  })
})

describe('excludeEnclosureFromIdentity', () => {
  it('should return a media item unchanged', () => {
    const value = {
      ...makeHashes({ linkHash: 'l1', enclosureHash: 'e1' }),
      enclosures: [{ url: 'https://example.com/ep.mp3' }],
    }

    expect(excludeEnclosureFromIdentity(value)).toBe(value)
  })

  it('should null the enclosure hash of a non-media item and preserve everything else', () => {
    const value = {
      ...makeHashes({ linkHash: 'l1', titleHash: 't1', enclosureHash: 'e1' }),
      enclosures: [{ url: 'https://example.com/thumb.jpg' }],
      publishedAt: new Date('2026-06-30T12:00:00Z'),
    }
    const expected = {
      ...value,
      enclosureHash: null,
    }

    expect(excludeEnclosureFromIdentity(value)).toEqual(expected)
  })

  it('should return an item without raw enclosures unchanged', () => {
    const value = makeHashes({ linkHash: 'l1', enclosureHash: 'e1' })

    expect(excludeEnclosureFromIdentity(value)).toBe(value)
  })

  it('should keep the enclosure when guid, link, and title are all absent', () => {
    const value = {
      ...makeHashes({ enclosureHash: 'e1' }),
      enclosures: [{ url: 'https://example.com/thumb.jpg' }],
    }

    expect(excludeEnclosureFromIdentity(value)).toBe(value)
  })
})

describe('excludeCandidateEnclosure', () => {
  it('should exclude the enclosure of a candidate with raw image enclosures', () => {
    const value: ExistingItem = {
      id: 'item-1',
      ...makeHashes({ linkHash: 'l1', enclosureHash: 'e1' }),
      enclosures: [{ url: 'https://example.com/thumb.jpg' }],
    }
    const expected = {
      ...value,
      enclosureHash: null,
    }

    expect(excludeCandidateEnclosure(value, false)).toEqual(expected)
  })

  it('should exclude the enclosure of a candidate without raw enclosures when the incoming enclosure is excluded', () => {
    const value: ExistingItem = {
      id: 'item-1',
      ...makeHashes({ linkHash: 'l1', enclosureHash: 'e1' }),
    }
    const expected = {
      ...value,
      enclosureHash: null,
    }

    expect(excludeCandidateEnclosure(value, true)).toEqual(expected)
  })

  it('should keep a candidate without raw enclosures when the incoming enclosure is not excluded', () => {
    const value: ExistingItem = {
      id: 'item-1',
      ...makeHashes({ linkHash: 'l1', enclosureHash: 'e1' }),
    }

    expect(excludeCandidateEnclosure(value, false)).toBe(value)
  })

  it('should keep a candidate without an enclosure hash unchanged', () => {
    const value: ExistingItem = { id: 'item-1', ...makeHashes({ linkHash: 'l1' }) }

    expect(excludeCandidateEnclosure(value, true)).toBe(value)
  })

  it('should keep the enclosure of a candidate identified only by its enclosure', () => {
    const value: ExistingItem = { id: 'item-1', ...makeHashes({ enclosureHash: 'e1' }) }

    expect(excludeCandidateEnclosure(value, true)).toBe(value)
  })
})

describe('classifyItems enclosure exclusion', () => {
  it('should update by link when a thumbnail is swapped on a link-stable item', async () => {
    const feedItem = {
      link: 'https://example.com/post',
      title: 'Post Title',
      enclosures: [{ url: 'https://example.com/new-thumb.jpg', type: 'image/jpeg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-1',
          link: 'https://example.com/post',
          title: 'Post Title',
          enclosures: [{ url: 'https://example.com/old-thumb.jpg', type: 'image/jpeg' }],
        }),
      ],
      fingerprintLevel: 'title',
    }
    const expected: ClassifyItemsResult = {
      inserts: [],
      updates: [
        {
          item: { ...feedItem, ...computeItemHashes(feedItem) },
          fingerprintHash: expect.stringMatching(hashRegex),
          existingItemId: 'existing-1',
          matchedBy: 'link',
        },
      ],
      fingerprintLevel: 'title',
    }

    expect(await classifyItems(value)).toEqual(expected)
  })

  it('should update by title when a thumbnail is swapped on a link-less item', async () => {
    const feedItem = {
      title: 'Stable Title',
      enclosures: [{ url: 'https://example.com/new-thumb.jpg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-1',
          title: 'Stable Title',
          enclosures: [{ url: 'https://example.com/old-thumb.jpg' }],
        }),
      ],
    }
    const expected: ClassifyItemsResult = {
      inserts: [],
      updates: [
        {
          item: { ...feedItem, ...computeItemHashes(feedItem) },
          fingerprintHash: expect.stringMatching(hashRegex),
          existingItemId: 'existing-1',
          matchedBy: 'title',
        },
      ],
      fingerprintLevel: 'title',
    }

    expect(await classifyItems(value)).toEqual(expected)
  })

  it('should keep image items sharing a link distinct by title', async () => {
    const feedItemA = {
      link: 'https://example.com/hub',
      title: 'Article A',
      enclosures: [{ url: 'https://example.com/thumb-a.jpg' }],
    }
    const feedItemB = {
      link: 'https://example.com/hub',
      title: 'Article B',
      enclosures: [{ url: 'https://example.com/thumb-b.jpg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItemA, feedItemB],
      existingItems: [],
    }

    const result = await classifyItems(value)

    expect(result.updates).toHaveLength(0)
    expect(result.inserts).toHaveLength(2)
    expect(result.fingerprintLevel).toBe('title')
    expect(result.inserts[0]?.fingerprintHash).not.toBe(result.inserts[1]?.fingerprintHash)
  })

  it('should still insert and match an item identified only by its image enclosure', async () => {
    const original = {
      enclosures: [{ url: 'https://example.com/only.jpg' }],
      content: 'Old',
    }
    const edited = {
      enclosures: [{ url: 'https://example.com/only.jpg' }],
      content: 'New',
    }
    const scanOne = await classifyItems({ newItems: [original], existingItems: [] })
    const scanTwo = await classifyItems({
      newItems: [edited],
      existingItems: [makeMatchable({ id: 'existing-1', ...original })],
      fingerprintLevel: scanOne.fingerprintLevel,
    })

    expect(scanOne.inserts).toHaveLength(1)
    expect(scanTwo.inserts).toHaveLength(0)
    expect(scanTwo.updates).toHaveLength(1)
    expect(scanTwo.updates[0]?.matchedBy).toBe('enclosure')
  })

  it('should update by enclosure when a podcast title is edited', async () => {
    const feedItem = {
      title: 'Episode 12 (remastered)',
      enclosures: [{ url: 'https://example.com/ep12.mp3', type: 'audio/mpeg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-1',
          title: 'Episode 12',
          enclosures: [{ url: 'https://example.com/ep12.mp3', type: 'audio/mpeg' }],
        }),
      ],
    }

    const result = await classifyItems(value)

    expect(result.inserts).toHaveLength(0)
    expect(result.updates).toHaveLength(1)
    expect(result.updates[0]?.matchedBy).toBe('enclosure')
  })

  it('should keep podcast episodes with identical titles distinct by audio', async () => {
    const feedItemA = {
      title: 'Weekly Update',
      enclosures: [{ url: 'https://example.com/ep1.mp3', type: 'audio/mpeg' }],
    }
    const feedItemB = {
      title: 'Weekly Update',
      enclosures: [{ url: 'https://example.com/ep2.mp3', type: 'audio/mpeg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItemA, feedItemB],
      existingItems: [],
    }

    const result = await classifyItems(value)

    expect(result.updates).toHaveLength(0)
    expect(result.inserts).toHaveLength(2)
    expect(result.fingerprintLevel).toBe('enclosure')
    expect(result.inserts[0]?.fingerprintHash).not.toBe(result.inserts[1]?.fingerprintHash)
  })

  it('should treat a replaced audio file on the same link and title as a new item', async () => {
    const feedItem = {
      link: 'https://example.com/episode',
      title: 'Episode',
      enclosures: [{ url: 'https://example.com/ep-v2.mp3', type: 'audio/mpeg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-1',
          link: 'https://example.com/episode',
          title: 'Episode',
          enclosures: [{ url: 'https://example.com/ep-v1.mp3', type: 'audio/mpeg' }],
        }),
      ],
      fingerprintLevel: 'enclosure',
    }

    const result = await classifyItems(value)

    expect(result.updates).toHaveLength(0)
    expect(result.inserts).toHaveLength(1)
  })

  it('should insert a duplicate for an edited title on a stable image (accepted residual)', async () => {
    // Without the image in identity, a guid-less link-less retitled item has
    // nothing tying it to its previous row. Previously the shared image
    // rescued this case; the trade is documented and accepted.
    const feedItem = {
      title: 'Corrected Title',
      enclosures: [{ url: 'https://example.com/stable.jpg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-1',
          title: 'Original Title',
          enclosures: [{ url: 'https://example.com/stable.jpg' }],
        }),
      ],
    }

    const result = await classifyItems(value)

    expect(result.updates).toHaveLength(0)
    expect(result.inserts).toHaveLength(1)
  })

  it('should update an item with excluded enclosure against an existing item without raw enclosures', async () => {
    // The caller has not yet stored raw enclosures on existing items, so the
    // candidate reuses the exclusion decision made for the incoming item.
    const original = {
      link: 'https://example.com/post',
      title: 'Post Title',
      enclosures: [{ url: 'https://example.com/old-thumb.jpg' }],
    }
    const feedItem = {
      link: 'https://example.com/post',
      title: 'Post Title',
      enclosures: [{ url: 'https://example.com/new-thumb.jpg' }],
    }
    const existingWithoutEnclosures = {
      id: 'existing-1',
      ...computeItemHashes(original),
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [existingWithoutEnclosures],
      fingerprintLevel: 'title',
    }

    const result = await classifyItems(value)

    expect(result.inserts).toHaveLength(0)
    expect(result.updates).toHaveLength(1)
    expect(result.updates[0]?.existingItemId).toBe('existing-1')
  })

  it('should update within a same-guid family when only the image changed', async () => {
    const feedItem = {
      guid: 'shared-guid',
      link: 'https://example.com/post-a',
      title: 'Post A',
      enclosures: [{ url: 'https://example.com/new-thumb.jpg' }],
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        makeMatchable({
          id: 'existing-a',
          guid: 'shared-guid',
          link: 'https://example.com/post-a',
          title: 'Post A',
          enclosures: [{ url: 'https://example.com/old-thumb.jpg' }],
        }),
        makeMatchable({
          id: 'existing-b',
          guid: 'shared-guid',
          link: 'https://example.com/post-b',
          title: 'Post B',
          enclosures: [{ url: 'https://example.com/other-thumb.jpg' }],
        }),
      ],
    }

    const result = await classifyItems(value)

    expect(result.inserts).toHaveLength(0)
    expect(result.updates).toHaveLength(1)
    expect(result.updates[0]?.existingItemId).toBe('existing-a')
  })

  it('should keep the enclosure-bearing variant when in-batch duplicates collapse', async () => {
    const withEnclosure = {
      link: 'https://example.com/post',
      title: 'Post Title',
      enclosures: [{ url: 'https://example.com/thumb.jpg' }],
    }
    const withoutEnclosure = {
      link: 'https://example.com/post',
      title: 'Post Title',
    }
    const value: ClassifyItemsInput = {
      newItems: [withoutEnclosure, withEnclosure],
      existingItems: [],
    }

    const result = await classifyItems(value)

    expect(result.inserts).toHaveLength(1)
    expect(result.inserts[0]?.item.enclosureHash).not.toBeNull()
  })

  it('should update on an image swap when publishedAt is set on both sides', async () => {
    const publishedAt = new Date('2026-06-30T12:00:00Z')
    const feedItem = {
      link: 'https://example.com/post',
      title: 'Post Title',
      enclosures: [{ url: 'https://example.com/new-thumb.jpg' }],
      publishedAt,
    }
    const value: ClassifyItemsInput = {
      newItems: [feedItem],
      existingItems: [
        {
          ...makeMatchable({
            id: 'existing-1',
            link: 'https://example.com/post',
            title: 'Post Title',
            enclosures: [{ url: 'https://example.com/old-thumb.jpg' }],
          }),
          publishedAt,
        },
      ],
      fingerprintLevel: 'title',
    }

    const result = await classifyItems(value)

    expect(result.inserts).toHaveLength(0)
    expect(result.updates).toHaveLength(1)
  })
})
