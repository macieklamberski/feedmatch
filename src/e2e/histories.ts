import * as fc from 'fast-check'
import { composeQuery, isPresent } from 'trousse'
import type { NewItem } from '../types.js'

type Version = {
  number: number
  scan: number
  edits: Record<Edited, number>
}

type Edited = 'title' | 'content' | 'link' | 'publishedAt'
type Shape<T> = (version: Version) => T | undefined

const composeShapes = <T>(rows: Array<[weight: number, shape: Shape<T>]>) => {
  return fc.oneof(...rows.map(([weight, shape]) => ({ weight, arbitrary: fc.constant(shape) })))
}

const composeUrl = ({ edits }: Version, path: string): string => {
  return `https://example.com${edits.link ? `/moved-${edits.link}` : ''}${path}`
}

const countEdits = ({ edits }: Version): number => {
  return edits.title + edits.content + edits.link + edits.publishedAt
}

const opaqueGuid: Shape<string> = ({ number }) => `tag:example.com,2026:${number}`
const postGuid: Shape<string> = ({ number }) => `https://example.com/posts/${number}`
const queryGuid: Shape<string> = ({ number }) =>
  `https://example.com/${composeQuery({ p: number })}`
const commentGuid: Shape<string> = ({ number }) => {
  return `https://example.com/${composeQuery({ p: number % 2 })}#comment-${number}`
}

const newGuid: Shape<string> = ({ number, scan }) => `tag:example.com,2026:${number}-${scan}`

const postLink: Shape<string> = (version) => composeUrl(version, `/posts/${version.number}`)
const queryLink: Shape<string> = (version) => {
  return composeUrl(version, `/${composeQuery({ p: version.number })}`)
}
const commentLink: Shape<string> = (version) => {
  return composeUrl(version, `/posts/${version.number % 2}#comment-${version.number}`)
}

const newAnchorLink: Shape<string> = ({ number, scan }) => {
  return `https://example.com/posts/${number}#scan-${scan}`
}

const ownTitle: Shape<string> = ({ number, edits }) => `Post ${number} v${edits.title}`

// Each edit moves the date past the seven days feedmatch allows by default.
const ownDate: Shape<Date> = ({ number, edits }) => {
  return new Date(Date.UTC(2026, 0, 1 + number + edits.publishedAt * 9))
}

const composeFile = (name: string, type: string): NewItem['enclosures'] => {
  return [{ url: `https://example.com/files/${name}`, type }]
}

// A signed url, so the file has a new address on each scan.
const newTokenFile: Shape<NewItem['enclosures']> = ({ number, scan }) => {
  return composeFile(`${number}.mp3${composeQuery({ token: scan })}`, 'audio/mpeg')
}

const newImage: Shape<NewItem['enclosures']> = ({ number, scan }) => {
  return composeFile(`${number}-${scan}.jpg`, 'image/jpeg')
}

const shapes = {
  guid: composeShapes<string>([
    [30, opaqueGuid],
    [20, postGuid],
    [10, queryGuid],
    [12, commentGuid],
    [10, () => undefined],
    [6, () => 'https://example.com/thread'],
    // An anchor that counts edits, then an anchor and a guid made anew on each scan.
    [6, (version) => `https://example.com/posts/${version.number}#${100 + countEdits(version)}`],
    [6, ({ number, scan }) => `https://example.com/posts/${number}#scan-${scan}`],
    [6, newGuid],
  ]),
  link: composeShapes<string>([
    [40, postLink],
    [15, queryLink],
    [10, commentLink],
    [8, () => undefined],
    [8, () => 'https://example.com/'],
    [6, (version) => composeUrl(version, `/posts/${version.number}#${100 + countEdits(version)}`)],
    [5, newAnchorLink],
  ]),
  title: composeShapes<string>([
    [80, ownTitle],
    [12, () => 'Comment'],
    [8, () => undefined],
  ]),
  enclosures: composeShapes<NewItem['enclosures']>([
    [70, () => undefined],
    [10, ({ number }) => composeFile(`${number}.mp3`, 'audio/mpeg')],
    [8, ({ number }) => composeFile(`${number}.jpg`, 'image/jpeg')],
    [8, newTokenFile],
    [6, newImage],
    [4, () => composeFile('show.mp3', 'audio/mpeg')],
  ]),
  publishedAt: composeShapes<Date>([
    [75, ownDate],
    [18, () => undefined],
    [7, () => new Date(Date.UTC(2026, 0, 4))],
  ]),
}

const style = fc.record(shapes)

type Style = typeof style extends fc.Arbitrary<infer T> ? T : never

// Which article an item is, and how its feed writes it.
type Article = { number: number; style: Style }
export type ArticleItem = NewItem & { article: Article }

const articleCount = 7
const number = fc.nat(articleCount - 1)
const editedFields: Array<Edited> = ['title', 'content', 'link', 'publishedAt']

const step = fc.record({
  isPresent: fc.array(fc.boolean(), { minLength: articleCount, maxLength: articleCount }),
  edits: fc.array(fc.record({ number, field: fc.constantFrom(...editedFields) }), { maxLength: 3 }),
  dropped: fc.option(
    fc.record({ number, field: fc.constantFrom('link' as const, 'enclosures' as const) }),
    { nil: undefined, freq: 2 },
  ),
  order: fc.constantFrom('oldest', 'newest', 'mixed'),
})

const paddingStyle: Style = {
  guid: opaqueGuid,
  link: postLink,
  title: ownTitle,
  enclosures: () => undefined,
  publishedAt: ownDate,
}

