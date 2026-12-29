import { isNullish, isPresent, setKey } from 'trousse'
import { hashMeta, signalHashKeys, uniqueIdentifierThreshold } from './constants.js'
import { hasStrongHash } from './hashes.js'
import type {
  ApplyCandidateFiltersInput,
  CandidateFilter,
  CandidateFilterContext,
  ExistingItem,
  FeedProfile,
  FeedProfileStats,
  IncomingItem,
  ItemHashes,
  ItemIdLike,
  MatchPolicy,
  MatchPolicyOptions,
  MatchResult,
  MatchSignal,
  MatchStrategy,
  MatchStrategyContext,
  MatchStrategyResult,
  NewItem,
  SelectMatchingItemInput,
  UpdateFilter,
} from './types.js'

const linkKeys = ['linkHash', 'linkFragmentHash'] as const
const ownSignalKeys = ['enclosureHash', 'guidFragmentHash', 'linkHash'] as const

// Compute stats for a single signal from a set of hash values.
export const computeSignalStats = (values: Array<string | null>): FeedProfileStats => {
  const present = values.filter(isPresent)
  const distinct = new Set(present).size

  return {
    present: present.length,
    total: values.length,
    presenceRate: values.length > 0 ? present.length / values.length : 0,
    distinct,
    uniquenessRate: present.length > 0 ? distinct / present.length : 0,
  }
}

// Compute feed profile from existing + incoming items. Per-signal stats are kept separate;
// effective rates use conservative combining: when one side has no present values, fall back to the
// other; otherwise min.
export const computeFeedProfile = (
  existingItems: Array<ExistingItem>,
  incomingItems: Array<IncomingItem>,
): FeedProfile => {
  const profile: Partial<FeedProfile> = {}

  for (const [signal, hashKey] of signalHashKeys) {
    const existing = computeSignalStats(existingItems.map((item) => item[hashKey]))
    const incoming = computeSignalStats(incomingItems.map((item) => item[hashKey]))

    // When one side has no present values, use the other side's rates. Otherwise take the minimum
    // (conservative).
    const source = (() => {
      if (existing.present === 0) {
        return incoming
      }

      if (incoming.present === 0) {
        return existing
      }
    })()

    const effective = source
      ? { presenceRate: source.presenceRate, uniquenessRate: source.uniquenessRate }
      : {
          presenceRate: Math.min(existing.presenceRate, incoming.presenceRate),
          uniquenessRate: Math.min(existing.uniquenessRate, incoming.uniquenessRate),
        }

    setKey(profile, signal, { existing, incoming, effective })
  }

  return profile as FeedProfile
}

// Rejects GUID/link matches when dates are too far apart. Fixes the GUID reuse blind spot where
// feeds reuse a GUID months later for different content. Allows match if either side lacks
// publishedAt (backward compatible).
//
// Guid matches on a feed with trusted (feed-unique) guids are exempt: the window exists to guard
// guid reuse, and the uniqueness gate already screens feeds that reuse guids. Without the
// exemption, a publisher that republishes an article with a bumped date re-inserts it as a
// duplicate and the repeated guid permanently downgrades the channel's fingerprint level.
export const dateProximityFilter: CandidateFilter = {
  name: 'dateProximity',
  appliesTo: ['guid', 'link'],
  evaluate: (context) => {
    if (context.matchedBy === 'guid' && context.matchPolicy.guidReliable) {
      return { allow: true }
    }

    const incomingDate = context.incoming.publishedAt
    const candidateDate = context.candidate.publishedAt

    if (!incomingDate || !candidateDate) {
      return { allow: true }
    }

    const msDiff = Math.abs(incomingDate.getTime() - candidateDate.getTime())
    const daysDiff = msDiff / (1000 * 60 * 60 * 24)

    if (daysDiff > context.matchPolicy.dateProximityDays) {
      return {
        allow: false,
        reason: `Date difference ${Math.round(daysDiff)}d exceeds ${context.matchPolicy.dateProximityDays}d`,
      }
    }

    return { allow: true }
  },
}

// Updates when any hash field or publishedAt differs between existing and incoming. The matching
// field is always equal (by definition), so this only detects changes in fields below the match
// level. A missing incoming date is not a change: hosts store a fallback date on insert, and
// comparing against it rewrote every item of an <updated>-only feed on every scan.
export const changeFilter: UpdateFilter = {
  name: 'change',
  shouldUpdate: (context) => {
    const hashChanged = hashMeta.some(
      // biome-ignore lint/suspicious/noDoubleEquals: Intentional: null == undefined.
      (meta) => context.existing[meta.key] != context.incoming[meta.key],
    )

    if (hashChanged) {
      return true
    }

    if (isNullish(context.incoming.publishedAt)) {
      return false
    }

    return context.existing.publishedAt?.getTime() !== context.incoming.publishedAt.getTime()
  },
}

