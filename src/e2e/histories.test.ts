import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { historyRunOptions } from './constants.js'
import {
  type ArticleItem,
  composeFeeds,
  hasOwnGuids,
  hasUndatedComments,
  history,
  isClear,
  isTraceable,
  losesLinks,
  mixesPostsAndComments,
  movesLinks,
} from './histories.js'
import { keepIdentity, replaceItem, type StoredItem, scanFeeds } from './scans.js'

const storages = {
  replaceItem,
  keepIdentity,
}

const compareStrings = (first: string, second: string): number => (first < second ? -1 : 1)

const readRows = (rows: Array<StoredItem<ArticleItem>>): Array<string> => {
  return rows
    .map(({ guid, link, title, content, enclosures }) => {
      return JSON.stringify([guid, link, title, content, enclosures])
    })
    .toSorted(compareStrings)
}

const readClearNumbers = (rows: Array<StoredItem<ArticleItem>>): Array<number> => {
  return rows.filter(({ article }) => isClear(article.style)).map(({ article }) => article.number)
}

// Five to ten scans of one feed. Items arrive, leave, come back and are edited in between.
describe.each(Object.entries(storages))('random histories stored with %s', (_name, updateItem) => {
  it('should change no row when a feed is scanned again', async () => {
    const histories = history.filter((value) => !mixesPostsAndComments(value))
    const property = fc.asyncProperty(histories, async (value) => {
      const feeds = composeFeeds(value).flatMap((feed) => [feed, feed])
      const scans = await scanFeeds(feeds, { updateItem })
      const repeats = scans.filter((_, index) => index % 2 === 1)

      for (const { before, after } of repeats) {
        expect(readRows(after)).toEqual(readRows(before))
      }
    })

    await fc.assert(property, historyRunOptions)
  })

  it('should update a stored item at most once per scan', async () => {
    const property = fc.asyncProperty(history, async (value) => {
      for (const { updates } of await scanFeeds(composeFeeds(value), { updateItem })) {
        const ids = updates.map((update) => update.existingItemId)

        expect(new Set(ids).size).toBe(ids.length)
      }
    })

    await fc.assert(property, historyRunOptions)
  })

  it('should stop adding rows when the edits end', async () => {
    const property = fc.asyncProperty(history.filter(isTraceable), async (value) => {
      const rounds = 4
      const scans = await scanFeeds(composeFeeds(value, rounds), { updateItem })
      const counts = scans.map(({ after }) => after.length)
      const lastRound = counts.slice(-value.steps.length)

      expect(new Set(lastRound).size).toBe(1)
    })

    await fc.assert(property, historyRunOptions)
  })

  it('should not overwrite an article with another one', async () => {
    const histories = history.filter((value) => {
      return !mixesPostsAndComments(value) && !hasUndatedComments(value)
    })
    const property = fc.asyncProperty(histories, async (value) => {
      for (const { before, updates } of await scanFeeds(composeFeeds(value), { updateItem })) {
        const overwrites = updates.filter(({ item, existingItemId }) => {
          const { article } = before.find(({ id }) => id === existingItemId) as ArticleItem
          const isEitherClear = isClear(article.style) || isClear(item.article.style)

          return isEitherClear && item.article.number !== article.number
        })

        expect(overwrites).toHaveLength(0)
      }
    })

    await fc.assert(property, historyRunOptions)
  })

  it('should not store an article twice', async () => {
    const histories = history.filter((value) => {
      return hasOwnGuids(value) || !(losesLinks(value) || movesLinks(value))
    })
    const property = fc.asyncProperty(histories, async (value) => {
      for (const { after } of await scanFeeds(composeFeeds(value), { updateItem })) {
        const numbers = readClearNumbers(after)

        expect(new Set(numbers).size).toBe(numbers.length)
      }
    })

    await fc.assert(property, historyRunOptions)
  })

  it('should store the same rows when each feed is reversed', async () => {
    const histories = history.filter(({ styles }) => styles.every(isClear))
    const property = fc.asyncProperty(histories, async (value) => {
      const feeds = composeFeeds(value)
      const reversed = feeds.map((feed) => feed.toReversed())
      const expected = await scanFeeds(feeds, { updateItem })
      const received = await scanFeeds(reversed, { updateItem })

      expect(received.map(({ after }) => readRows(after))).toEqual(
        expected.map(({ after }) => readRows(after)),
      )
    })

    await fc.assert(property, historyRunOptions)
  })
})
