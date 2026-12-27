import {
  audioExtensions,
  collapseWhitespace,
  composeUrlHooks,
  endsWithAnyOf,
  imageExtensions,
  isPresent,
  type NormalizeOptions,
  type Nullish,
  normalizeUrl,
  startsWithAnyOf,
  trimString,
  videoExtensions,
} from 'trousse'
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

// Repair stays off, since a repaired spelling changes the hashes callers have stored. No baseUrl is
// passed either, since joining a relative link changes its hash.
const normalizeMatchedUrl = (
  url: Nullish<string>,
  matchUrlFn: MatchUrlFn | undefined,
  options: NormalizeOptions,
): string | undefined => {
  const hooks = composeUrlHooks({ matchUrlFn })
  const matchedUrl = hooks.unrepaired.matchUrl(trimString(url))

  // Hashed, a blank url would give every item that has one the same hash.
  if (!matchedUrl) {
    return
  }

  return normalizeUrl(matchedUrl, options)
}

// Normalize link for hashing to prevent duplicates from URL variations like http vs https, trailing
// slashes, www prefix, UTM params, etc.
export const normalizeLinkForHashing = (
  link: Nullish<string>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  return normalizeMatchedUrl(link, matchUrlFn, normalizeOptions)
}

// Normalize link preserving fragment for disambiguation. Applies same normalization as
// normalizeLinkForHashing but keeps the fragment intact.
export const normalizeLinkWithFragmentForHashing = (
  link: Nullish<string>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  return normalizeMatchedUrl(link, matchUrlFn, normalizeWithFragmentOptions)
}

// Normalize link fragment for hashing. Only returns a value when link contains '#': without a
// fragment, normalization produces the same string as linkHash, making a separate hash wasteful.
export const normalizeLinkFragmentForHashing = (
  link: Nullish<string>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  if (!link?.includes('#')) {
    return
  }

  return normalizeLinkWithFragmentForHashing(link, matchUrlFn)
}

// A guid that is no absolute http(s) url, such as `tag:example.com,2026:1`, is an opaque id.
const isUrlGuid = (guid: string): boolean => {
  return composeUrlHooks().unrepaired.resolveUrl(guid) !== undefined
}

// Normalize GUID for hashing. 70% of GUIDs are URLs: normalize those the same way as links. Non-URL
// GUIDs are opaque strings, just trimmed.
export const normalizeGuidForHashing = (
  guid: Nullish<string>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  const trimmed = trimString(guid)

  if (!trimmed) {
    return
  }

  if (isUrlGuid(trimmed)) {
    return normalizeLinkForHashing(trimmed, matchUrlFn)
  }

  return trimmed
}

// Normalize GUID fragment for hashing. Only returns a value when GUID is a URL containing '#'.
// Non-URL GUIDs don't strip fragments during normalization, so the fragment is already part of
// guidHash.
export const normalizeGuidFragmentForHashing = (
  guid: Nullish<string>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  const trimmed = trimString(guid)

  if (!trimmed || !isUrlGuid(trimmed)) {
    return
  }

  return normalizeLinkFragmentForHashing(trimmed, matchUrlFn)
}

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
  if (!enclosure.url) {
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
  const defaultEnclosure = presentEnclosures.find(
    (enclosure) => enclosure.isDefault && enclosure.url,
  )

  return (
    defaultEnclosure ??
    presentEnclosures.find((enclosure) => isMedia(enclosure)) ??
    presentEnclosures.find((enclosure) => enclosure.url)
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
export const normalizeEnclosureForHashing = (
  enclosures: Nullish<Array<Enclosure>>,
  matchUrlFn?: MatchUrlFn,
): string | undefined => {
  return normalizeMatchedUrl(selectEnclosure(enclosures)?.url, matchUrlFn, normalizeOptions)
}

// NFC keeps visually identical titles with different codepoint sequences (precomposed é vs e +
// combining acute) from reading as different.
const normalizeText = (text: Nullish<string>): string | undefined => {
  return collapseWhitespace(text)?.normalize('NFC')
}

// Collapse whitespace and lowercase for text-based hashing (title). Lowercasing keeps title
// matching tolerant to casing drift in feeds without guids/links.
export const normalizeTextForHashing = (text: Nullish<string>): string | undefined => {
  return normalizeText(text)?.toLowerCase()
}

// True when two texts hash the same through normalizeTextForHashing but differ in letter case.
export const isCaseOnlyChange = (existing: Nullish<string>, incoming: Nullish<string>): boolean => {
  const existingText = normalizeText(existing)
  const incomingText = normalizeText(incoming)

  return (
    existingText !== incomingText && existingText?.toLowerCase() === incomingText?.toLowerCase()
  )
}

// Normalize HTML content for hashing (summary, content). Keeps letter case and tags: these hashes
// drive change detection, and a publisher's fix can be a case-only edit inside an attribute (a
// wrongly-cased image URL that 404s on a case-sensitive server). Lowercasing made such fixes
// hash-identical, so the corrected content was never written to the existing item.
export const normalizeHtmlForHashing = (html: Nullish<string>): string | undefined => {
  return collapseWhitespace(html)
}
