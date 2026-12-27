import * as fc from 'fast-check'
import type { NewItem } from '../types.js'

const composeItem = (
  numbers: fc.Arbitrary<number>,
  requiredKeys: Array<'guid' | 'link' | 'title'>,
): fc.Arbitrary<NewItem> => {
  return fc.record(
    {
      guid: numbers.map((number) => `https://example.com/posts/${number}`),
      link: numbers.map((number) => `https://example.com/posts/${number}`),
      title: numbers.map((number) => `Post ${number}`),
      content: numbers.map((number) => `<p>Body of post ${number}</p>`),
      enclosures: fc.tuple(numbers, fc.constantFrom('jpg', 'mp3')).map(([number, extension]) => {
        return [{ url: `https://example.com/files/${number}.${extension}` }]
      }),
      publishedAt: fc.integer({ min: 1, max: 28 }).map((day) => new Date(Date.UTC(2026, 0, day))),
    },
    { requiredKeys },
  )
}

// Few values for many items, so guids, links and titles often repeat.
const shortFeed = fc.array(composeItem(fc.nat(4), []), { minLength: 1, maxLength: 5 })

// Each item has two values of its own per field, so another draw of the feed is an edited copy.
const longFeedItems = fc.tuple(
  ...Array.from({ length: 55 }, (_, index) => {
    return composeItem(fc.constantFrom(index, index + 55), ['guid', 'link', 'title'])
  }),
)

const guidPairs = fc.array(
  fc.record({ source: fc.nat(29), target: fc.nat(29), isLinkShared: fc.boolean() }),
  { minLength: 1, maxLength: 2 },
)

// One or two pairs share a guid among 30 or more items, so guids still count as unique.
const longFeed = fc
  .tuple(longFeedItems, fc.integer({ min: 30, max: 55 }), guidPairs)
  .map(([items, length, pairs]) => {
    const feed = items.slice(0, length)

    for (const { source, target, isLinkShared } of pairs) {
      const { guid, link } = feed[source]

      feed[target] = { ...feed[target], guid, link: isLinkShared ? link : feed[target].link }
    }

    return feed
  })

export const feed = fc.oneof(shortFeed, longFeed)