export const prematchCandidateFilters: Array<CandidateFilter> = [dateProximityFilter]
export const classifyCandidateFilters: Array<CandidateFilter> = [dateProximityFilter]
export const updateFilters: Array<UpdateFilter> = [changeFilter]

// Apply all applicable candidate filters to a candidate list for a given source. Filters are
// applied sequentially: each filter narrows the output of the previous.
export const applyCandidateFilters = ({
  candidates,
  matchedBy,
  filters,
  incoming,
  matchPolicy,
}: ApplyCandidateFiltersInput): Array<ExistingItem> => {
  let result = candidates

  for (const filter of filters) {
    if (!filter.appliesTo.includes(matchedBy)) {
      continue
    }

    result = result.filter((candidate) => {
      const context: CandidateFilterContext = { matchedBy, incoming, candidate, matchPolicy }
      return filter.evaluate(context).allow
    })
  }

  return result
}

// Returns true when link is the item's only strong fingerprint. Link-only items always get link
// matching even on low-uniqueness channels.
export const hasLinkOnly = (item: IncomingItem | ExistingItem): boolean => {
  if (!item.linkHash) {
    return false
  }

  return !hashMeta.some((meta) => meta.isStrongHash && meta.key !== 'linkHash' && item[meta.key])
}

// True when the incoming item and a candidate share the same guid and that guid is unique across
// the feed. A shared feed-unique guid almost always means the same logical item even when volatile
// fields (title, enclosure) changed, so the caller can treat an edit as an update instead of
// inserting a duplicate. The gate lets a few shared guids through, which the caller handles.
//
// Only the guid qualifies. Link and enclosure are deliberately excluded: distinct articles
// routinely share a link (hub and section feeds), so agreeing on a link is not safe evidence of the
// same item and would merge them.
//
// Accepted residual: on a feed that passes the uniqueness gate, a guid reused across scans for a
// genuinely different article (published within the date proximity window) merges into the earlier
// item. Per-side uniqueness stats cannot see the reuse (each scan holds the guid once), and no
// cardinality check can tell the first reuse apart from an edit. Checked against every production
// family with this shape: all were retitled edits of the same article, so the merge is the desired
// outcome. Feeds that reuse guids systematically stay far below the gate and never take this path.
export const agreesOnUniqueIdentifier = (
  incoming: ItemHashes,
  candidate: ItemHashes,
  feedProfile: FeedProfile,
): boolean => {
  if (isNullish(incoming.guidHash) || incoming.guidHash !== candidate.guidHash) {
    return false
  }

  return feedProfile.guid.effective.uniquenessRate >= uniqueIdentifierThreshold
}

// True when the incoming item and a candidate agree on an enclosure, guid fragment or link that no
// other item sharing the guid has. Title is left out: a new title under a shared guid is as likely
// a new item as an edit.
export const agreesOnOwnSignal = (
  incoming: ItemHashes,
  candidate: ItemHashes,
  guidTwins: Array<ItemHashes>,
): boolean => {
  return ownSignalKeys.some((key) => {
    return (
      isPresent(incoming[key]) &&
      incoming[key] === candidate[key] &&
      guidTwins.every((twin) => twin[key] !== incoming[key])
    )
  })
}

// True when both the guid fragment and the link differ, as they do for two comments on one post.
// Under one link the guid fragment can be a revision counter, as in the BBC's `<article>#8`. An
// undated item is left alone, since it can be a product whose anchor was generated anew.
export const isFragmentSibling = (
  incoming: ItemHashes & Pick<NewItem, 'publishedAt'>,
  candidate: ItemHashes & Pick<ExistingItem, 'publishedAt'>,
): boolean => {
  if (isNullish(incoming.publishedAt) || isNullish(candidate.publishedAt)) {
    return false
  }

  const isDifferent = (key: keyof ItemHashes): boolean => {
    return isPresent(incoming[key]) && isPresent(candidate[key]) && incoming[key] !== candidate[key]
  }

  return isDifferent('guidFragmentHash') && linkKeys.some(isDifferent)
}

// True when both items carry a date and a title, and both differ. A product or a topic whose anchor
// moves with its date usually keeps its title.
export const hasOtherDateAndTitle = (
  incoming: ItemHashes & Pick<NewItem, 'publishedAt'>,
  candidate: ItemHashes & Pick<ExistingItem, 'publishedAt'>,
): boolean => {
  return (
    isPresent(incoming.publishedAt) &&
    isPresent(candidate.publishedAt) &&
    isPresent(incoming.titleHash) &&
    isPresent(candidate.titleHash) &&
    incoming.publishedAt.getTime() !== candidate.publishedAt.getTime() &&
    incoming.titleHash !== candidate.titleHash
  )
}

