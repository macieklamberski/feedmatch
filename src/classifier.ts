import { coerceDate, isNullish, isNumber, isPresent, isValidDate, type Nullish } from 'trousse'
import { hashMeta, minReconciliationFields } from './constants.js'
import {
  buildFingerprint,
  computeItemHashes,
  generateHash,
  resolveFingerprintLevel,
} from './hashes.js'
import {
  agreesOnOwnSignal,
  agreesOnUniqueIdentifier,
  buildMatchIndex,
  changeFilter,
  classifyCandidateFilters,
  computeFeedProfile,
  computeMatchPolicy,
  isFragmentSibling,
  prematchCandidateFilters,
  selectMatchingItem,
  updateFilters,
} from './matching.js'
import { isMediaEnclosure } from './normalize.js'
import type {
  ClassifyItemsInput,
  ClassifyItemsResult,
  Enclosure,
  ExistingItem,
  FallbackMatchFn,
  FingerprintedItem,
  FingerprintLevel,
  IncomingItem,
  InsertAction,
  ItemHashes,
  ItemIdLike,
  MatchResult,
  MatchUrlFn,
  NewItem,
  ReconcileInsertsResult,
  UnmatchedItem,
  UpdateAction,
} from './types.js'

const contentHashKeys = hashMeta.filter((meta) => meta.isContent).map((meta) => meta.key)
const bodyHashKeys: Array<keyof ItemHashes> = ['contentHash', 'summaryHash']

// Find an existing item where guid or link differs but all content fields match (title, content,
// summary, enclosure).
//
// Two cases:
// 1. GUID changed, link matches (non-null) → merge, update the guid.
// 2. Both GUIDs null, link differs → merge, update the link.
//
// publishedAt must agree only for case 2 and the domain migration below, where the text is the only
// evidence. A shared link with byte-identical text is the same post whatever the date says, and
// some feeds stamp every item with the render time.
export const findReconciliationCandidate = (
  incoming: IncomingItem,
  existing: ExistingItem,
): MatchResult | undefined => {
  let matchingFields = 0
  let hasBodyHash = false

  for (const key of contentHashKeys) {
    if (incoming[key] !== existing[key]) {
      return
    }

    if (isPresent(incoming[key])) {
      matchingFields++

      if (bodyHashKeys.includes(key)) {
        hasBodyHash = true
      }
    }
  }

  if (matchingFields < minReconciliationFields) {
    return
  }

  const isGuidMatch = incoming.guidHash === existing.guidHash
  const isLinkMatch = incoming.linkHash === existing.linkHash

  // Case 1: GUID differs, link is the same.
  if (!isGuidMatch && isLinkMatch && isPresent(incoming.linkHash)) {
    return { match: existing, matchedBy: 'link' }
  }

  // A side without a date has nothing to compare.
  if (
    isPresent(incoming.publishedAt) &&
    isPresent(existing.publishedAt) &&
    incoming.publishedAt.getTime() !== existing.publishedAt.getTime()
  ) {
    return
  }

  // Case 2: No GUID on either side, link differs but all content fields and publishedAt are the
  // same. Requires at least one body hash (contentHash or summaryHash) to prevent false merges on
  // weak evidence.
  if (isNullish(incoming.guidHash) && isNullish(existing.guidHash) && !isLinkMatch && hasBodyHash) {
    return { match: existing, matchedBy: 'reconciled' }
  }

  // Domain migration. Both GUID and link changed but guid == link on each side (common blog pattern
  // where the post URL serves as both). All content fields and publishedAt already verified above.
  if (
    !isGuidMatch &&
    !isLinkMatch &&
    hasBodyHash &&
    incoming.guidHash === incoming.linkHash &&
    existing.guidHash === existing.linkHash
  ) {
    return { match: existing, matchedBy: 'reconciled' }
  }
}

const identityKeys = ['guidHash', 'linkHash'] as const

type IdentityHashes = Record<(typeof identityKeys)[number], Set<string | null>>

// The guid and link hashes the existing items hold, read once for all candidates.
export const collectIdentityHashes = (existingItems: Array<ExistingItem>): IdentityHashes => {
  return {
    guidHash: new Set(existingItems.map((existing) => existing.guidHash)),
    linkHash: new Set(existingItems.map((existing) => existing.linkHash)),
  }
}

