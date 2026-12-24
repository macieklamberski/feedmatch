import {
  normalizeEnclosureForHashing,
  normalizeGuidForHashing,
  normalizeGuidFragmentForHashing,
  normalizeHtmlForHashing,
  normalizeLinkForHashing,
  normalizeLinkFragmentForHashing,
  normalizeTextForHashing,
} from './normalize.js'
import type {
  FingerprintLevel,
  FingerprintMeta,
  HashKey,
  HashMeta,
  ItemHashes,
  MatchSignal,
} from './types.js'

// Minimum number of content hash fields (title, content, summary, enclosure) that must be non-null
// on both sides and match for reconciliation to accept a merge. Items with fewer matching fields
// are too sparse to safely merge (e.g. two items with only the same generic title like
// "Newsletter").
export const minReconciliationFields = 2

// Minimum feed-wide uniqueness rate for a signal to be trusted as an item identifier. Below the
// gate the feed reuses the signal, so agreement proves nothing; at or above it, two items sharing
// the signal are almost always the same logical item. Gates link and guid reliability in
// computeMatchPolicy (match strategy order, the date proximity exemption) and the guid agreement
// bypass in the level filter.
export const uniqueIdentifierThreshold = 0.95

export const fingerprintLevels = [
  'guid',
  'guidFragment',
  'link',
  'linkFragment',
  'enclosure',
  'title',
] as const

// Single source of truth for hash key metadata. Order determines fingerprintMeta derivation order.
export const hashMeta = [
  {
    key: 'guidHash',
    tag: 'g',
    weight: 32,
    isStrongHash: true,
    isMatchable: true,
    isContent: false,
    normalizeFn: (item, matchUrlFn) => normalizeGuidForHashing(item.guid, matchUrlFn),
    level: 'guid',
  },
  {
    key: 'guidFragmentHash',
    tag: 'gf',
    weight: 0,
    isStrongHash: false,
    isMatchable: false,
    isContent: false,
    normalizeFn: (item, matchUrlFn) => normalizeGuidFragmentForHashing(item.guid, matchUrlFn),
    level: 'guidFragment',
  },
  {
    key: 'linkHash',
    tag: 'l',
    weight: 8,
    isStrongHash: true,
    isMatchable: true,
    isContent: false,
    normalizeFn: (item, matchUrlFn) => normalizeLinkForHashing(item.link, matchUrlFn),
    level: 'link',
  },
  {
    key: 'linkFragmentHash',
    tag: 'lf',
    weight: 0,
    isStrongHash: false,
    isMatchable: false,
    isContent: false,
    normalizeFn: (item, matchUrlFn) => normalizeLinkFragmentForHashing(item.link, matchUrlFn),
    level: 'linkFragment',
  },
  {
    key: 'enclosureHash',
    tag: 'e',
    weight: 16,
    isStrongHash: true,
    isMatchable: true,
    isContent: true,
    normalizeFn: (item, matchUrlFn) => normalizeEnclosureForHashing(item.enclosures, matchUrlFn),
    level: 'enclosure',
  },
  {
    key: 'titleHash',
    tag: 't',
    weight: 4,
    isStrongHash: false,
    isMatchable: true,
    isContent: true,
    normalizeFn: (item) => normalizeTextForHashing(item.title),
    level: 'title',
  },
  {
    key: 'contentHash',
    tag: 'c',
    weight: 2,
    isStrongHash: false,
    isMatchable: false,
    isContent: true,
    normalizeFn: (item) => normalizeHtmlForHashing(item.content),
  },
  {
    key: 'summaryHash',
    tag: 's',
    weight: 1,
    isStrongHash: false,
    isMatchable: false,
    isContent: true,
    normalizeFn: (item) => normalizeHtmlForHashing(item.summary),
  },
] as const satisfies ReadonlyArray<HashMeta>

// A single hashMeta entry, and the subset that participates in matching.
export type HashMetaEntry = (typeof hashMeta)[number]
export type HashMetaMatchableEntry = Extract<HashMetaEntry, { isMatchable: true }>
type HashMetaFingerprintEntry = Extract<HashMetaEntry, { level: FingerprintLevel }>

const isFingerprintEntry = (meta: HashMetaEntry): meta is HashMetaFingerprintEntry => {
  return 'level' in meta
}

const isMatchableEntry = (meta: HashMetaEntry): meta is HashMetaMatchableEntry => {
  return meta.isMatchable
}

// Derived from hashMeta: entries with level form the fingerprint level metadata.
export const fingerprintMeta: Array<FingerprintMeta> = hashMeta
  .filter(isFingerprintEntry)
  .map((meta) => {
    return { level: meta.level, key: meta.key, tag: meta.tag }
  })

// All hash keys derived from hashMeta.
export const hashKeys: Array<HashKey> = hashMeta.map((meta) => meta.key)

// Signal-to-hash-key mapping for the matchable signals.
export const signalHashKeys: Array<[MatchSignal, keyof ItemHashes]> = hashMeta
  .filter(isMatchableEntry)
  .map((meta) => [meta.level, meta.key])

// Pre-computed fingerprint prefix arrays per level (avoids findIndex + slice per call).
export const fingerprintPrefixByLevel = new Map(
  fingerprintMeta.map((entry, index) => [entry.level, fingerprintMeta.slice(0, index + 1)]),
)
