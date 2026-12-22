import {
  audioExtensions,
  type ComposedUrlHooks,
  collapseWhitespace,
  composeUrlHooks,
  endsWithAnyOf,
  imageExtensions,
  isHttpUrl,
  isPresent,
  isString,
  isThenable,
  type NormalizeOptions,
  type Nullish,
  normalizeUrl,
  type RepairUrlFn,
  startsWithAnyOf,
  stripUrlIgnorableChars,
  t,
  trimString,
  videoExtensions,
} from 'trousse'
import locales from './locales.json' with { type: 'json' }
import type { Enclosure, MatchUrlFn } from './types.js'

const normalizeOptions: NormalizeOptions = {
  stripScheme: true,
  stripAuthentication: true,
  stripWww: true,
  stripTrailingSlash: true,
  stripFragment: true,
  sortQueryParams: true,
  stripEmptyQuery: true,
  normalizeEncoding: true,
  normalizeUnicode: true,
}

// Same as normalizeOptions but keeps fragments. Used for fragment hashes where the fragment is the
// sole differentiator between items (e.g. haveibeenpwned.com/PwnedWebsites#Earth2 vs #LimeVPN).
const normalizeWithFragmentOptions: NormalizeOptions = {
  ...normalizeOptions,
  stripFragment: false,
}

const keepUrl: RepairUrlFn = (url) => url

// A matchUrlFn written without types can answer anything. Read as a blank url, a wrong answer would
// drop items without a trace. composeUrlHooks throws for a promise itself.
const requireString = (matchUrlFn: MatchUrlFn): MatchUrlFn => {
  return (url) => {
    const answer = matchUrlFn(url)

    if (!isString(answer) && !isThenable(answer)) {
      throw new TypeError(t(locales.errors.matchUrlFnNotString, { type: typeof answer }))
    }

    return answer
  }
}

// Repair stays off: without a repairUrlFn trousse runs its own, which changes the hashes callers
// have stored. No call passes a baseUrl either, since joining a relative link changes its hash.
export const composeMatchHooks = (matchUrlFn?: MatchUrlFn): ComposedUrlHooks => {
  if (!matchUrlFn) {
    return composeUrlHooks({ repairUrlFn: keepUrl })
  }

  return composeUrlHooks({ matchUrlFn: requireString(matchUrlFn), repairUrlFn: keepUrl })
}

// Blank as composeUrlHooks reads it: empty, whitespace only or control characters only.
const isBlankUrl = (url: string): boolean => {
  return !trimString(url) || !stripUrlIgnorableChars(url)
}

// A blank url, as read or as answered by matchUrlFn, has no normalized form. Hashed, it would give
// every item with a blank url the same hash.
const normalizeMatchedUrl = (
  url: string,
  hooks: ComposedUrlHooks,
  options: NormalizeOptions,
): string | undefined => {
  const trimmed = trimString(url)

  if (!trimmed) {
    return
  }

  const matchedUrl = hooks.matchUrl(trimmed)

  if (isBlankUrl(matchedUrl)) {
    return
  }

  return normalizeUrl(matchedUrl, options)
}

type NormalizeWithHooksFn<TValue> = (
  value: Nullish<TValue>,
  hooks: ComposedUrlHooks,
) => string | undefined

type NormalizeForHashingFn<TValue> = (
  value: Nullish<TValue>,
  matchUrlFn?: MatchUrlFn,
) => string | undefined

// The exported form of a normalizer: takes the caller's matchUrlFn and composes the hooks itself.
const withMatchUrlFn = <TValue>(
  normalizeFn: NormalizeWithHooksFn<TValue>,
): NormalizeForHashingFn<TValue> => {
  return (value, matchUrlFn) => {
    return normalizeFn(value, composeMatchHooks(matchUrlFn))
  }
}

// Normalize link for hashing to prevent duplicates from URL variations like http vs https, trailing
// slashes, www prefix, UTM params, etc.
export const normalizeLink = (
  link: Nullish<string>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  if (!link) {
    return
  }

  return normalizeMatchedUrl(link, hooks, normalizeOptions)
}

export const normalizeLinkForHashing: NormalizeForHashingFn<string> = withMatchUrlFn(normalizeLink)

// Normalize link preserving fragment for disambiguation. Applies same normalization as
// normalizeLinkForHashing but keeps the fragment intact.
export const normalizeLinkWithFragment = (
  link: Nullish<string>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  if (!link) {
    return
  }

  return normalizeMatchedUrl(link, hooks, normalizeWithFragmentOptions)
}

export const normalizeLinkWithFragmentForHashing: NormalizeForHashingFn<string> =
  withMatchUrlFn(normalizeLinkWithFragment)

// Normalize link fragment for hashing. Only returns a value when link contains '#': without a
// fragment, normalization produces the same string as linkHash, making a separate hash wasteful.
export const normalizeLinkFragment = (
  link: Nullish<string>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  if (!link?.includes('#')) {
    return
  }

  return normalizeLinkWithFragment(link, hooks)
}

export const normalizeLinkFragmentForHashing: NormalizeForHashingFn<string> =
  withMatchUrlFn(normalizeLinkFragment)

// Normalize GUID for hashing. 70% of GUIDs are URLs: normalize those the same way as links. Non-URL
// GUIDs are opaque strings, just trimmed.
export const normalizeGuid = (
  guid: Nullish<string>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  if (!guid) {
    return
  }

  const trimmed = trimString(guid)

  if (!trimmed) {
    return
  }

  // biome-ignore lint/plugin/noUrlHookBypass: The scheme check sorts a guid into a url or an opaque id, and the guid hash depends on it.
  if (isHttpUrl(trimmed)) {
    return normalizeLink(trimmed, hooks) ?? trimmed
  }

  return trimmed
}