// Check if any changed identity field (guid or link) already belongs to a different existing item.
// For example, the guid points to item A but the link points to item B, so it's unclear which item
// this really is.
export const hasAmbiguousIdentity = (
  incoming: IncomingItem,
  candidate: ExistingItem,
  identityHashes: IdentityHashes,
): boolean => {
  return identityKeys.some((key) => {
    const value = incoming[key]

    return isPresent(value) && value !== candidate[key] && identityHashes[key].has(value)
  })
}

type ReconciliationCandidate = { existing: ExistingItem; result: MatchResult }

// Rows that all share the incoming link and its content are copies of one post, left behind by
// scans that could not reconcile them, so the most recent one takes the merge. Without a link in
// common the text is all that separates two posts, and those candidates are left to phase 2.
const narrowToLatestCopy = (
  candidates: Array<ReconciliationCandidate>,
): Array<ReconciliationCandidate> => {
  if (candidates.length < 2 || candidates.some(({ result }) => result.matchedBy !== 'link')) {
    return candidates
  }

  let latest = candidates[0]

  for (const candidate of candidates.slice(1)) {
    if (isLaterCopy(candidate.existing, latest.existing)) {
      latest = candidate
    }
  }

  return [latest]
}

// Copies of one post can share a date when only the guid rotates, so the id breaks the tie. Ids
// grow with insertion, which makes the higher one the newer copy.
const isLaterCopy = (candidate: ExistingItem, latest: ExistingItem): boolean => {
  const time = candidate.publishedAt?.getTime() ?? Number.NEGATIVE_INFINITY
  const latestTime = latest.publishedAt?.getTime() ?? Number.NEGATIVE_INFINITY

  if (time !== latestTime) {
    return time > latestTime
  }

  if (isNumber(candidate.id) && isNumber(latest.id)) {
    return candidate.id > latest.id
  }

  return String(candidate.id) > String(latest.id)
}

// Reclassify inserts that are identical to an existing item except for guid or link. Handles feeds
// with unstable identifiers that the fingerprint system cannot match. Treats ambiguous matches
// (multiple candidates for one insert, or multiple inserts targeting the same existing item) as
// non-matches.
export const reconcileInserts = <T extends NewItem>(
  inserts: Array<InsertAction<T>>,
  existingItems: Array<ExistingItem>,
  claimedExistingIds: Set<ItemIdLike>,
): ReconcileInsertsResult<T> => {
  const identityHashes = collectIdentityHashes(existingItems)

  // Phase 1: collect all eligible candidates for each insert.
  const candidatesByInsert = new Map<number, Array<ReconciliationCandidate>>()

  for (let i = 0; i < inserts.length; i++) {
    const candidates: Array<ReconciliationCandidate> = []

    for (const existing of existingItems) {
      if (claimedExistingIds.has(existing.id)) {
        continue
      }

      const result = findReconciliationCandidate(inserts[i].item, existing)

      if (!result) {
        continue
      }

      if (hasAmbiguousIdentity(inserts[i].item, existing, identityHashes)) {
        continue
      }

      candidates.push({ existing, result })
    }

    candidatesByInsert.set(i, narrowToLatestCopy(candidates))
  }

  // Phase 2: resolve. Only reconcile when both insert and target are uniquely determined (exactly 1
  // candidate, no competing inserts).
  const insertsByTarget = new Map<ItemIdLike, Array<number>>()

  for (const [insertIndex, candidates] of candidatesByInsert) {
    if (candidates.length === 1) {
      const targetId = candidates[0].existing.id
      const list = insertsByTarget.get(targetId) ?? []
      list.push(insertIndex)
      insertsByTarget.set(targetId, list)
    }
  }

  const reconciledInserts: Array<InsertAction<T>> = []
  const reconciledUpdates: Array<UpdateAction<T>> = []

  for (let i = 0; i < inserts.length; i++) {
    const candidates = candidatesByInsert.get(i) ?? []

    if (candidates.length !== 1) {
      reconciledInserts.push(inserts[i])
      continue
    }

    const { result } = candidates[0]
    const competingInserts = insertsByTarget.get(result.match.id) ?? []

    if (competingInserts.length > 1) {
      reconciledInserts.push(inserts[i])
      continue
    }

    reconciledUpdates.push({
      item: inserts[i].item,
      fingerprintHash: inserts[i].fingerprintHash,
      existingItemId: result.match.id,
      matchedBy: result.matchedBy,
    })
  }

  return { reconciledInserts, reconciledUpdates }
}

