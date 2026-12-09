import test from 'node:test'
import assert from 'node:assert/strict'
import { SIDEBAR_SUBAGENT_LIMIT, sidebarSubagentListing } from '../lib/client/session-subagents.js'

function list({ byId = {}, catalog = undefined, parent = 'parent' } = {}) {
  return {
    byId,
    projectionsBySession: catalog === undefined
      ? {}
      : { [parent]: { values: { subagentCatalog: catalog } } },
  }
}

test('a Session without a loaded projection has no children', () => {
  const listing = sidebarSubagentListing(list(), 'parent')
  assert.deepEqual(listing, { total: 0, running: 0, rows: [], omitted: 0 })
})

test('external children are excluded because they have no local transcript', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [
      { id: 'child-1', mode: 'continuable', label: 'one' },
      { id: 'external-1', mode: 'external', name: 'remote' },
    ],
    byId: { 'child-1': { displayTitle: 'First child' } },
  }), 'parent')
  assert.equal(listing.total, 1)
  assert.deepEqual(listing.rows.map(row => row.id), ['child-1'])
  assert.equal(listing.rows[0].title, 'First child')
})

test('titles fall back from the listed row to the catalog label, name, then id', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [
      { id: 'a', mode: 'continuable', label: 'label-a' },
      { id: 'b', mode: 'one-shot', label: 'label-b', name: 'name-b' },
      { id: 'c', mode: 'unknown' },
    ],
    byId: { b: { title: 'row-b' } },
  }), 'parent')
  assert.deepEqual(listing.rows.map(row => row.title), ['label-a', 'row-b', 'c'])
})

test('the hover card is bounded and reports the omitted remainder', () => {
  const catalog = Array.from({ length: SIDEBAR_SUBAGENT_LIMIT + 3 }, (_, index) => ({
    id: `child-${index}`,
    mode: 'continuable',
    label: `child ${index}`,
  }))
  const listing = sidebarSubagentListing(list({ catalog }), 'parent')
  assert.equal(listing.total, SIDEBAR_SUBAGENT_LIMIT + 3)
  assert.equal(listing.rows.length, SIDEBAR_SUBAGENT_LIMIT)
  assert.equal(listing.omitted, 3)
})

test('running counts every local child, not only the visible rows', () => {
  const catalog = Array.from({ length: SIDEBAR_SUBAGENT_LIMIT + 1 }, (_, index) => ({ id: `c${index}`, mode: 'one-shot' }))
  const byId = Object.fromEntries(catalog.map((entry, index) => [entry.id, { running: index % 2 === 0 }]))
  const listing = sidebarSubagentListing(list({ catalog, byId }), 'parent')
  assert.equal(listing.running, Math.ceil((SIDEBAR_SUBAGENT_LIMIT + 1) / 2))
})

test('a limit of zero still reports totals', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [{ id: 'only', mode: 'continuable', label: 'only' }],
    byId: { only: { running: true } },
  }), 'parent', 0)
  assert.equal(listing.total, 1)
  assert.equal(listing.running, 1)
  assert.equal(listing.rows.length, 0)
  assert.equal(listing.omitted, 1)
})

test('children without a listed row are not openable', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [{ id: 'gone', mode: 'one-shot', label: 'gone' }],
  }), 'parent')
  assert.equal(listing.rows[0].available, false)
})

test('archived children are not openable', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [{ id: 'old', mode: 'continuable', label: 'old' }],
    byId: { old: { archived: true, title: 'Old child' } },
  }), 'parent')
  assert.equal(listing.rows[0].available, false)
})

test('listed live children stay openable', () => {
  const listing = sidebarSubagentListing(list({
    catalog: [{ id: 'live', mode: 'continuable', label: 'live' }],
    byId: { live: { title: 'Live child' } },
  }), 'parent')
  assert.equal(listing.rows[0].available, true)
})
