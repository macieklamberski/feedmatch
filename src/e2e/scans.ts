import { classifyItems } from '../classifier.js'
import type {
  ClassifyItemsResult,
  ExistingItem,
  FingerprintLevel,
  IncomingItem,
  MatchUrlFn,
  NewItem,
} from '../types.js'

export type StoredItem<T extends NewItem> = T & ExistingItem

export type UpdateItemFn = <T extends NewItem>(
  existing: StoredItem<T>,
  item: IncomingItem<T>,
) => StoredItem<T>

export type Scan<T extends NewItem> = ClassifyItemsResult<T> & {
  before: Array<StoredItem<T>>
  after: Array<StoredItem<T>>
}

type ScanOptions = {
  matchUrlFn?: MatchUrlFn
  updateItem?: UpdateItemFn
}

// An update takes every field from the new item.
export const replaceItem: UpdateItemFn = (existing, item) => {
  return {
    ...item,
    id: existing.id,
    publishedAt: item.publishedAt ?? existing.publishedAt,
  }
}

// An update keeps the guid, link or enclosures that the new item lacks.
export const keepIdentity: UpdateItemFn = (existing, item) => {
  return {
    ...replaceItem(existing, item),
    guid: item.guid ?? existing.guid,
    guidHash: item.guidHash ?? existing.guidHash,
    guidFragmentHash: item.guidFragmentHash ?? existing.guidFragmentHash,
    link: item.link ?? existing.link,
    linkHash: item.linkHash ?? existing.linkHash,
    linkFragmentHash: item.linkFragmentHash ?? existing.linkFragmentHash,
    enclosures: item.enclosures ?? existing.enclosures,
    enclosureHash: item.enclosureHash ?? existing.enclosureHash,
  }
}

export const scanFeeds = async <T extends NewItem>(
  feeds: Array<Array<T>>,
  { matchUrlFn, updateItem = replaceItem }: ScanOptions = {},
): Promise<Array<Scan<T>>> => {
  const scans: Array<Scan<T>> = []
  let existingItems: Array<StoredItem<T>> = []
  let fingerprintLevel: FingerprintLevel | undefined

  for (const newItems of feeds) {
    const before = existingItems
    const result = await classifyItems({
      newItems,
      existingItems,
      fingerprintLevel,
      matchUrlFn,
    })

    const after = [...before]

    for (const { item, existingItemId } of result.updates) {
      const index = after.findIndex((existing) => existing.id === existingItemId)

      after[index] = updateItem(after[index], item)
    }

    for (const { item } of result.inserts) {
      after.push({ ...item, id: after.length, publishedAt: item.publishedAt ?? undefined })
    }

    existingItems = after
    fingerprintLevel = result.fingerprintLevel
    scans.push({ ...result, before, after })
  }

  return scans
}