// How we treat enclosures:
// - Default: the enclosure is changeable content, not identity. A swapped image is an update, not a
//   new item. This is what fixes the duplicates.
// - It stays part of identity only when it is clearly real media (audio or video; see
//   isMediaEnclosure), or when guid, link, and title are all absent and the enclosure is the only
//   thing identifying the item.
//
// Exclusion returns a copy with enclosureHash nulled so identity fingerprints and matching ignore
// the enclosure. The original item keeps the real hash for change detection, payloads, and
// reconciliation. Items whose raw enclosures are unavailable are kept as-is (the caller has not
// opted in).
export const excludeEnclosureFromIdentity = <
  T extends ItemHashes & { enclosures?: Nullish<Array<Enclosure>> },
>(
  item: T,
): T => {
  if (isNullish(item.enclosureHash) || isNullish(item.enclosures)) {
    return item
  }

  if (isMediaEnclosure(item.enclosures)) {
    return item
  }

  if (isNullish(item.guidHash) && isNullish(item.linkHash) && isNullish(item.titleHash)) {
    return item
  }

  return { ...item, enclosureHash: null }
}

// When the candidate has raw enclosures, its enclosure exclusion is decided from their type, like
// for incoming items. When it has none (older stored rows), reuse the decision made for the
// incoming item, so both sides of the comparison agree.
export const excludeCandidateEnclosure = (
  candidate: ExistingItem,
  isIncomingExcluded: boolean,
): ExistingItem => {
  if (isPresent(candidate.enclosures)) {
    return excludeEnclosureFromIdentity(candidate)
  }

  if (!isIncomingExcluded || isNullish(candidate.enclosureHash)) {
    return candidate
  }

  if (
    isNullish(candidate.guidHash) &&
    isNullish(candidate.linkHash) &&
    isNullish(candidate.titleHash)
  ) {
    return candidate
  }

  return { ...candidate, enclosureHash: null }
}

type MatchFallbackInsertsContext<T extends NewItem> = {
  inserts: Array<InsertAction<T>>
  existingItems: Array<ExistingItem>
  claimedExistingIds: Set<ItemIdLike>
  fallbackMatchFn: FallbackMatchFn<T>
  fallbackWindowDays: number
}

type MatchFallbackInsertsResult<T extends NewItem> = {
  fallbackInserts: Array<InsertAction<T>>
  fallbackUpdates: Array<UpdateAction<T>>
}

// Offer each remaining insert to fallbackMatchFn along with the unclaimed existing items published
// within the window. Items without publishedAt are skipped on both sides. Same one-to-one rule as
// reconcileInserts.
export const matchFallbackInserts = async <T extends NewItem>(
  context: MatchFallbackInsertsContext<T>,
): Promise<MatchFallbackInsertsResult<T>> => {
  const windowMs = context.fallbackWindowDays * 24 * 60 * 60 * 1000
  const identityHashes = collectIdentityHashes(context.existingItems)

  const findFallbackMatch = async (insert: InsertAction<T>): Promise<ItemIdLike | undefined> => {
    const incomingTime = insert.item.publishedAt?.getTime()

    if (isNullish(incomingTime)) {
      return
    }

    const candidates = context.existingItems.filter((existing) => {
      const existingTime = existing.publishedAt?.getTime()

      if (isNullish(existingTime) || context.claimedExistingIds.has(existing.id)) {
        return false
      }

      // Negated so that a NaN window or date excludes the item.
      if (!(Math.abs(incomingTime - existingTime) <= windowMs)) {
        return false
      }

      return !hasAmbiguousIdentity(insert.item, existing, identityHashes)
    })

    if (candidates.length === 0) {
      return
    }

    const matchedId = await context.fallbackMatchFn({ incoming: insert.item, candidates })

    if (isNullish(matchedId)) {
      return
    }

    // A numeric id often comes back as a string, so ids are compared as strings. An id outside the
    // offered candidates would bypass the guards above.
    const matched = candidates.find((candidate) => String(candidate.id) === String(matchedId))

    return matched?.id
  }

  const matchedIds = await Promise.all(context.inserts.map(findFallbackMatch))
  const insertCountByTarget = new Map<ItemIdLike, number>()

  for (const matchedId of matchedIds) {
    if (isPresent(matchedId)) {
      insertCountByTarget.set(matchedId, (insertCountByTarget.get(matchedId) ?? 0) + 1)
    }
  }

  const fallbackInserts: Array<InsertAction<T>> = []
  const fallbackUpdates: Array<UpdateAction<T>> = []

  for (let i = 0; i < context.inserts.length; i++) {
    const matchedId = matchedIds[i]

    if (isNullish(matchedId) || insertCountByTarget.get(matchedId) !== 1) {
      fallbackInserts.push(context.inserts[i])
      continue
    }

    fallbackUpdates.push({
      item: context.inserts[i].item,
      fingerprintHash: context.inserts[i].fingerprintHash,
      existingItemId: matchedId,
      matchedBy: 'fallback',
    })
  }

  return { fallbackInserts, fallbackUpdates }
}

