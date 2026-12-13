export {
  buildFingerprints,
  classifyItems,
  composeIncomingItems as computeAllHashes,
  deduplicateItemsByFingerprint,
} from '../classifier.js'
export { fingerprintLevels, fingerprintMeta } from '../constants.js'
export {
  buildFingerprint,
  computeItemHashes,
  isMediaEnclosure,
  normalizeEnclosureForHashing,
  normalizeGuidForHashing,
  normalizeGuidFragmentForHashing,
  normalizeHtmlForHashing,
  normalizeLinkForHashing,
  normalizeLinkFragmentForHashing,
  normalizeTextForHashing,
  resolveFingerprintLevel,
  selectEnclosure,
} from '../hashes.js'
export type {
  ClassifyItemsInput,
  ClassifyItemsResult,
  Enclosure,
  ExistingItem,
  FallbackMatchContext,
  FallbackMatchFn,
  FingerprintedItem,
  FingerprintLevel,
  IncomingItem,
  InsertAction,
  ItemHashes,
  ItemIdLike,
  MatchedBy,
  MatchUrlFn,
  NewItem,
  UpdateAction,
} from '../types.js'
