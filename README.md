# Feedmatch

[![codecov](https://codecov.io/gh/macieklamberski/feedmatch/branch/main/graph/badge.svg)](https://codecov.io/gh/macieklamberski/feedmatch)
[![npm version](https://img.shields.io/npm/v/feedmatch.svg)](https://www.npmjs.com/package/feedmatch)
[![license](https://img.shields.io/npm/l/feedmatch.svg)](https://github.com/macieklamberski/feedmatch/blob/main/LICENSE)

Classify and deduplicate feed items into inserts and updates.

Feedmatch figures out which feed items are new (inserts) and which ones are updates to already stored items. It does this by hashing and fingerprinting item fields, profiling the feed, and matching incoming items against existing ones using multiple strategies.

## Installation

```bash
npm install feedmatch
```

## Quick Start

```typescript
import { classifyItems } from 'feedmatch'

const { inserts, updates } = await classifyItems({
  newItems: [
    {
      guid: 'https://example.com/post/1',
      link: 'https://example.com/post/1',
      title: 'Hello World',
      content: '<p>My first post</p>',
    },
    {
      guid: 'https://example.com/post/2',
      link: 'https://example.com/post/2',
      title: 'Second Post',
    },
  ],
  existingItems: [
    {
      id: 42,
      guidHash: '08beb303...',
      linkHash: '08beb303...',
      titleHash: 'b94d27b9...',
      // ... other hash fields
      title: 'Hello World', // Optional, in the letter case the feed sent. A change to it is an update.
    },
  ],
})

// Inserts - new items not matching any existing item.
// inserts[0].item - the incoming item with computed hashes.
// inserts[0].fingerprintHash - unique fingerprint for deduplication.

// Updates - items matched to an existing item.
// updates[0].existingItemId - the ID of the matched existing item.
// updates[0].matchedBy - how it was matched: 'guid', 'link', 'enclosure', 'title',
// 'reconciled', or 'fallback'.

// The result also returns fingerprintLevel, the level used for this scan.
```

## How It Works

| Step | Name | Description |
| --- | --- | --- |
| 1 | Hash | Each incoming item's fields (guid, link, title, content, etc.) are normalized and hashed. `publishedAt` is coerced to a valid `Date` or `null`, on incoming and existing items alike, and emitted inserts/updates carry the coerced value. |
| 2 | Profile | The feed is profiled for how often each signal (guid, link, enclosure, title) is present and how many of its values are distinct. Guids and links are each trusted only when at least 95% of their values are distinct. |
| 3 | Classify enclosures | Enclosures are classified by content type, falling back to the URL's file extension when the type is missing or unrecognized: audio and video count as identity, while images and unclassifiable URLs are changeable content, excluded from the fingerprint unless they are the item's only identity. |
| 4 | Fingerprint | Hashes are combined into a single fingerprint at the appropriate level for the feed. An item with no guid, link, enclosure or title has no fingerprint and is dropped from the result. A blank URL gets no hash. A URL `matchUrlFn` answers with a blank string is hashed as if there were no `matchUrlFn`. |
| 5 | Deduplicate | Incoming items sharing a fingerprint are collapsed so duplicates within the same batch don't produce multiple inserts. |
| 6 | Screen | Match candidates must share the incoming item's fingerprint at the feed's level. When none does, a candidate agreeing on a feed-unique guid passes, so edits on a stable guid become updates. When several items of a scan share the guid, the candidate must also agree on a link, enclosure or guid fragment that only this item has. |
| 7 | Match | Each incoming item is run through a strategy chain against the screened existing items, with candidate filters to reject false positives: guid → link → enclosure → title when links are trusted, guid → enclosure → link → title otherwise. Guid matches on a trusted-guid feed are exempt from the date proximity window, so republished items with a bumped date stay updates. A match with another guid fragment and another link is rejected, as for two comments on one post, when both items carry a date and one of these holds: an incoming guid fragment is already stored, or the dates differ and no incoming item kept its title under a new guid fragment. An item that had no title and still has none kept its title. |
| 8 | Classify | Matched items become updates when any hash differs, when the title differs only in letter case from the `title` of the existing item, or when the incoming item carries a publishedAt that differs from the stored one; unmatched items become inserts. An item with several stored copies and no clear match changes nothing when one of the copies equals it. One scan updates a stored item at most once: a second item that matches it becomes an insert. |
| 9 | Reconcile | Inserts with the title, text and enclosure of an existing item are reclassified as updates when only their guid changed, handling feeds with unstable identifiers. When only the guid's fragment changed, both must also carry the same date. A link that changed only its fragment counts as unchanged. An insert with a changed link is reclassified only when neither item has a guid, or when each item's guid is its link. It then also needs content or a summary, and the same date when both sides carry one. Several stored copies that all match by link narrow to the most recent one. |
| 10 | Fallback | Optional. Remaining inserts are offered to your `fallbackMatchFn` together with nearby existing items, so you can plug in any matching logic. |

## Fallback Matching

Feedmatch compares hashes, so an item republished with a new guid, a new link and a reworded title comes out as an insert. `fallbackMatchFn` gets each such item with the existing items it could be, and returns the `id` of the one it matches, or nothing. It can be sync or async.

```typescript
const { inserts, updates } = await classifyItems({
  newItems,
  existingItems,
  fallbackMatchFn: async ({ incoming, candidates }) => {
    const stored = await loadItems(candidates.map((candidate) => candidate.id))
    const match = stored.find((item) => isSameArticle(incoming, item))

    return match?.id
  },
})
```

- Candidates are the existing items that no earlier step matched, published within `fallbackWindowDays` of the incoming item, 2 days by default. Items without `publishedAt` are left out on both sides.
- An existing item is not offered when the incoming guid or link already belongs to a different one.
- A match comes back as an update with `matchedBy: 'fallback'`. When two incoming items pick the same candidate, both stay inserts.
- When the function throws, `classifyItems` rejects. Catch inside the function to keep the insert.
- Pass recent existing items too, not only those found by a hash lookup, or the item the function is looking for will not be in the list.

## Migration

### From 2.x to 3.x

#### Node.js 22 is required

Version 3.x requires Node.js 22 or later.

#### feedcanon is no longer a peer dependency

3.x does not use feedcanon. Remove it from your dependencies if nothing else needs it.

#### `cleanUrlFn` is removed

Pass the same function as `matchUrlFn`, and use the `MatchUrlFn` type in place of `CleanUrlFn`. The rename alone does not change hashes.

```typescript
// 2.x
classifyItems({ newItems, existingItems, cleanUrlFn: removeUtmParams })

// 3.x
classifyItems({ newItems, existingItems, matchUrlFn: removeUtmParams })
```

#### `classifyItems` returns a promise

`classifyItems` is async, so the optional `fallbackMatchFn` can call a database or a service. Await the result.

```typescript
// 2.x
const { inserts, updates } = classifyItems({ newItems, existingItems })

// 3.x
const { inserts, updates } = await classifyItems({ newItems, existingItems })
```

#### `matchedBy` has a new value

An update matched by `fallbackMatchFn` has `matchedBy: 'fallback'`. A `switch` that handles every `matchedBy` value needs a case for it.

#### Stored enclosure hashes can change

3.x recognizes more file extensions when it picks the enclosure to hash. These now count as audio or video: `.aif`, `.aiff`, `.amr`, `.mid`, `.midi`, `.mka`, `.weba`, `.wma`, `.3gp`, `.flv`, `.mpeg`, `.mpg`, `.ogv` and `.wmv`. These now count as images: `.heic`, `.heif` and `.jxl`.

An item with an enclosure in one of these formats can hash differently than in 2.x, since its enclosure may now be picked first or count as media. An item matches through any one of its hashes, so this matters only when no other hash matches. To be safe, recompute the stored hashes with `computeItemHashes` after upgrading.

#### Stored GUID hashes can change once

3.x reads a GUID as a url whenever it parses as an http or https url. A GUID with an uppercase scheme, such as `HTTP://example.com/post/1`, or with no slashes after the scheme, such as `http:example.com/post/1`, was hashed as an opaque string before 3.0.2. It is now normalized like a link and hashes as `example.com/post/1`.

An item with such a GUID gets a new GUID hash once. It still matches through its link or another hash, so this matters only when no other hash matches. To be safe, recompute the stored hashes with `computeItemHashes` after upgrading.

### From 1.x to 2.x

#### ES modules only

2.x ships ES modules only. Replace `require('feedmatch')` with `import`. CommonJS code that cannot switch can use `await import('feedmatch')`, and Node.js 22.12 and later can also load it with `require()`.

#### feedcanon is a peer dependency

2.x takes feedcanon 2.x as a peer dependency, so install it next to feedmatch.

#### Tracking params are no longer stripped

1.x removed feedcanon's default tracking params, such as `utm_source`, from links and enclosure URLs before hashing them. 2.x hashes the URLs as they are. To keep the stripping, pass a function that removes them as `cleanUrlFn`. [urlpurifier](https://github.com/macieklamberski/urlpurifier)'s `stripTrackingParams` has that shape: `cleanUrlFn: stripTrackingParams`.

#### Stored hashes can change

Hashes computed by 1.x can differ from the ones 2.x computes for the same item:

- A link or enclosure URL with tracking params, unless your function strips the same ones.
- A title that is not in Unicode NFC, since 2.x normalizes it first.
- An item with several enclosures, since 2.x picks a media enclosure over an image and leaves decorative images out.

An item matches through any one of its hashes, so a changed hash matters only when no other hash matches. To be safe, recompute the stored hashes with `computeItemHashes` after upgrading.