// Score an item by how many hash slots are populated, weighted by signal strength.
export const scoreItem = (hashes: ItemHashes): number => {
  let score = 0

  for (const { key, weight } of hashMeta) {
    if (hashes[key]) {
      score += weight
    }
  }

  return score
}

export const composeIncomingItems = <T extends NewItem>(
  items: Array<T>,
  matchUrlFn?: MatchUrlFn,
): Array<IncomingItem<T>> => {
  return items.map((item) => {
    const hashes = computeItemHashes(item, matchUrlFn)

    // publishedAt is typed Date, but feeds and parsers deliver date strings and Invalid Dates, and
    // downstream comparisons call .getTime() directly. Coerce a real value to a valid Date or null
    // so those comparisons are stable; leave a nullish date alone to keep the item's shape.
    if (isNullish(item.publishedAt)) {
      return { ...item, ...hashes }
    }

    return { ...item, ...hashes, publishedAt: coerceDate(item.publishedAt) ?? null }
  })
}

// Build fingerprints for all hashed items at a given level. The fingerprint is computed from the
// identity view (enclosure excluded), but the stored item keeps its real hashes so payloads and
// change detection stay untouched. Items that produce no fingerprint (no hashes in prefix) are
// dropped.
export const buildFingerprints = <T extends NewItem>(
  items: Array<IncomingItem<T>>,
  level: FingerprintLevel,
): Array<FingerprintedItem<T>> => {
  const result: Array<FingerprintedItem<T>> = []

  for (const item of items) {
    const fingerprint = buildFingerprint(excludeEnclosureFromIdentity(item), level)

    if (fingerprint) {
      result.push({ ...item, fingerprint })
    }
  }

  return result
}

export const deduplicateItemsByFingerprint = <T extends NewItem>(
  items: Array<FingerprintedItem<T>>,
): Array<FingerprintedItem<T>> => {
  const bestByFingerprint = new Map<string, FingerprintedItem<T>>()

  for (const item of items) {
    const existing = bestByFingerprint.get(item.fingerprint)

    if (!existing || scoreItem(item) > scoreItem(existing)) {
      bestByFingerprint.set(item.fingerprint, item)
    }
  }

  return [...bestByFingerprint.values()]
}