export const normalizeGuidForHashing: NormalizeForHashingFn<string> = withMatchUrlFn(normalizeGuid)

// Normalize GUID fragment for hashing. Only returns a value when GUID is a URL containing '#'.
// Non-URL GUIDs don't strip fragments during normalization, so the fragment is already part of
// guidHash.
export const normalizeGuidFragment = (
  guid: Nullish<string>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  if (!guid) {
    return
  }

  const trimmed = guid.trim()

  // biome-ignore lint/plugin/noUrlHookBypass: The fragment gate reads the raw guid, and routing it through the hooks changes the guid fragment hash.
  if (!isHttpUrl(trimmed)) {
    return
  }

  if (!trimmed.includes('#')) {
    return
  }

  return normalizeLinkWithFragment(guid, hooks)
}

export const normalizeGuidFragmentForHashing: NormalizeForHashingFn<string> =
  withMatchUrlFn(normalizeGuidFragment)

// MIME type prefixes that mark an enclosure as real audio/video media.
const mediaTypePrefixes = ['audio/', 'video/']

// MIME type prefixes that mark it as a decorative image.
const imageTypePrefixes = ['image/']

// Splits a URL at the start of its query string or fragment.
const urlPathEndRegex = /[?#]/

// File extensions that mark an enclosure URL as an image. A declared audio or video type is
// distrusted when the URL clearly points at an image file.
const imageSuffixes = imageExtensions.map((extension) => `.${extension}`)

// File extensions that mark an enclosure URL as audio or video media.
const mediaSuffixes = [...audioExtensions, ...videoExtensions].map((extension) => `.${extension}`)

// Whether a single enclosure is real audio/video media. A recognized MIME type decides (audio/* or
// video/* is media, image/* is not); a missing or unrecognized type (podcast CDNs commonly serve
// audio as application/octet-stream) falls through to the URL file extension; no type and no
// recognized extension means not media.
const isMedia = (enclosure: Enclosure): boolean => {
  if (!enclosure.url || isBlankUrl(enclosure.url)) {
    return false
  }

  const path = enclosure.url.split(urlPathEndRegex)[0]
  const type = enclosure.type?.trim()

  if (type) {
    if (startsWithAnyOf(type, mediaTypePrefixes)) {
      // An audio/video type on a URL that clearly points at an image file is contradictory; do not
      // count the enclosure as media on a bad signal.
      return !endsWithAnyOf(path, imageSuffixes)
    }

    if (startsWithAnyOf(type, imageTypePrefixes)) {
      return false
    }
  }

  return endsWithAnyOf(path, mediaSuffixes)
}

// Select the preferred enclosure: the first with isDefault and a URL, else the first audio/video
// one, else the first with a URL. Preferring media keeps an image listed before the real
// audio/video (common in media:content groups) from becoming the enclosure hash and classification
// target of the item.
export const selectEnclosure = (enclosures: Nullish<Array<Enclosure>>): Enclosure | undefined => {
  if (!enclosures?.length) {
    return
  }

  // Feeds and parsers produce sparse enclosure arrays; drop the holes so the selection callbacks
  // don't dereference null entries.
  const presentEnclosures = enclosures.filter(isPresent)
  const namedEnclosures = presentEnclosures.filter(({ url }) => url && !isBlankUrl(url))

  return (
    namedEnclosures.find((enclosure) => enclosure.isDefault) ??
    namedEnclosures.find((enclosure) => isMedia(enclosure)) ??
    namedEnclosures[0]
  )
}

// How we treat enclosures:
// - Default: the enclosure is changeable content, not identity. A swapped image is an update, not a
//   new item.
// - It counts as identity only when it is clearly real media (audio or video). For those
//   (podcasts), the file is the item.
export const isMediaEnclosure = (enclosures: Nullish<Array<Enclosure>>): boolean => {
  const enclosure = selectEnclosure(enclosures)

  return isPresent(enclosure) && isMedia(enclosure)
}

// Select preferred enclosure (isDefault first, then first with URL) and normalize for hashing.
// Keeps non-tracking query params (identity can live there).
// TODO: Improve stability by normalizing+sorting all enclosure URLs instead of picking one. Current
// approach changes hash if feed reorders enclosures or toggles isDefault between scans, causing
// false duplicates over time.
export const normalizeEnclosure = (
  enclosures: Nullish<Array<Enclosure>>,
  hooks: ComposedUrlHooks,
): string | undefined => {
  const url = selectEnclosure(enclosures)?.url

  if (!url) {
    return
  }

  return normalizeMatchedUrl(url, hooks, normalizeOptions)
}

export const normalizeEnclosureForHashing: NormalizeForHashingFn<Array<Enclosure>> =
  withMatchUrlFn(normalizeEnclosure)

// Collapse whitespace and lowercase for text-based hashing (title). Lowercasing keeps title
// matching tolerant to casing drift in feeds without guids/links. NFC keeps visually identical
// titles with different codepoint sequences (precomposed é vs e + combining acute) from hashing
// differently.
export const normalizeTextForHashing = (text: Nullish<string>): string | undefined => {
  return collapseWhitespace(text)?.normalize('NFC').toLowerCase()
}

// Normalize HTML content for hashing (summary, content). Keeps letter case and tags: these hashes
// drive change detection, and a publisher's fix can be a case-only edit inside an attribute (a
// wrongly-cased image URL that 404s on a case-sensitive server). Lowercasing made such fixes
// hash-identical, so the corrected content was never written to the existing item.
export const normalizeHtmlForHashing = (html: Nullish<string>): string | undefined => {
  return collapseWhitespace(html)
}