// In-memory filter: returns all existing items where any matchable hash matches. Does NOT apply
// gating: that's selectMatchingItem's job. Non-matchable hashes (fragments, content, summary) are
// excluded: too volatile or only used as tiebreakers. Title only checked when no strong hash
// exists: prevents title pulling in unrelated candidates that would confuse selectMatchingItem.
export const findMatchCandidates = (
  hashes: ItemHashes,
  existingItems: Array<ExistingItem>,
): Array<ExistingItem> => {
  const hasStrong = hasStrongHash(hashes)

  return existingItems.filter((existing) => {
    return hashMeta.some((meta) => {
      if (!meta.isMatchable || !hashes[meta.key]) {
        return false
      }

      if (!meta.isStrongHash && hasStrong) {
        return false
      }

      return existing[meta.key] === hashes[meta.key]
    })
  })
}

// Pre-computed matchable key metadata for index operations.
const matchableHashMeta = hashMeta
  .filter((meta) => meta.isMatchable)
  .map((meta) => ({ key: meta.key, isStrongHash: meta.isStrongHash }))

// Build an index over existing items for O(1) candidate lookups. Returns a function with the same
// semantics as findMatchCandidates but backed by a hash map instead of a linear scan.
export const buildMatchIndex = (
  items: Array<ExistingItem>,
): ((hashes: ItemHashes) => Array<ExistingItem>) => {
  const index = new Map<string, Array<ExistingItem>>()

  for (const item of items) {
    for (const { key } of matchableHashMeta) {
      const hash = item[key]

      if (!hash) {
        continue
      }

      const bucket = index.get(hash)

      if (bucket) {
        bucket.push(item)
      } else {
        index.set(hash, [item])
      }
    }
  }

  return (hashes) => {
    const hasStrong = hasStrongHash(hashes)
    const seen = new Set<ItemIdLike>()
    const result: Array<ExistingItem> = []

    for (const { key, isStrongHash } of matchableHashMeta) {
      const hash = hashes[key]

      if (!hash || (!isStrongHash && hasStrong)) {
        continue
      }

      const bucket = index.get(hash)

      if (!bucket) {
        continue
      }

      for (const item of bucket) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          result.push(item)
        }
      }
    }

    return result
  }
}

// Match strategy: GUID with enclosure/guidFragment/link disambiguation.
export const matchByGuid = (context: MatchStrategyContext): MatchStrategyResult => {
  const { incoming, candidates, filtered } = context

  if (!incoming.guidHash) {
    return { outcome: 'pass' }
  }

  const byGuid = filtered(
    'guid',
    candidates.filter((candidate) => {
      return candidate.guidHash === incoming.guidHash
    }),
  )

  if (byGuid.length === 1) {
    return { outcome: 'matched', result: { match: byGuid[0], matchedBy: 'guid' } }
  }

  if (byGuid.length > 1) {
    // Try narrowing by enclosure.
    if (incoming.enclosureHash) {
      const byEnclosure = byGuid.filter((candidate) => {
        return candidate.enclosureHash === incoming.enclosureHash
      })

      if (byEnclosure.length === 1) {
        return { outcome: 'matched', result: { match: byEnclosure[0], matchedBy: 'guid' } }
      }
    }

    // Try narrowing by guid fragment.
    if (incoming.guidFragmentHash) {
      const byGuidFragment = byGuid.filter((candidate) => {
        return candidate.guidFragmentHash === incoming.guidFragmentHash
      })

      if (byGuidFragment.length === 1) {
        return {
          outcome: 'matched',
          result: { match: byGuidFragment[0], matchedBy: 'guid' },
        }
      }
    }

    // Try narrowing by link.
    if (incoming.linkHash) {
      const byLink = byGuid.filter((candidate) => {
        return candidate.linkHash === incoming.linkHash
      })

      if (byLink.length === 1) {
        return { outcome: 'matched', result: { match: byLink[0], matchedBy: 'guid' } }
      }
    }

    return { outcome: 'ambiguous', source: 'guid', count: byGuid.length }
  }

  return { outcome: 'pass' }
}

