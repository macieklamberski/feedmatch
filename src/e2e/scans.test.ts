import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { classifyItems } from '../classifier.js'
import type {
  ClassifyItemsResult,
  ExistingItem,
  FingerprintLevel,
  MatchUrlFn,
  NewItem,
} from '../types.js'
import { runOptions } from './constants.js'
import { editedFeed, feed, renewedFeed, shortenedFeed, shuffledFeed } from './generators.js'

const scanFeeds = async (
  feeds: Array<Array<NewItem>>,
  matchUrlFn?: MatchUrlFn,
): Promise<Array<ClassifyItemsResult>> => {
  const results: Array<ClassifyItemsResult> = []
  const existingItems: Array<ExistingItem> = []
  let fingerprintLevel: FingerprintLevel | undefined

  for (const newItems of feeds) {
    const result = await classifyItems({
      newItems,
      existingItems,
      fingerprintLevel,
      matchUrlFn,
    })

    for (const { item, existingItemId } of result.updates) {
      const index = existingItems.findIndex((existing) => existing.id === existingItemId)
      const publishedAt = item.publishedAt ?? existingItems[index].publishedAt

      existingItems[index] = { ...item, id: existingItemId, publishedAt }
    }

    for (const { item } of result.inserts) {
      const publishedAt = item.publishedAt ?? undefined

      existingItems.push({ ...item, id: existingItems.length, publishedAt })
    }

    fingerprintLevel = result.fingerprintLevel
    results.push(result)
  }

  return results
}

describe('repeated scans of random feeds', () => {
  it('should change nothing when the same feed is scanned again', async () => {
    const property = fc.asyncProperty(feed, async (value) => {
      const [, second] = await scanFeeds([value, value])

      expect(second.inserts).toHaveLength(0)
      expect(second.updates).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should change nothing when an edited feed is scanned again', async () => {
    const property = fc.asyncProperty(editedFeed, async ([value, edited]) => {
      const [, , third] = await scanFeeds([value, edited, edited])

      expect(third.inserts).toHaveLength(0)
      expect(third.updates).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should update a stored item at most once per scan', async () => {
    const property = fc.asyncProperty(editedFeed, async ([value, edited]) => {
      const [, { updates }] = await scanFeeds([value, edited])
      const ids = updates.map((update) => update.existingItemId)

      expect(new Set(ids).size).toBe(ids.length)
    })

    await fc.assert(property, runOptions)
  })

  it('should change nothing when the items of a feed are shuffled', async () => {
    const property = fc.asyncProperty(shuffledFeed, async ([value, shuffled]) => {
      const [, second] = await scanFeeds([value, shuffled])

      expect(second.inserts).toHaveLength(0)
      expect(second.updates).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should change nothing when items leave a feed and come back', async () => {
    const property = fc.asyncProperty(shortenedFeed, async ([value, shortened]) => {
      const [, second, third] = await scanFeeds([value, shortened, value])

      expect([...second.inserts, ...second.updates]).toHaveLength(0)
      expect([...third.inserts, ...third.updates]).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should not update stored items when a feed gains new ones', async () => {
    const property = fc.asyncProperty(shortenedFeed, async ([value, shortened]) => {
      const [, second] = await scanFeeds([shortened, value])

      expect(second.updates).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should not update a stored item that left the feed with a new one', async () => {
    const property = fc.asyncProperty(renewedFeed, async ([value, renewed]) => {
      const [, second] = await scanFeeds([value, renewed])

      expect(second.updates).toHaveLength(0)
    })

    await fc.assert(property, runOptions)
  })

  it('should give the same result with a matchUrlFn that changes no url', async () => {
    const property = fc.asyncProperty(editedFeed, async ([value, edited]) => {
      const expected = await scanFeeds([value, edited])
      const received = await scanFeeds([value, edited], (url) => url)

      expect(received).toEqual(expected)
    })

    await fc.assert(property, runOptions)
  })
})
