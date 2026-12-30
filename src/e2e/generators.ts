import * as fc from 'fast-check'
import { composeQuery } from 'trousse'
import type { NewItem } from '../types.js'

type Shape<T> = (number: number) => T | undefined

const composeShapes = <T>(rows: Array<[weight: number, shape: Shape<T>]>) => {
  return fc.oneof(...rows.map(([weight, shape]) => ({ weight, arbitrary: fc.constant(shape) })))
}

const guid = composeShapes<string>([
  [40, (number) => `tag:example.com,2026:${number}`],
  [29, (number) => `https://example.com/posts/${number}`],
  [13, (number) => `https://example.com/${composeQuery({ p: number })}`],
  [10, () => undefined],
  [9, (number) => `https://example.com/thread#comment-${number}`],
  // Comments n and n + 6 are on one post. Its weight is above its share, since one rule rests on
  // it.
  [9, (number) => `https://example.com/${composeQuery({ p: number % 6 })}#comment-${number}`],
  [3, (number) => `HTTPS://Example.com/posts/${number}`],
])

const link = composeShapes<string>([
  [20, (number) => `https://www.example.com/posts/${number}/`],
  [20, (number) => `https://example.com/${composeQuery({ p: number })}`],
  [20, (number) => `https://example.com/posts/${number}#comments`],
  [15, (number) => `https://example.com/posts/${number}`],
  [12, (number) => `http://example.com/posts/${number}`],
  [5, (number) => `https://example.com/thread#comment-${number}`],
  [5, (number) => `https://example.com/posts/${number % 6}#comment-${number}`],
  [3, (number) => `https://example.com/posts/${number}?utm_source=rss`],
  [3, () => 'https://example.com/'],
  [3, () => undefined],
])

const title = composeShapes<string>([
  [94, (number) => `Post ${number}`],
  [3, () => 'Comment'],
  [3, () => undefined],
])

const summary = composeShapes<string>([
  [74, (number) => `Summary of post ${number}`],
  [26, () => undefined],
])

const content = composeShapes<string>([
  [53, (number) => `<p>Body of post ${number}</p>`],
  [47, () => undefined],
])

const enclosures = composeShapes<NonNullable<NewItem['enclosures']>>([
  [85, () => undefined],
  [8, (number) => [{ url: `https://example.com/files/${number}.jpg`, type: 'image/jpeg' }]],
  [7, (number) => [{ url: `https://example.com/files/${number}.mp3`, type: 'audio/mpeg' }]],
  [3, (number) => [{ url: `https://example.com/files/${number}` }]],
  [
    3,
    (number) => [
      { url: 'https://example.com/files/cover.jpg' },
      { url: `https://example.com/files/${number}.mp4` },
    ],
  ],
])

const publishedAt = composeShapes<Date>([
  [88, (number) => new Date(Date.UTC(2026, 0, number))],
  [9, () => undefined],
  [3, () => new Date(Date.UTC(2026, 0, 1))],
])

// A feed writes a field the same way in every item. The weights are roughly the shares of feeds
// with that shape in a sample of real ones. A rarer shape is raised to 3 so that short runs draw it
// too.
const shapes = { guid, link, title, summary, content, enclosures, publishedAt }
const style = fc.record(shapes)
const fields = fc.constantFrom(...(Object.keys(shapes) as Array<keyof typeof shapes>))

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
    // A field this item lacks, whatever the rest of the feed has.
    missing: fc.oneof(
      { weight: 49, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: fields },
    ),
  })
}

type Row = Record<keyof Style, number> & { missing?: keyof Style }

const composeFeed = (style: Style, rows: Array<Row>): Array<NewItem> => {
  return rows.map((row) => {
    const item: NewItem = {
      guid: style.guid(row.guid),
      link: style.link(row.link),
      title: style.title(row.title),
      summary: style.summary(row.summary),
      content: style.content(row.content),
      enclosures: style.enclosures(row.enclosures),
      publishedAt: style.publishedAt(row.publishedAt),
    }

    return row.missing ? { ...item, [row.missing]: undefined } : item
  })
}

