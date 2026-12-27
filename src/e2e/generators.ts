import * as fc from 'fast-check'
import { composeQuery } from 'trousse'
import type { NewItem } from '../types.js'

type Shape<T> = (number: number) => T | undefined

const composeShapes = <T>(rows: Array<[weight: number, shape: Shape<T>]>) => {
  return fc.oneof(...rows.map(([weight, shape]) => ({ weight, arbitrary: fc.constant(shape) })))
}

const guid = composeShapes<string>([
  [40, (number) => `tag:example.com,2026:${number}`],
  [30, (number) => `https://example.com/posts/${number}`],
  [15, (number) => `https://example.com/${composeQuery({ p: number })}`],
  [10, () => undefined],
  [5, (number) => `https://example.com/thread#comment-${number}`],
  [3, (number) => `HTTPS://Example.com/posts/${number}`],
])

const link = composeShapes<string>([
  [50, (number) => `https://example.com/posts/${number}`],
  [25, (number) => `https://www.example.com/posts/${number}/`],
  [15, (number) => `http://example.com/posts/${number}`],
  [10, (number) => `https://example.com/thread#comment-${number}`],
  [3, (number) => `https://example.com/posts/${number}?utm_source=rss`],
  [3, () => 'https://example.com/'],
  [3, () => undefined],
])

const title = composeShapes<string>([
  [85, (number) => `Post ${number}`],
  [10, () => 'Comment'],
  [5, () => undefined],
])

const summary = composeShapes<string>([
  [70, (number) => `Summary of post ${number}`],
  [25, () => undefined],
  [3, () => ' '],
])

const content = composeShapes<string>([
  [50, (number) => `<p>Body of post ${number}</p>`],
  [50, () => undefined],
])

const enclosures = composeShapes<NonNullable<NewItem['enclosures']>>([
  [75, () => undefined],
  [10, (number) => [{ url: `https://example.com/files/${number}.jpg`, type: 'image/jpeg' }]],
  [10, (number) => [{ url: `https://example.com/files/${number}.mp3`, type: 'audio/mpeg' }]],
  [
    5,
    (number) => [
      { url: 'https://example.com/files/cover.jpg' },
      { url: `https://example.com/files/${number}.mp4` },
    ],
  ],
])

const publishedAt = composeShapes<Date>([
  [85, (number) => new Date(Date.UTC(2026, 0, number))],
  [10, () => undefined],
  [5, () => new Date(Date.UTC(2026, 0, 1))],
])

// A feed writes a field the same way in every item. The weights follow the shares of these shapes
// in a sample of real feeds, with a rare shape raised to 3 so that short runs draw it too.
const style = fc.record({ guid, link, title, summary, content, enclosures, publishedAt })

type Style = typeof style extends fc.Arbitrary<infer T> ? T : never

const composeNumbers = (numbers: fc.Arbitrary<number>) => {
  return fc.record({
    guid: numbers,
    link: numbers,
    title: numbers,
    summary: numbers,
    content: numbers,
    enclosures: numbers,
    publishedAt: fc.integer({ min: 1, max: 28 }),
  })
}

type Numbers = Record<keyof Style, number>

const composeFeed = (style: Style, rows: Array<Numbers>): Array<NewItem> => {
  return rows.map((row) => {
    return {
      guid: style.guid(row.guid),
      link: style.link(row.link),
      title: style.title(row.title),
      summary: style.summary(row.summary),
      content: style.content(row.content),
      enclosures: style.enclosures(row.enclosures),
      publishedAt: style.publishedAt(row.publishedAt),
    }
  })
}

// Few numbers for many items, so guids, links and titles often repeat.
const shortRows = fc.array(composeNumbers(fc.nat(4)), { minLength: 1, maxLength: 5 })

// Each item has two numbers of its own per field, so another draw of the feed is an edited copy.
const longFeedRows = fc.tuple(
  ...Array.from({ length: 55 }, (_, index) => composeNumbers(fc.constantFrom(index, index + 55))),
)

const guidPairs = fc.array(
  fc.record({ source: fc.nat(29), target: fc.nat(29), isLinkShared: fc.boolean() }),
  { minLength: 1, maxLength: 2 },
)

// One or two pairs share a guid among 30 or more items, so guids still count as unique.
const longRows = fc
  .tuple(longFeedRows, fc.integer({ min: 30, max: 55 }), guidPairs)
  .map(([items, length, pairs]) => {
    const rows = items.slice(0, length)

    for (const { source, target, isLinkShared } of pairs) {
      const { guid, link } = rows[source]

      rows[target] = { ...rows[target], guid, link: isLinkShared ? link : rows[target].link }
    }

    return rows
  })

const rows = fc.oneof(shortRows, longRows)

export const feed = fc.tuple(style, rows).map(([style, rows]) => composeFeed(style, rows))

const editedInStyle = fc.tuple(style, rows, rows).map(([style, first, second]) => {
  return [composeFeed(style, first), composeFeed(style, second)]
})

// A feed and a later copy of it. A copy in another style is a site that moved.
export const editedFeed = fc.oneof(
  { weight: 9, arbitrary: editedInStyle },
  { weight: 1, arbitrary: fc.tuple(feed, feed) },
)

// Items that share guid, link and title are stored as one, with the text of the item that comes
// first and the date the next match is measured from. So their order changes the result.
const distinctFeed = feed.filter((items) => {
  const keys = items.map((item) => JSON.stringify([item.guid, item.link, item.title]))

  return new Set(keys).size === items.length
})

export const shuffledFeed = distinctFeed.chain((items) => {
  const shuffled = fc.shuffledSubarray(items, { minLength: items.length })

  return fc.tuple(fc.constant(items), shuffled)
})

export const shortenedFeed = distinctFeed.chain((items) => {
  return fc.tuple(fc.constant(items), fc.subarray(items))
})
