import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventStatus, filterEvents, sortEvents, viewFromHash } from '../lib/hub-events.ts';

const now = Date.parse('2026-10-30T00:00:00Z');
const event = (patch = {}) => ({ id: 'meta', name: 'Meta Hackathon', org: 'Meta × Cerebral Valley', category: 'AI / ML', format: 'Online', start: '2026-10-26T00:00:00Z', end: '2026-11-04T00:00:00Z', prize: '$1,000,000', tags: ['AI agents', 'Global'], eligibility: 'International', description: 'Ten days to build with Meta models.', ...patch });

test('event status follows start and end dates at the boundary', () => {
  assert.equal(eventStatus(event(), now), 'Live');
  assert.equal(eventStatus(event({ start: '2026-11-01T00:00:00Z', end: '2026-11-10T00:00:00Z' }), now), 'Upcoming');
  assert.equal(eventStatus(event({ end: '2026-10-29T00:00:00Z' }), now), 'Ended');
  assert.equal(eventStatus(event({ end: '2026-10-30T00:00:00Z' }), now), 'Live', 'the end instant itself is still live');
  assert.equal(eventStatus(event({ start: '2026-10-30T00:00:00Z', end: '2026-11-01T00:00:00Z' }), now), 'Live', 'the start instant itself is live');
});

test('filtering hides ended events and matches query, category, status and saved state', () => {
  const events = [event(), event({ id: 'old', name: 'Old Hackathon', end: '2026-10-01T00:00:00Z' }), event({ id: 'soon', name: 'Soon Summit', start: '2026-11-20T00:00:00Z', end: '2026-11-25T00:00:00Z', category: 'Web3', format: 'In person', org: 'Soon Org', tags: ['Solana'] })];
  assert.deepEqual(filterEvents(events, { now }).map(e => e.id), ['meta', 'soon'], 'ended events are never listed');
  assert.deepEqual(filterEvents(events, { now, query: 'cerebral' }).map(e => e.id), ['meta'], 'the query matches the organiser');
  assert.deepEqual(filterEvents(events, { now, query: 'solana' }).map(e => e.id), ['soon'], 'the query matches tags');
  assert.deepEqual(filterEvents(events, { now, query: '  META  ' }).map(e => e.id), ['meta'], 'the query is trimmed and case-insensitive');
  assert.deepEqual(filterEvents(events, { now, category: 'Web3' }).map(e => e.id), ['soon']);
  assert.deepEqual(filterEvents(events, { now, filter: 'Live now' }).map(e => e.id), ['meta']);
  assert.deepEqual(filterEvents(events, { now, filter: 'Upcoming' }).map(e => e.id), ['soon']);
  assert.deepEqual(filterEvents(events, { now, filter: 'Online' }).map(e => e.id), ['meta']);
  assert.deepEqual(filterEvents(events, { now, filter: 'Saved', savedIds: ['soon'] }).map(e => e.id), ['soon']);
  assert.deepEqual(filterEvents(events, { now, filter: 'Saved', savedIds: [] }).map(e => e.id), []);
});

test('sorting by deadline or start returns a new ordered list', () => {
  const events = [event({ id: 'a', end: '2026-11-20T00:00:00Z', start: '2026-11-01T00:00:00Z' }), event({ id: 'b', end: '2026-11-05T00:00:00Z', start: '2026-11-10T00:00:00Z' })];
  const byDeadline = sortEvents(events, 'Deadline soon');
  assert.deepEqual(byDeadline.map(e => e.id), ['b', 'a']);
  assert.deepEqual(sortEvents(events, 'Starting soon').map(e => e.id), ['a', 'b']);
  assert.deepEqual(sortEvents(events, 'Recommended').map(e => e.id), ['a', 'b'], 'the default order is preserved');
  assert.deepEqual(events.map(e => e.id), ['a', 'b'], 'the input array is not mutated');
});

test('navigation resolves only known view ids from the hash', () => {
  const ids = ['launchpad', 'tools', 'discover'];
  assert.equal(viewFromHash('#discover', ids), 'discover');
  assert.equal(viewFromHash('tools', ids), 'tools');
  assert.equal(viewFromHash('#unknown', ids), null);
  assert.equal(viewFromHash('', ids), null);
  assert.equal(viewFromHash('#constructor', ids), null, 'prototype keys are not views');
});