// Few numbers for many items, so guids, links and titles often repeat.
const shortRows = fc.array(composeNumbers(fc.nat(4)), { minLength: 1, maxLength: 5 })

// Each item has two numbers of its own per field, so a second long feed is an edited copy.
const longFeedRows = fc.tuple(
  ...Array.from({ length: 55 }, (_, index) => composeNumbers(fc.constantFrom(index, index + 55))),
)

const guidPairs = fc.array(
  fc.record({ source: fc.nat(), target: fc.nat(), isLinkShared: fc.boolean() }),
  { minLength: 1, maxLength: 2 },
)

// One or two pairs share a guid. Among 40 or more items guids still count as unique.
const longRows = fc
  .tuple(longFeedRows, fc.integer({ min: 6, max: 55 }), guidPairs)
  .map(([items, length, pairs]) => {
    const rows = items.slice(0, length)

    for (const { source, target, isLinkShared } of pairs) {
      const { guid, link } = rows[source % length]
      const twin = rows[target % length]

      rows[target % length] = { ...twin, guid, link: isLinkShared ? link : twin.link }
    }

    return rows
  })

const rows = fc.oneof(shortRows, longRows)

export const feed = fc.tuple(style, rows).map(([style, rows]) => composeFeed(style, rows))

const editedInStyle = fc.tuple(style, rows, rows).map(([style, first, second]) => {
  return [composeFeed(style, first), composeFeed(style, second)]
})

// Items that share guid, link and title can be stored as one, and a tie between them goes to the
// first. So their order can change the result.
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

const ownFields = ['guid', 'link', 'publishedAt'] as const

// Twelve items that each hold one number in every field, so no two are one item.
const ownFeed = style
  .map((style) => {
    const rows = Array.from({ length: 12 }, (_, index): Row => {
      return {
        guid: index,
        link: index,
        title: index,
        summary: index,
        content: index,
        enclosures: index,
        publishedAt: index + 1,
      }
    })

    return composeFeed(style, rows)
  })
  .filter((items) => {
    return ownFields.every((field) => {
      const values = items.flatMap((item) => item[field]?.valueOf() ?? [])

      return new Set(values).size === items.length
    })
  })

// Posts of another section, enough for the guids of the feed to count as unique.
const others = fc.constantFrom(0, 40).map((length) => {
  return Array.from({ length }, (_, index): NewItem => {
    return {
      guid: `tag:example.org,2026:${index}`,
      link: `https://example.org/${index}`,
      title: `Other post ${index}`,
    }
  })
})

const splitFields = ['link', 'title', 'content', 'enclosures'] as const
const lostFields = fc.subarray([...splitFields])

const dropFields = (item: NewItem, fields: Array<(typeof splitFields)[number]>): NewItem => {
  return { ...item, ...Object.fromEntries(fields.map((field) => [field, undefined])) }
}

// A stored episode comes back as two items with its guid, each with a part of its fields. Both can
// match the stored one.
const splitFeed = fc
  .tuple(ownFeed, others, lostFields, lostFields)
  .map(([[first], others, lostByOne, lostByOther]) => {
    const episode: NewItem = {
      ...first,
      enclosures: [{ url: 'https://example.com/files/episode.mp3', type: 'audio/mpeg' }],
    }
    const parts = [dropFields(episode, lostByOne), dropFields(episode, lostByOther)]

    return [
      [episode, ...others],
      [...parts, ...others],
    ]
  })

// Two feeds in one style, often an edited copy. A feed in another style is a site that moved.
export const editedFeed = fc.oneof(
  { weight: 7, arbitrary: editedInStyle },
  { weight: 1, arbitrary: fc.tuple(feed, feed) },
  { weight: 2, arbitrary: splitFeed },
)

// The first item stays, while others leave and new ones arrive.
export const renewedFeed = ownFeed.chain(([kept, ...others]) => {
  return fc.tuple(fc.subarray(others), fc.subarray(others)).map(([before, after]) => {
    return [
      [kept, ...before],
      [kept, ...after],
    ]
  })
})