type Step = typeof step extends fc.Arbitrary<infer T> ? T : never

type History = {
  // One style per article. Most feeds write every item the same way.
  styles: Array<Style>
  steps: Array<Step>
  // Items that never change. Beside them, guids and links count as unique in most feeds.
  paddingCount: number
}

const composeItem = (style: Style, version: Version): ArticleItem => {
  return {
    article: { number: version.number, style },
    guid: style.guid(version),
    link: style.link(version),
    title: style.title(version),
    content: `Body of post ${version.number} v${version.edits.content}`,
    enclosures: style.enclosures(version),
    publishedAt: style.publishedAt(version),
  }
}

const composeEdits = (): Version['edits'] => {
  return { title: 0, content: 0, link: 0, publishedAt: 0 }
}

const orderItems = (items: Array<ArticleItem>, order: Step['order']): Array<ArticleItem> => {
  if (order === 'newest') {
    return items.toReversed()
  }

  if (order === 'mixed') {
    const isOdd = (_: ArticleItem, index: number) => index % 2 === 1

    return [...items.filter(isOdd), ...items.filter((item, index) => !isOdd(item, index))]
  }

  return items
}

// The feed at each step. A second round repeats the steps with new anchors and no further edits.
export const composeFeeds = (
  { styles, steps, paddingCount }: History,
  rounds = 1,
): Array<Array<ArticleItem>> => {
  const edits = styles.map(composeEdits)
  const padding = Array.from({ length: paddingCount }, (_, index) => {
    return composeItem(paddingStyle, { number: 100 + index, scan: 0, edits: composeEdits() })
  })

  return Array.from({ length: rounds }, () => steps)
    .flat()
    .map((step, scan) => {
      for (const { number, field } of scan < steps.length ? step.edits : []) {
        edits[number][field] += 1
      }

      const items: Array<ArticleItem> = []

      for (const [number, style] of styles.entries()) {
        if (!step.isPresent[number]) {
          continue
        }

        const item = composeItem(style, { number, scan, edits: { ...edits[number] } })

        if (step.dropped?.number === number) {
          item[step.dropped.field] = undefined
        }

        items.push(item)
      }

      return [...orderItems(items, step.order), ...padding]
    })
}

// A comments feed keeps one comment on every scan. When every stored one has left, a new comment
// looks like an old one under a renewed anchor. The rule "should stop adding rows when the edits
// end" needs this: seed 102 fails without it at `PROPERTY_RUNS=20000`.
const keepComment = ({ styles, steps, paddingCount }: History): History => {
  const kept = styles.findIndex(isCommentStyle)

  return {
    styles,
    steps: steps.map((step) => {
      return {
        ...step,
        isPresent: step.isPresent.map((isPresent, number) => isPresent || number === kept),
      }
    }),
    paddingCount,
  }
}

export const history: fc.Arbitrary<History> = fc
  .record({
    style,
    others: fc.array(fc.record({ number, style }), { maxLength: 3 }),
    steps: fc.array(step, { minLength: 5, maxLength: 10 }),
    paddingCount: fc.constantFrom(0, 30),
  })
  .map(({ style, others, steps, paddingCount }) => {
    const styles = Array.from({ length: articleCount }, (_, number) => {
      return others.find((other) => other.number === number)?.style ?? style
    })

    return keepComment({ styles, steps, paddingCount })
  })

const clearGuids = [opaqueGuid, postGuid, queryGuid]
const clearLinks = [postLink, queryLink]

const isPostStyle = ({ guid }: Style): boolean => guid === queryGuid
const isCommentStyle = ({ guid }: Style): boolean => guid === commentGuid

// The guid, link and title each name one article alone, whatever the edit.
export const isClear = ({ guid, link, title }: Style): boolean => {
  return clearGuids.includes(guid) && clearLinks.includes(link) && title === ownTitle
}

// `?p=1` and `?p=1#comment-3` in one feed. They count as one guid until the feed has both.
export const mixesPostsAndComments = ({ styles }: History): boolean => {
  return styles.some(isPostStyle) && styles.some(isCommentStyle)
}

// A step can drop a link or file. An update that keeps it leaves a row the item no longer equals,
// and without a guid of its own the item is then stored again.
export const dropsFields = ({ steps }: History): boolean => {
  return steps.some(({ dropped }) => isPresent(dropped))
}

const losesLinks = ({ steps }: History): boolean => {
  return steps.some(({ dropped }) => dropped?.field === 'link')
}

// No two items share a guid, so an item with another link is an edit.
export const hasOwnGuids = ({ styles }: History): boolean => {
  return styles.every(({ guid }) => clearGuids.includes(guid))
}

// True only when an unchanged item keeps its own guid, a comment's guid, or else its link and title
// on every scan. Unless every guid is an item's own, a new anchor or file on each scan can leave
// the feed out.
export const isTraceable = (history: History): boolean => {
  if (hasOwnGuids(history)) {
    return true
  }

  const { styles } = history
  const [first] = styles
  const isOneStyle = styles.every((style) => style === first)

  if (
    isOneStyle &&
    clearLinks.includes(first.link) &&
    first.title === ownTitle &&
    first.enclosures !== newTokenFile &&
    !(first.guid === newGuid && first.enclosures === newImage)
  ) {
    return !losesLinks(history)
  }

  return styles.every(({ guid, link, enclosures }) => {
    if (link === newAnchorLink || enclosures === newTokenFile) {
      return false
    }

    return clearGuids.includes(guid) || guid === commentGuid
  })
}