// Match strategy: link with linkFragment disambiguation.
export const matchByLink = (context: MatchStrategyContext): MatchStrategyResult => {
  const { incoming, candidates, filtered } = context

  if (!incoming.linkHash) {
    return { outcome: 'pass' }
  }

  const byLink = filtered(
    'link',
    candidates.filter((candidate) => {
      return candidate.linkHash === incoming.linkHash
    }),
  )

  if (byLink.length === 1) {
    return { outcome: 'matched', result: { match: byLink[0], matchedBy: 'link' } }
  }

  if (byLink.length > 1) {
    if (incoming.linkFragmentHash) {
      const byFragment = byLink.filter((candidate) => {
        return candidate.linkFragmentHash === incoming.linkFragmentHash
      })

      if (byFragment.length === 1) {
        return { outcome: 'matched', result: { match: byFragment[0], matchedBy: 'link' } }
      }
    }

    return { outcome: 'ambiguous', source: 'link', count: byLink.length }
  }

  return { outcome: 'pass' }
}

// Match strategy: enclosure (no disambiguation).
export const matchByEnclosure = (context: MatchStrategyContext): MatchStrategyResult => {
  const { incoming, candidates, filtered } = context

  if (!incoming.enclosureHash) {
    return { outcome: 'pass' }
  }

  const byEnclosure = filtered(
    'enclosure',
    candidates.filter((candidate) => {
      return candidate.enclosureHash === incoming.enclosureHash
    }),
  )

  if (byEnclosure.length === 1) {
    return {
      outcome: 'matched',
      result: { match: byEnclosure[0], matchedBy: 'enclosure' },
    }
  }

  if (byEnclosure.length > 1) {
    return { outcome: 'ambiguous', source: 'enclosure', count: byEnclosure.length }
  }

  return { outcome: 'pass' }
}

// Match strategy: title (no disambiguation, no hasStrongHash guard: that stays in
// selectMatchingItem).
export const matchByTitle = (context: MatchStrategyContext): MatchStrategyResult => {
  const { incoming, candidates, filtered } = context

  if (!incoming.titleHash) {
    return { outcome: 'pass' }
  }

  const byTitle = filtered(
    'title',
    candidates.filter((candidate) => {
      return candidate.titleHash === incoming.titleHash
    }),
  )

  if (byTitle.length === 1) {
    return { outcome: 'matched', result: { match: byTitle[0], matchedBy: 'title' } }
  }

  if (byTitle.length > 1) {
    return { outcome: 'ambiguous', source: 'title', count: byTitle.length }
  }

  return { outcome: 'pass' }
}

// High-uniqueness channel: guid > link > enclosure > title.
export const highUniquenessStrategies: Array<MatchStrategy> = [
  { execute: matchByGuid },
  { execute: matchByLink },
  { execute: matchByEnclosure },
  { execute: matchByTitle, gate: ({ incoming }) => !hasStrongHash(incoming) },
]

// Low-uniqueness channel: guid > enclosure > link (if link-only) > title.
export const lowUniquenessStrategies: Array<MatchStrategy> = [
  { execute: matchByGuid },
  { execute: matchByEnclosure },
  { execute: matchByLink, gate: ({ incoming }) => hasLinkOnly(incoming) },
  { execute: matchByTitle, gate: ({ incoming }) => !hasStrongHash(incoming) },
]

export const computeMatchPolicy = (
  feedProfile: FeedProfile,
  options?: MatchPolicyOptions,
): MatchPolicy => {
  return {
    guidReliable: feedProfile.guid.effective.uniquenessRate >= uniqueIdentifierThreshold,
    linkReliable: feedProfile.link.effective.uniquenessRate >= uniqueIdentifierThreshold,
    dateProximityDays: options?.dateProximityDays ?? 7,
  }
}

export const resolveStrategies = (policy: MatchPolicy): Array<MatchStrategy> => {
  return policy.linkReliable ? highUniquenessStrategies : lowUniquenessStrategies
}

// Priority-based match selection with configurable strategy ordering. Summary/content excluded: too
// volatile for cross-scan matching. Returns undefined for ambiguous matches (>1): prefer insert
// over wrong merge.
export const selectMatchingItem = ({
  incoming,
  candidates,
  matchPolicy,
  candidateFilters,
}: SelectMatchingItemInput): MatchResult | undefined => {
  const filtered = (
    matchedBy: MatchSignal,
    candidates: Array<ExistingItem>,
  ): Array<ExistingItem> => {
    return applyCandidateFilters({
      candidates,
      matchedBy,
      filters: candidateFilters,
      incoming,
      matchPolicy,
    })
  }

  if (candidates.length === 0) {
    return
  }

  const strategies = resolveStrategies(matchPolicy)
  const context: MatchStrategyContext = { incoming, candidates, filtered }

  for (const strategy of strategies) {
    if (strategy.gate && !strategy.gate({ incoming })) {
      continue
    }

    const result = strategy.execute(context)

    if (result.outcome === 'matched') {
      return result.result
    }

    if (result.outcome === 'ambiguous') {
      return
    }
  }
}