// Classify new items against existing items into inserts/updates. Uses level-based fingerprinting
// with auto-computed level when not provided.
export const classifyItems = async <T extends NewItem>(
  input: ClassifyItemsInput<T>,
): Promise<ClassifyItemsResult<T>> => {
  const { newItems, fingerprintLevel: inputLevel, matchUrlFn, dateProximityDays } = input

  // Coerce existing publishedAt the same way as incoming (see composeIncomingItems): comparisons
  // call .getTime() on both sides, so both must be a valid Date or absent for change detection and
  // reconciliation to be stable. Absent and already-valid dates skip the copy (the common case).
  const existingItems = input.existingItems.map((item) => {
    if (isNullish(item.publishedAt) || isValidDate(item.publishedAt)) {
      return item
    }

    return { ...item, publishedAt: coerceDate(item.publishedAt) }
  })

  const incomingItems = composeIncomingItems(newItems, matchUrlFn)

  // Compute profile early: used for both pre-match exclusion and final classification. Uses raw
  // (not deduped) incoming hashes; duplicates lower uniqueness slightly, which is conservative
  // (fewer link matches).
  const feedProfile = computeFeedProfile(existingItems, incomingItems)
  const matchPolicy = computeMatchPolicy(feedProfile, { dateProximityDays })

  // Some sites generate every anchor anew on each build. A new fragment names another item only on a
  // feed that still has a stored one.
  const storedFragments = new Set(existingItems.map((item) => item.guidFragmentHash))
  const hasStableFragments = incomingItems.some((item) => {
    return isPresent(item.guidFragmentHash) && storedFragments.has(item.guidFragmentHash)
  })

  // Pre-match: find existing items that are true updates and exclude them from the level collision
  // set. A match is "strong enough" when it's by guid, enclosure, or title: those are unambiguously
  // the same item. A link match is only trusted when the max-level fingerprints agree (true
  // duplicate); a bare link match with different titles could be hub onset and must stay in the
  // collision set so the level can detect it.
  const findCandidates = buildMatchIndex(existingItems)
  const matchedExistingIds = new Set<ItemIdLike>()

  for (const incomingItem of incomingItems) {
    const identityIncoming = excludeEnclosureFromIdentity(incomingItem)
    const isIncomingExcluded = identityIncoming !== incomingItem
    const candidates = findCandidates(identityIncoming)
    const result = selectMatchingItem({
      incoming: identityIncoming,
      candidates,
      matchPolicy,
      candidateFilters: prematchCandidateFilters,
    })

    if (!result || (hasStableFragments && isFragmentSibling(incomingItem, result.match))) {
      continue
    }

    if (result.matchedBy !== 'link') {
      matchedExistingIds.add(result.match.id)
      continue
    }

    // Link match: only exclude when max-level fingerprints agree (true duplicate).
    const incomingMaxKey = buildFingerprint(identityIncoming, 'title')
    const existingMaxKey = buildFingerprint(
      excludeCandidateEnclosure(result.match, isIncomingExcluded),
      'title',
    )

    if (incomingMaxKey === existingMaxKey) {
      matchedExistingIds.add(result.match.id)
    }
  }

  const unmatchedExistingItems = existingItems.filter((item) => {
    return !matchedExistingIds.has(item.id)
  })

  // Dedup by max-level fingerprint so identity-equivalent items (literal duplicates, or same item
  // with slightly different hash coverage) don't cause false downgrades. Items with no level
  // identity are skipped. Level resolution sees the identity view, so a feed with excluded
  // enclosures cannot be pinned to the enclosure level by a decorative image.
  const seenKeys = new Set<string>()
  const levelHashes = [...incomingItems, ...unmatchedExistingItems]
    .map((item) => excludeEnclosureFromIdentity(item))
    .filter((item) => {
      const maxKey = buildFingerprint(item, 'title')

      if (!maxKey) {
        return false
      }

      if (seenKeys.has(maxKey)) {
        return false
      }

      seenKeys.add(maxKey)

      return true
    })

  // Resolve fingerprint level: validate/downgrade if provided, compute from data otherwise.
  const resolvedLevel = resolveFingerprintLevel(levelHashes, inputLevel)

  // Build fingerprinted items at the resolved level.
  const fingerprintedItems = buildFingerprints(incomingItems, resolvedLevel)
  const deduplicatedItems = deduplicateItemsByFingerprint(fingerprintedItems)
  const itemsByGuid = new Map<string, Array<FingerprintedItem<T>>>()

  for (const item of deduplicatedItems) {
    if (isNullish(item.guidHash)) {
      continue
    }

    const guidItems = itemsByGuid.get(item.guidHash)

    if (guidItems) {
      guidItems.push(item)
    } else {
      itemsByGuid.set(item.guidHash, [item])
    }
  }

  // Classify against existing items.
  const inserts: Array<InsertAction<T>> = []
  const updates: Array<UpdateAction<T>> = []
  const claimedExistingIds = new Set<ItemIdLike>()
  const unmatchedItems: Array<UnmatchedItem<T>> = []

  const applyMatch = (
    { item, fingerprintHash }: InsertAction<T>,
    { match, matchedBy }: MatchResult,
  ): void => {
    claimedExistingIds.add(match.id)

    const shouldUpdate = updateFilters.every((filter) => {
      return filter.shouldUpdate({ existing: match, incoming: item, matchedBy })
    })

    if (shouldUpdate) {
      updates.push({ item, fingerprintHash, existingItemId: match.id, matchedBy })
    }
  }

  for (const fingerprintedItem of deduplicatedItems) {
    const { fingerprint, ...rest } = fingerprintedItem
    const item = rest as IncomingItem<T>
    // Matching and fingerprint comparisons run on the identity view; the original item (real
    // hashes) feeds change detection and the payloads.
    const identityItem = excludeEnclosureFromIdentity(item)
    const isIncomingExcluded = identityItem !== item
    const fingerprintHash = generateHash(fingerprint)
    const candidates = findCandidates(identityItem)

    // Reject candidates whose fingerprint differs from the incoming item. This prevents matching
    // (and merging) items that the levels consider distinct.
    let levelFilteredCandidates = candidates.filter((candidate) => {
      const identityCandidate = excludeCandidateEnclosure(candidate, isIncomingExcluded)

      return buildFingerprint(identityCandidate, resolvedLevel) === fingerprint
    })

    // An edited title or rotated enclosure on a stable guid is the same item, not a new one. When
    // other items of the scan share the guid, the candidate can be a stored copy of one that left
    // the feed, so it also has to agree on a signal only this item has.
    if (levelFilteredCandidates.length === 0) {
      const guidTwins = (itemsByGuid.get(item.guidHash ?? '') ?? []).filter((twin) => {
        return twin.fingerprint !== fingerprint
      })

      levelFilteredCandidates = candidates.filter((candidate) => {
        return (
          agreesOnUniqueIdentifier(item, candidate, feedProfile) &&
          (guidTwins.length === 0 || agreesOnOwnSignal(identityItem, candidate, guidTwins))
        )
      })
    }

    const result = selectMatchingItem({
      incoming: identityItem,
      candidates: levelFilteredCandidates,
      matchPolicy,
      candidateFilters: classifyCandidateFilters,
    })

    // Two items can match one stored item on different fields. A second update would overwrite the
    // first, and the lost item would be inserted a scan late.
    if (
      !result ||
      claimedExistingIds.has(result.match.id) ||
      (hasStableFragments && isFragmentSibling(item, result.match))
    ) {
      // Several stored copies are no clear match, but one equal to the item means it is stored,
      // unless this scan overwrites that copy.
      const storedCopy = levelFilteredCandidates.find((existing) => {
        return (
          !changeFilter.shouldUpdate({ existing, incoming: item, matchedBy: 'guid' }) &&
          !updates.some((update) => update.existingItemId === existing.id)
        )
      })

      if (storedCopy) {
        claimedExistingIds.add(storedCopy.id)
        continue
      }

      unmatchedItems.push({ item, fingerprintHash, candidates: levelFilteredCandidates })
      continue
    }

    applyMatch({ item, fingerprintHash }, result)
  }

  // Without the stored items this scan already matched, one clear match can remain. It needs the
  // same full fingerprint, since it can also be a stored item that left the feed. Without a title,
  // a new item can't be told from an edited one.
  for (const { item, fingerprintHash, candidates } of unmatchedItems) {
    const result = selectMatchingItem({
      incoming: excludeEnclosureFromIdentity(item),
      candidates: candidates.filter((candidate) => !claimedExistingIds.has(candidate.id)),
      matchPolicy,
      candidateFilters: classifyCandidateFilters,
    })

    if (
      result &&
      isPresent(item.titleHash) &&
      buildFingerprint(item, 'title') === buildFingerprint(result.match, 'title')
    ) {
      applyMatch({ item, fingerprintHash }, result)
      continue
    }

    inserts.push({ item, fingerprintHash })
  }

  // Reconciliation: reclassify inserts that match existing items by content.
  const { reconciledInserts, reconciledUpdates } = reconcileInserts(
    inserts,
    existingItems,
    claimedExistingIds,
  )

  if (!input.fallbackMatchFn) {
    return {
      inserts: reconciledInserts,
      updates: [...updates, ...reconciledUpdates],
      fingerprintLevel: resolvedLevel,
    }
  }

  for (const update of reconciledUpdates) {
    claimedExistingIds.add(update.existingItemId)
  }

  const { fallbackInserts, fallbackUpdates } = await matchFallbackInserts({
    inserts: reconciledInserts,
    existingItems,
    claimedExistingIds,
    fallbackMatchFn: input.fallbackMatchFn,
    fallbackWindowDays: input.fallbackWindowDays ?? 2,
  })

  return {
    inserts: fallbackInserts,
    updates: [...updates, ...reconciledUpdates, ...fallbackUpdates],
    fingerprintLevel: resolvedLevel,
  }
}
