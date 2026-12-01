import { expect, it, vi } from 'vitest';
import actions from '@/store/modules/plexservers/actions';
import scoreMedia from '@/store/modules/plexservers/mediascoring';
import plexClient from '@/store/modules/plexclients/getters';

const host = {
  type: 'movie', title: 'Example', year: 1984, machineIdentifier: 'host', ratingKey: '17',
};
const alternate = {
  ...host, machineIdentifier: 'alternate', ratingKey: '21', Media: [{ Part: [{}] }],
};

const servers = (ids) => ({
  GET_ENABLED_PLEX_SERVER_IDS: ids,
  IS_PLEX_SERVER_ENABLED: (id) => ids.includes(id),
});

it('rejects cast search hits, wrong item types and same-title remakes', async () => {
  const dispatch = vi.fn(async () => [
    { ...alternate, title: 'A different film' },
    { ...alternate, type: 'show' },
    { ...alternate, year: 2019 },
  ]);
  expect(await actions.FIND_BEST_MEDIA_MATCH({
    getters: servers(['alternate']), dispatch,
  }, host)).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('keeps looking after a listed item has no media or its metadata is inaccessible', async () => {
  const dispatch = vi.fn(async (type, { machineIdentifier }) => {
    if (type === 'SEARCH_ENABLED_PLEX_SERVERS') return [{ ...alternate, machineIdentifier: 'denied' }, alternate];
    if (machineIdentifier === 'host') return { ...host, Media: [] };
    if (machineIdentifier === 'denied') throw new Error('Forbidden');
    return { ...alternate, Media: [{}, { Part: [{}] }] };
  });
  const found = await actions.FIND_BEST_MEDIA_MATCH({
    getters: servers(['host', 'denied', 'alternate']), dispatch,
  }, host);
  expect(found).toMatchObject({ machineIdentifier: 'alternate', ratingKey: '21', mediaIndex: 1 });
});

it('finishes immediately when the exact item and selected version are accessible', async () => {
  const dispatch = vi.fn(async () => ({ ...host, Media: [{ Part: [{}] }, { Part: [{}] }] }));
  const found = await actions.FIND_BEST_MEDIA_MATCH({
    getters: servers(['host', 'alternate']), dispatch,
  }, { ...host, mediaIndex: 1 });
  expect(found).toMatchObject({ machineIdentifier: 'host', ratingKey: '17', mediaIndex: 1 });
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('compares the show, season and episode for episodes named Pilot', () => {
  const episode = {
    type: 'episode', title: 'Pilot', grandparentTitle: 'First Series', parentIndex: 1, index: 1,
  };
  const candidate = { ...episode, ratingKey: '3' };
  expect(scoreMedia({ ...candidate, grandparentTitle: 'Next Series' }, episode)).toBe(0);
  expect(scoreMedia({ ...candidate, parentIndex: 2 }, episode)).toBe(0);
  expect(scoreMedia({ ...candidate, index: 4 }, episode)).toBe(0);
  expect(scoreMedia({ ...candidate, title: 'Episode One', parentIndex: '1' }, episode)).toBeGreaterThan(0);
});

it('prefers canonical Plex identity over localized titles and excludes legacy private identifiers', () => {
  const guid = 'plex://movie/555555555555555555555555';
  const localized = { ...alternate, title: 'Ejemplo', guid };
  expect(scoreMedia(localized, { ...host, guid })).toBeGreaterThan(0);
  expect(scoreMedia({ ...alternate, guid: guid.replace('555', '000') }, { ...host, guid })).toBe(0);
  const publish = (value) => plexClient.GET_ACTIVE_MEDIA_POLL_METADATA({}, {
    GET_ACTIVE_MEDIA_METADATA: { ...host, guid: value },
  });
  expect(publish(guid)).toMatchObject({ guid, year: 1984 });
  expect(publish('local://private-library-folder/title').guid).toBeUndefined();
});
