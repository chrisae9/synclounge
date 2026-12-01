import {
  describe, expect, it, vi,
} from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { createStore } from 'vuex';
import PlexServer from '@/views/PlexServer.vue';
import PlexLibrary from '@/views/PlexLibrary.vue';
import SearchBar from '@/components/SearchBar.vue';

describe('room browse links with unavailable Plex libraries', () => {
  it.each([
    [PlexServer, undefined, 'This Plex server is unavailable'],
    [PlexLibrary, undefined, 'This Plex library is unavailable'],
    [PlexLibrary, { libraries: {} }, 'This Plex library is unavailable'],
  ])('shows a recovery message instead of requesting missing resources', (view, server, message) => {
    const fetch = vi.fn();
    const store = createStore({
      getters: { IS_LIBRARY_LIST_VIEW: () => false },
      mutations: { SET_ACTIVE_METADATA() {} },
      modules: {
        plexservers: {
          namespaced: true,
          getters: {
            GET_PLEX_SERVER: () => () => server,
            GET_SERVER_LIBRARY_SIZE: () => () => 0,
            GET_MEDIA_IMAGE_URL: () => () => '',
          },
          actions: { FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE: fetch, FETCH_LIBRARY_CONTENTS: fetch },
        },
      },
    });
    const wrapper = shallowMount(view, {
      props: { machineIdentifier: 'missing', ...(view === PlexLibrary && { sectionId: '1' }) },
      global: {
        plugins: [store],
        stubs: { VAlert: { props: ['title'], template: '<div role="alert">{{ title }}<slot /></div>' } },
      },
    });
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(fetch).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

it('ignores superseded typeahead results even when Plex finishes after cancellation', async () => {
  const old = Promise.withResolvers();
  const controller = new AbortController();
  const ctx = {
    servers: ['one'],
    query: 'old',
    items: [],
    SEARCH_PLEX_SERVER_HUB: () => old.promise,
    GET_PLEX_SERVER: () => ({ name: 'one' }),
  };
  const operation = SearchBar.methods.searchServersCriticalSection.call(ctx, controller.signal);
  controller.abort();
  old.resolve([{ title: 'Old results', Metadata: [{ title: 'Stale movie' }] }]);
  await operation;
  expect(ctx.items).toEqual([]);
});

it('keeps typeahead results from available servers when a second server fails', async () => {
  const ctx = {
    servers: ['one', 'two'],
    query: 'movie',
    items: [],
    SEARCH_PLEX_SERVER_HUB: async ({ machineIdentifier }) => {
      if (machineIdentifier === 'one') throw new Error('Unavailable server');
      return [{ title: 'Movies', Metadata: [{ title: 'A movie' }] }];
    },
    GET_PLEX_SERVER: (id) => ({ name: id }),
  };
  await SearchBar.methods.searchServersCriticalSection.call(ctx, new AbortController().signal);
  expect(ctx.items).toContainEqual({ title: 'A movie' });
});
