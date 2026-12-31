import { createHash } from 'node:crypto'
import { type Nullish, setKey, t } from 'trousse'
import { fingerprintMeta, fingerprintPrefixByLevel, hashMeta } from './constants.js'
import locales from './locales.json' with { type: 'json' }
import type { FingerprintLevel, ItemHashes, MatchUrlFn, NewItem } from './types.js'

export {
  isMediaEnclosure,
  normalizeEnclosureForHashing,
  normalizeGuidForHashing,
  normalizeGuidFragmentForHashing,
  normalizeHtmlForHashing,
  normalizeLinkForHashing,
  normalizeLinkFragmentForHashing,
  normalizeLinkWithFragmentForHashing,
  normalizeTextForHashing,
  selectEnclosure,
} from './normalize.js'

export const generateHash = (...values: Array<Nullish<string>>): string => {
  return createHash('sha256').update(values.join('\0')).digest('hex').slice(0, 32)
}

export const hasStrongHash = (hashes: ItemHashes): boolean => {
  return hashMeta.some((meta) => meta.isStrongHash && hashes[meta.key])
}

// Build a tagged fingerprint using the level prefix up to and including the given level. Returns
// undefined when no hashes exist in the prefix.
export const buildFingerprint = (
  hashes: ItemHashes,
  level: FingerprintLevel,
): string | undefined => {
  const prefix = fingerprintPrefixByLevel.get(level) ?? []

  if (!prefix.some((entry) => hashes[entry.key])) {
    return
  }

  return prefix.map((entry) => `${entry.tag}:${hashes[entry.key] ?? ''}`).join('|')
}

// Compute the optimal fingerprint level for a set of item hashes. Finds the strongest level where
// buildFingerprint produces zero collisions and full coverage (every identifiable item produces a
// fingerprint). When a currentLevel is provided and is valid it is returned unchanged; if it
// collides or loses coverage, only weaker levels are considered (fast downgrade, never upgrades).
export const resolveFingerprintLevel = (
  allItemHashes: Array<ItemHashes>,
  currentLevel?: FingerprintLevel,
): FingerprintLevel => {
  const startIndex = currentLevel
    ? fingerprintMeta.findIndex((entry) => entry.level === currentLevel)
    : 0

  if (startIndex === -1) {
    throw new Error(t(locales.errors.invalidFingerprintLevel, { level: String(currentLevel) }))
  }

  const identifiableItems = allItemHashes.filter((hashes) => {
    return fingerprintMeta.some((entry) => hashes[entry.key])
  })

  if (identifiableItems.length === 0) {
    return currentLevel ?? 'title'
  }

  // The fingerprints grow by one hash per level. Building each level anew through buildFingerprint
  // is several times slower.
  const fingerprints = identifiableItems.map(() => '')

  for (const [levelIndex, { key, level, tag }] of fingerprintMeta.entries()) {
    const distinct = new Set<string>()

    for (const [itemIndex, hashes] of identifiableItems.entries()) {
      if (hashes[key]) {
        fingerprints[itemIndex] += `|${tag}:${hashes[key]}`
      }

      if (fingerprints[itemIndex]) {
        distinct.add(fingerprints[itemIndex])
      }
    }

    // Valid level: no collisions AND full coverage of identifiable items.
    if (levelIndex >= startIndex && distinct.size === identifiableItems.length) {
      return level
    }
  }

  // Even title collides: return weakest possible level.
  return 'title'
}

// Compute all available hashes for a feed item. Returns null for fields that cannot be computed
// (absent or empty source data).
export const computeItemHashes = <TItem extends NewItem>(
  item: TItem,
  matchUrlFn?: MatchUrlFn,
): ItemHashes => {
  const hashes: ItemHashes = {
    guidHash: null,
    guidFragmentHash: null,
    linkHash: null,
    linkFragmentHash: null,
    enclosureHash: null,
    titleHash: null,
    summaryHash: null,
    contentHash: null,
  }

  for (const meta of hashMeta) {
    const normalized = meta.normalizeFn(item, matchUrlFn)

    if (normalized) {
      setKey(hashes, meta.key, generateHash(normalized))
    }
  }

  return hashes
}
