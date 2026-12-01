import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';

const socketMocks = vi.hoisted(() => ({
  emit: vi.fn(),
  isConnected: vi.fn(() => true),
  hasSocket: vi.fn(() => true),
  open: vi.fn(),
  close: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  waitForEvent: vi.fn(),
}));

vi.mock('@/socket', () => socketMocks);

function createAudioMock() {
  return class AudioMock {
    play = vi.fn();
  };
}

describe('synclounge actions', () => {
  let actions;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.stubGlobal('Audio', createAudioMock());
    actions = (await import('@/store/modules/synclounge/actions')).default;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports missing host-server access when no alternate copy is found', async () => {
    const dispatch = vi.fn(async (type) => {
      if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') return { state: 'stopped' };
      if (type === 'plexservers/FIND_BEST_MEDIA_MATCH') return null;
      return undefined;
    });
    await actions._SYNC_MEDIA_AND_PLAYER_STATE({
      getters: {
        GET_ROOM: 'room',
        GET_HOST_ID: 'host',
        GET_HOST_USER: { state: 'playing', media: { machineIdentifier: 'not-shared', title: 'Movie' } },
      },
      rootGetters: {
        'settings/GET_AUTOPLAY': true,
        'plexservers/GET_PLEX_SERVER': () => undefined,
      },
      dispatch,
    }, new AbortController().signal);
    expect(dispatch).toHaveBeenCalledWith('DISPLAY_NOTIFICATION', {
      text: expect.stringContaining('share the movie’s library'), color: 'error',
    }, { root: true });
    expect(dispatch).not.toHaveBeenCalledWith('PLAY_MEDIA_AND_SYNC_TIME', expect.anything());
    expect(dispatch).not.toHaveBeenCalledWith('_SYNC_PLAYER_STATE', expect.anything());
    expect(socketMocks.emit).toHaveBeenCalledWith({
      eventName: 'playbackDiagnostic', data: { event: 'guest-server-unlisted' },
    });
  });

  it('clears the previous room synchronization preset on disconnect', async () => {
    const mutations = (await import('@/store/modules/synclounge/mutations')).default;
    const state = { syncPreset: 'relaxed', isInRoom: true };
    await actions.DISCONNECT({
      commit: (type, value) => mutations[type](state, value),
      dispatch: vi.fn().mockResolvedValue(),
    });
    expect(state.isInRoom).toBe(false);
    expect(state.syncPreset).toBeNull();
  });

  describe('DISCONNECT_IF_CONNECTED', () => {
    it('disconnects stale socket managers even if the transport is not connected', async () => {
      socketMocks.isConnected.mockReturnValue(false);
      socketMocks.hasSocket.mockReturnValue(true);
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await actions.DISCONNECT_IF_CONNECTED({ dispatch });

      expect(dispatch).toHaveBeenCalledWith('DISCONNECT', undefined);
    });
  });

  describe('SET_AND_CONNECT_AND_JOIN_ROOM', () => {
    it('blocks idle-page updates throughout deferred room creation and clears after failure', async () => {
      const { canAutoUpdatePwa } = await import('@/pwa');
      const mutations = (await import('@/store/modules/synclounge/mutations')).default;
      const state = { roomJoinPending: false, isInRoom: false };
      let failLookup;
      const lookup = new Promise((resolve, reject) => { failLookup = reject; });
      const context = {
        commit: (type, value) => mutations[type](state, value),
        rootGetters: { 'plex/GET_PLEX_AUTH_TOKEN': 'token' },
        dispatch: vi.fn((type) => (type === 'plex/FETCH_PLEX_USER' ? lookup : Promise.resolve())),
      };
      const safe = () => canAutoUpdatePwa({
        inRoom: state.isInRoom,
        joiningRoom: state.roomJoinPending,
        route: { name: 'RoomCreation' },
      });
      const creating = actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'new' });
      const rejected = expect(creating).rejects.toThrow('Lookup failed');
      expect(safe()).toBe(false);
      await vi.waitFor(() => {
        expect(context.dispatch).toHaveBeenCalledWith('plex/FETCH_PLEX_USER', null, { root: true });
      });
      expect(safe()).toBe(false);
      failLookup(new Error('Lookup failed'));
      await rejected;
      expect(safe()).toBe(true);
    });

    it.each([false, true])('preserves pending ownership when an old join settles (cancel: %s)', async (cancel) => {
      const mutations = (await import('@/store/modules/synclounge/mutations')).default;
      const state = { roomJoinPending: false };
      const lookups = [];
      const context = {
        commit: (type, value) => mutations[type](state, value),
        rootGetters: { 'plex/GET_PLEX_AUTH_TOKEN': 'token' },
        dispatch: vi.fn((type) => (type === 'plex/FETCH_PLEX_USER'
          ? new Promise((resolve) => { lookups.push(resolve); }) : Promise.resolve())),
      };
      const older = actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'older' });
      const cancelled = expect(older).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(lookups).toHaveLength(1));
      let newer;
      if (cancel) actions.INVALIDATE_ROOM_JOIN(context);
      else {
        newer = actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'newer' });
        await vi.waitFor(() => expect(lookups).toHaveLength(2));
      }
      lookups[0]();
      await cancelled;
      expect(state.roomJoinPending).toBe(!cancel);
      if (newer) {
        lookups[1]();
        await newer;
      }
      expect(state.roomJoinPending).toBe(false);
    });

    it('keeps the newer room when an older disconnect finishes last', async () => {
      let finishOldCleanup;
      const oldCleanup = new Promise((resolve) => { finishOldCleanup = resolve; });
      let cleanupCount = 0;
      const context = { commit: vi.fn(), rootGetters: {} };
      context.dispatch = vi.fn((type, payload) => {
        if (type === 'plexclients/CANCEL_PLAY_MEDIA') {
          cleanupCount += 1;
          return cleanupCount === 1 ? oldCleanup : Promise.resolve();
        }
        if (['DISCONNECT_IF_CONNECTED', 'DISCONNECT'].includes(type)) return actions[type](context, payload);
        return Promise.resolve();
      });
      socketMocks.hasSocket.mockReturnValue(true);
      const older = actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'older' });
      const cancelled = expect(older).rejects.toMatchObject({ name: 'AbortError' });
      await actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'newer' });
      context.commit.mockClear();
      socketMocks.close.mockClear();
      finishOldCleanup();
      await cancelled;
      expect(context.commit).not.toHaveBeenCalled();
      expect(socketMocks.close).not.toHaveBeenCalled();
      expect(context.dispatch.mock.calls.filter(([type]) => type === 'CONNECT_AND_JOIN_ROOM')).toHaveLength(1);
    });

    it('turns an obsolete Plex lookup failure into cancellation without affecting its replacement', async () => {
      let failLookup;
      const lookup = new Promise((resolve, reject) => { failLookup = reject; });
      const context = {
        commit: vi.fn(),
        rootGetters: { 'plex/GET_PLEX_AUTH_TOKEN': 'token' },
        dispatch: vi.fn((type) => (type === 'plex/FETCH_PLEX_USER' ? lookup : Promise.resolve())),
      };
      const older = actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'older' });
      const cancelled = expect(older).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => {
        expect(context.dispatch).toHaveBeenCalledWith('plex/FETCH_PLEX_USER', null, { root: true });
      });
      await actions.SET_AND_CONNECT_AND_JOIN_ROOM({ ...context, rootGetters: {} }, { server: '', room: 'newer' });
      failLookup(new Error('Plex unavailable'));
      await cancelled;
    });

    it('carries one revision through real cleanup, handshake, join, and initialization', async () => {
      socketMocks.hasSocket.mockReturnValue(true);
      socketMocks.open.mockResolvedValue({ id: 'me' });
      socketMocks.waitForEvent.mockImplementation(async (event) => (event === 'slPing' ? 'secret' : {
        success: true, user: { id: 'me' }, users: {}, hostId: 'me',
      }));
      const context = {
        commit: vi.fn(),
        getters: { GET_SERVER: '', GET_ROOM: 'newer', GET_USERS: {} },
        rootGetters: { 'plex/GET_PLEX_USER': { thumb: '' } },
      };
      const pipeline = ['DISCONNECT_IF_CONNECTED', 'DISCONNECT', 'CONNECT_AND_JOIN_ROOM',
        'ESTABLISH_SOCKET_CONNECTION', 'JOIN_ROOM_AND_INIT', 'JOIN_ROOM'];
      context.dispatch = vi.fn((type, payload) => (pipeline.includes(type)
        ? actions[type](context, payload) : Promise.resolve()));
      await actions.SET_AND_CONNECT_AND_JOIN_ROOM(context, { server: '', room: 'newer', syncOnJoin: false });
      const revisions = context.dispatch.mock.calls
        .filter(([type]) => pipeline.includes(type)).map(([, options]) => options?.revision);
      expect(revisions[0]).toEqual(expect.any(Number));
      expect(new Set(revisions).size).toBe(1);
      expect(context.commit).toHaveBeenCalledWith('SET_IS_IN_ROOM', true);
      expect(context.dispatch).toHaveBeenCalledWith('START_SYNC_POLL_INTERVAL');
      await actions.DISCONNECT(context);
    });

    it('refreshes Plex user and devices before opening the room socket', async () => {
      const calls = [];
      const commit = vi.fn((type, value) => calls.push(['commit', type, value]));
      const dispatch = vi.fn(async (type, payload, options) => {
        calls.push(['dispatch', type, payload, options]);
      });
      const rootGetters = {
        'plex/GET_PLEX_AUTH_TOKEN': 'token',
      };

      await actions.SET_AND_CONNECT_AND_JOIN_ROOM({
        commit,
        dispatch,
        rootGetters,
      }, {
        server: '',
        room: 'stale123',
      });

      expect(calls).toEqual([
        ['commit', 'SET_ROOM_JOIN_PENDING', true],
        ['dispatch', 'DISCONNECT_IF_CONNECTED', { revision: expect.any(Number) }, undefined],
        ['commit', 'SET_SERVER', ''],
        ['commit', 'SET_ROOM', 'stale123'],
        ['dispatch', 'plex/FETCH_PLEX_USER', null, { root: true }],
        ['dispatch', 'plex/FETCH_PLEX_DEVICES', null, { root: true }],
        ['dispatch', 'CONNECT_AND_JOIN_ROOM', { syncOnJoin: true, revision: expect.any(Number) }, undefined],
        ['commit', 'SET_ROOM_JOIN_PENDING', false],
      ]);
    });

    it('forwards syncOnJoin so non-player deep links can join without auto-play navigation', async () => {
      const dispatch = vi.fn(async () => {});
      const rootGetters = {
        'plex/GET_PLEX_AUTH_TOKEN': 'token',
      };

      await actions.SET_AND_CONNECT_AND_JOIN_ROOM({
        commit: vi.fn(),
        dispatch,
        rootGetters,
      }, {
        server: '',
        room: 'stale123',
        syncOnJoin: false,
      });

      expect(dispatch).toHaveBeenLastCalledWith('CONNECT_AND_JOIN_ROOM', {
        syncOnJoin: false, revision: expect.any(Number),
      });
    });
  });

  describe('socket event deadlines', () => {
    it('does not register handlers after leaving during the initial heartbeat response', async () => {
      let finishPing;
      const ping = new Promise((resolve) => { finishPing = resolve; });
      socketMocks.open.mockResolvedValue({ id: 'socket-1' });
      socketMocks.waitForEvent.mockResolvedValue('secret');
      const dispatch = vi.fn((type) => (type === 'HANDLE_SLPING' ? ping : Promise.resolve()));
      const commit = vi.fn();
      const connecting = actions.ESTABLISH_SOCKET_CONNECTION({
        getters: { GET_SERVER: '' }, rootGetters: {}, commit, dispatch,
      });
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith('HANDLE_SLPING', 'secret'));
      actions.INVALIDATE_ROOM_JOIN({ commit });
      finishPing();
      await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
      expect(dispatch).not.toHaveBeenCalledWith('ADD_EVENT_HANDLERS');
    });

    it('does not disconnect a replacement connection when an old attempt is cancelled', async () => {
      const error = new DOMException('Room join was superseded', 'AbortError');
      const dispatch = vi.fn().mockRejectedValueOnce(error);
      await expect(actions.CONNECT_AND_JOIN_ROOM({ dispatch })).rejects.toBe(error);
      expect(dispatch).not.toHaveBeenCalledWith('DISCONNECT');
    });

    it.each([
      ['slPing', 'ESTABLISH_SOCKET_CONNECTION'],
      ['joinResult', 'JOIN_ROOM_AND_INIT'],
    ])('disconnects and rethrows when the %s deadline expires', async (eventName, failingAction) => {
      const timeoutError = new Error(`Timed out waiting for ${eventName}`);
      const dispatch = vi.fn(async (type) => {
        if (type === failingAction) throw timeoutError;
      });

      await expect(actions.CONNECT_AND_JOIN_ROOM({ dispatch }, { syncOnJoin: true }))
        .rejects.toBe(timeoutError);

      expect(dispatch).toHaveBeenCalledWith('DISCONNECT', expect.anything());
      expect(dispatch).toHaveBeenLastCalledWith('DISCONNECT', { revision: expect.any(Number) });
    });

    it.each(['', 'https://remote.example'])('limits Plex credentials to the app origin (%s)', async (server) => {
      socketMocks.open.mockResolvedValue({ id: 'socket-1' });
      socketMocks.waitForEvent.mockResolvedValue('secret');
      await actions.ESTABLISH_SOCKET_CONNECTION({
        getters: { GET_SERVER: server },
        rootGetters: {
          GET_CONFIG: { authentication: { mechanism: 'plex' } },
          'plex/GET_PLEX_AUTH_TOKEN': 'test-credential',
        },
        commit: vi.fn(),
        dispatch: vi.fn().mockResolvedValue(undefined),
      });
      expect(socketMocks.open.mock.calls.at(-1)[1].auth).toEqual(
        server ? {} : { plexToken: 'test-credential' },
      );
    });

    it('bounds the initial server ping wait', async () => {
      socketMocks.open.mockResolvedValue({ id: 'socket-1' });
      socketMocks.waitForEvent.mockResolvedValue('secret');
      const dispatch = vi.fn().mockResolvedValue(undefined);

      await actions.ESTABLISH_SOCKET_CONNECTION({
        getters: { GET_SERVER: '' },
        rootGetters: { GET_CONFIG: { socket_event_timeout: 4321 } },
        commit: vi.fn(),
        dispatch,
      });

      expect(socketMocks.waitForEvent).toHaveBeenCalledWith('slPing', 4321);
      expect(dispatch).toHaveBeenCalledWith('HANDLE_SLPING', 'secret');
    });

    it('bounds the room join result wait', async () => {
      socketMocks.waitForEvent.mockResolvedValue({
        success: true,
        user: { id: 'socket-1' },
      });
      const dispatch = vi.fn().mockResolvedValue({ state: 'stopped' });

      await actions.JOIN_ROOM({
        getters: {
          GET_ROOM: 'room-1',
          GET_DISPLAY_USERNAME: 'viewer',
          IS_PARTY_PAUSING_ENABLED: false,
          IS_AUTO_HOST_ENABLED: false,
        },
        rootGetters: {
          GET_CONFIG: { socket_event_timeout: 6789 },
          'plex/GET_PLEX_USER': { thumb: 'avatar' },
          'settings/GET_SYNCFLEXIBILITY': {},
        },
        dispatch,
      });

      expect(socketMocks.waitForEvent).toHaveBeenCalledWith('joinResult', 6789);
    });

    it.each([undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
      'falls back to a safe timeout for invalid value %s',
      async (socketEventTimeout) => {
        socketMocks.open.mockResolvedValue({ id: 'socket-1' });
        socketMocks.waitForEvent.mockResolvedValue('secret');

        await actions.ESTABLISH_SOCKET_CONNECTION({
          getters: { GET_SERVER: '' },
          rootGetters: { GET_CONFIG: { socket_event_timeout: socketEventTimeout } },
          commit: vi.fn(),
          dispatch: vi.fn().mockResolvedValue(undefined),
        });

        expect(socketMocks.waitForEvent).toHaveBeenCalledWith('slPing', 15000);
      },
    );

    it.each([undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'uses a safe room join timeout for invalid value %s',
      async (socketEventTimeout) => {
        socketMocks.waitForEvent.mockResolvedValue({ success: true });

        await actions.JOIN_ROOM({
          getters: {
            GET_ROOM: 'room-1',
            GET_DISPLAY_USERNAME: 'viewer',
            IS_PARTY_PAUSING_ENABLED: false,
            IS_AUTO_HOST_ENABLED: false,
          },
          rootGetters: {
            GET_CONFIG: { socket_event_timeout: socketEventTimeout },
            'plex/GET_PLEX_USER': {},
            'settings/GET_SYNCFLEXIBILITY': {},
          },
          dispatch: vi.fn().mockResolvedValue({}),
        });

        expect(socketMocks.waitForEvent).toHaveBeenCalledWith('joinResult', 15000);
      },
    );

    it('accepts the maximum browser timer deadline', async () => {
      socketMocks.open.mockResolvedValue({ id: 'socket-1' });
      socketMocks.waitForEvent.mockResolvedValue('secret');

      await actions.ESTABLISH_SOCKET_CONNECTION({
        getters: { GET_SERVER: '' },
        rootGetters: { GET_CONFIG: { socket_event_timeout: 2_147_483_647 } },
        commit: vi.fn(),
        dispatch: vi.fn().mockResolvedValue(undefined),
      });

      expect(socketMocks.waitForEvent).toHaveBeenCalledWith('slPing', 2_147_483_647);
    });
  });

  describe('PLAY_MEDIA_AND_SYNC_TIME', () => {
    it('waits for PLAY_MEDIA to finish before resolving join sync', async () => {
      const media = {
        title: 'Episode 2',
        ratingKey: 'episode-2',
        machineIdentifier: 'server-1',
        mediaIndex: 0,
      };
      let resolvePlayMedia;
      const playMediaPromise = new Promise((resolve) => { resolvePlayMedia = resolve; });
      const dispatch = vi.fn((type) => {
        if (type === 'plexclients/PLAY_MEDIA') {
          return playMediaPromise;
        }
        return undefined;
      });
      const getters = {
        GET_ADJUSTED_HOST_TIME: vi.fn(() => 12345),
        GET_HOST_USER: { state: 'paused' },
      };

      let resolved = false;
      const actionPromise = actions.PLAY_MEDIA_AND_SYNC_TIME({ getters, dispatch }, media)
        .then(() => { resolved = true; });

      await Promise.resolve();

      expect(dispatch).toHaveBeenCalledWith('plexclients/PLAY_MEDIA', {
        mediaIndex: 0,
        offset: 12345,
        metadata: media,
        machineIdentifier: 'server-1',
        shouldPlay: false,
      }, { root: true });
      expect(resolved).toBe(false);

      resolvePlayMedia();
      await actionPromise;

      expect(resolved).toBe(true);
    });

    it('requests playback when loading media for a playing host', async () => {
      const media = {
        title: 'Episode 2',
        ratingKey: 'episode-2',
        machineIdentifier: 'server-1',
        mediaIndex: 0,
      };
      const dispatch = vi.fn().mockResolvedValue(undefined);
      const getters = {
        GET_ADJUSTED_HOST_TIME: vi.fn(() => 12345),
        GET_HOST_USER: { state: 'playing' },
      };

      await actions.PLAY_MEDIA_AND_SYNC_TIME({ getters, dispatch }, media);

      expect(dispatch).toHaveBeenCalledWith('plexclients/PLAY_MEDIA', {
        mediaIndex: 0,
        offset: 12345,
        metadata: media,
        machineIdentifier: 'server-1',
        shouldPlay: true,
      }, { root: true });
    });
  });

  describe('JOIN_ROOM_AND_INIT', () => {
    it.each([
      ['JOIN_ROOM', 'DISCONNECT'],
      ['plexclients/FETCH_TIMELINE_POLL_DATA_CACHE', 'DISCONNECT'],
      ['SYNC_MEDIA_AND_PLAYER_STATE', 'DISCONNECT'],
      ['JOIN_ROOM', 'INVALIDATE_ROOM_JOIN'],
    ])('cancels pending %s when %s runs', async (pendingAction, cancelAction) => {
      let resolvePending;
      const pending = new Promise((resolve) => { resolvePending = resolve; });
      const joined = {
        user: { id: 'me', username: 'viewer' }, users: {}, hostId: 'me',
      };
      const context = {
        getters: { GET_USERS: {}, GET_ROOM: 'old-room', IS_IN_ROOM: false },
        rootGetters: { 'plex/GET_PLEX_USER': { thumb: '' } },
        commit: vi.fn(),
        dispatch: vi.fn((type) => {
          if (type === pendingAction) return pending;
          if (type === 'JOIN_ROOM') return joined;
          return undefined;
        }),
      };
      const joining = actions.JOIN_ROOM_AND_INIT(context, {
        syncOnJoin: pendingAction === 'SYNC_MEDIA_AND_PLAYER_STATE',
      });
      const result = expect(joining).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(context.dispatch.mock.calls.some(
        ([type]) => type === pendingAction,
      )).toBe(true));
      await actions[cancelAction]({ commit: context.commit, dispatch: vi.fn() });
      context.commit.mockClear();
      resolvePending(pendingAction === 'JOIN_ROOM' ? joined : { state: 'stopped' });
      await result;
      expect(context.commit).not.toHaveBeenCalledWith('SET_IS_IN_ROOM', true);
      expect(context.dispatch).not.toHaveBeenCalledWith('START_SYNC_POLL_INTERVAL');
    });

    it('uses the fresh join snapshot instead of stale cached host state on reconnect', async () => {
      const staleHost = {
        state: 'paused',
        time: 1000,
        media: { ratingKey: 'old' },
        updatedAt: 1,
      };
      const freshHost = {
        state: 'playing',
        time: 5000,
        media: { ratingKey: 'new' },
        playbackRate: 1,
      };
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          return {
            user: { id: 'me-1', username: 'Me' },
            users: { 'host-1': freshHost },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'host-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = {
        GET_USERS: { 'host-1': staleHost },
        GET_USER: (id) => (id === 'host-1' ? staleHost : undefined),
      };
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      await actions.JOIN_ROOM_AND_INIT({
        getters, rootGetters, dispatch, commit,
      }, { syncOnJoin: false });

      expect(commit).toHaveBeenCalledWith('SET_USERS', {
        'host-1': expect.objectContaining(freshHost),
      });
      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users['host-1'].media.ratingKey).toBe('new');
      expect(users['host-1'].updatedAt).not.toBe(1);
      expect(dispatch).toHaveBeenCalledWith('CLEAR_HOST_GRACE_PERIOD');
      expect(dispatch).toHaveBeenCalledWith('CLEAR_HOST_RESTORE_PENDING');
    });

    it('preserves a newer socket update received while the join snapshot is resolving', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(100);
      let cachedHost = {
        state: 'paused',
        time: 1000,
        media: { ratingKey: 'stale-cache' },
        updatedAt: 1,
      };
      const joinSnapshot = {
        state: 'playing',
        time: 5000,
        media: { ratingKey: 'join-snapshot' },
        playbackRate: 1,
      };
      const liveUpdate = {
        state: 'playing',
        time: 6000,
        media: { ratingKey: 'live-update' },
        playbackRate: 1,
        updatedAt: 200,
      };
      let eventRevision = 0;
      const eventRevisions = {};
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          vi.setSystemTime(200);
          cachedHost = liveUpdate;
          eventRevision = 1;
          eventRevisions['host-1'] = { player: 1, media: 1 };
          return {
            user: { id: 'me-1', username: 'Me' },
            users: { 'host-1': joinSnapshot },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'host-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = { GET_USER: () => cachedHost };
      Object.defineProperty(getters, 'GET_USERS', {
        get: () => ({ 'host-1': cachedHost }),
      });
      Object.defineProperty(getters, 'GET_USER_EVENT_REVISION', {
        get: () => eventRevision,
      });
      getters.GET_USER_EVENT_REVISIONS = eventRevisions;
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      try {
        await actions.JOIN_ROOM_AND_INIT({
          getters, rootGetters, dispatch, commit,
        }, { syncOnJoin: false });
      } finally {
        vi.useRealTimers();
      }

      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users['host-1']).toEqual(liveUpdate);
    });

    it('keeps snapshot media when only player state changes during join', async () => {
      const cachedHost = {
        state: 'paused',
        time: 1000,
        duration: 100000,
        playbackRate: 1,
        media: { ratingKey: 'stale-cache' },
        updatedAt: 1,
      };
      const snapshotMedia = { ratingKey: 'join-snapshot' };
      let eventRevision = 0;
      const eventRevisions = {};
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          cachedHost.state = 'playing';
          cachedHost.time = 6000;
          cachedHost.updatedAt = 2;
          eventRevision = 1;
          eventRevisions['host-1'] = { player: 1 };
          return {
            user: { id: 'me-1', username: 'Me' },
            users: {
              'host-1': {
                state: 'playing',
                time: 5000,
                duration: 100000,
                playbackRate: 1,
                media: snapshotMedia,
              },
            },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'host-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = {
        GET_USERS: { 'host-1': cachedHost },
        GET_USER: () => cachedHost,
        GET_USER_EVENT_REVISIONS: eventRevisions,
      };
      Object.defineProperty(getters, 'GET_USER_EVENT_REVISION', {
        get: () => eventRevision,
      });
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      await actions.JOIN_ROOM_AND_INIT({
        getters, rootGetters, dispatch, commit,
      }, { syncOnJoin: false });

      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users['host-1']).toEqual(expect.objectContaining({
        state: 'playing',
        time: 6000,
        media: snapshotMedia,
      }));
    });

    it('does not restore a cached user who leaves while join resolves', async () => {
      const cachedUsers = {
        'host-1': {
          state: 'playing', time: 5000, media: { ratingKey: 'movie-1' }, updatedAt: 1,
        },
        'guest-1': {
          state: 'playing', time: 5000, media: { ratingKey: 'movie-1' }, updatedAt: 1,
        },
      };
      let eventRevision = 0;
      const eventRevisions = {};
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          delete cachedUsers['guest-1'];
          eventRevision = 1;
          eventRevisions['guest-1'] = { membership: 1 };
          return {
            user: { id: 'me-1', username: 'Me' },
            users: {
              'host-1': cachedUsers['host-1'],
              'guest-1': {
                state: 'playing', time: 5000, media: { ratingKey: 'movie-1' },
              },
            },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'host-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = {
        GET_USERS: cachedUsers,
        GET_USER: (id) => cachedUsers[id],
        GET_USER_EVENT_REVISIONS: eventRevisions,
      };
      Object.defineProperty(getters, 'GET_USER_EVENT_REVISION', {
        get: () => eventRevision,
      });
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      await actions.JOIN_ROOM_AND_INIT({
        getters, rootGetters, dispatch, commit,
      }, { syncOnJoin: false });

      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users).not.toHaveProperty('guest-1');
    });

    it('does not restore a snapshot user who joined and left during join', async () => {
      const cachedUsers = {};
      let eventRevision = 0;
      const eventRevisions = {};
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          eventRevision = 1;
          eventRevisions['guest-1'] = { membership: 1 };
          return {
            user: { id: 'me-1', username: 'Me' },
            users: {
              'guest-1': {
                state: 'playing', time: 5000, media: { ratingKey: 'movie-1' },
              },
            },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'guest-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = {
        GET_USERS: cachedUsers,
        GET_USER: (id) => cachedUsers[id],
        GET_USER_EVENT_REVISIONS: eventRevisions,
      };
      Object.defineProperty(getters, 'GET_USER_EVENT_REVISION', {
        get: () => eventRevision,
      });
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      await actions.JOIN_ROOM_AND_INIT({
        getters, rootGetters, dispatch, commit,
      }, { syncOnJoin: false });

      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users).not.toHaveProperty('guest-1');
    });

    it('preserves explicit media clears and sync flexibility updates during join', async () => {
      const cachedHost = {
        state: 'playing',
        time: 5000,
        media: null,
        syncFlexibility: 3000,
        updatedAt: 1,
      };
      let eventRevision = 0;
      const eventRevisions = {};
      const commit = vi.fn();
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          cachedHost.syncFlexibility = 1000;
          eventRevision = 2;
          eventRevisions['host-1'] = { media: 1, syncFlexibility: 2 };
          return {
            user: { id: 'me-1', username: 'Me' },
            users: {
              'host-1': {
                state: 'playing',
                time: 5000,
                media: { ratingKey: 'snapshot-media' },
                syncFlexibility: 3000,
              },
            },
            isPartyPausingEnabled: true,
            isAutoHostEnabled: false,
            hostId: 'host-1',
          };
        }
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'stopped', time: 0, duration: 0, playbackRate: 0,
          };
        }
        return undefined;
      });
      const getters = {
        GET_USERS: { 'host-1': cachedHost },
        GET_USER: () => cachedHost,
        GET_USER_EVENT_REVISIONS: eventRevisions,
      };
      Object.defineProperty(getters, 'GET_USER_EVENT_REVISION', {
        get: () => eventRevision,
      });
      const rootGetters = {
        'plex/GET_PLEX_USER': { thumb: 'thumb' },
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': null,
        'plexclients/GET_CHOSEN_CLIENT': { product: 'SyncLounge' },
        'settings/GET_SYNCFLEXIBILITY': 3000,
      };

      await actions.JOIN_ROOM_AND_INIT({
        getters, rootGetters, dispatch, commit,
      }, { syncOnJoin: false });

      const users = commit.mock.calls.find(([type]) => type === 'SET_USERS')[1];
      expect(users['host-1']).toEqual(expect.objectContaining({
        media: null,
        syncFlexibility: 1000,
      }));
    });
  });

  describe('_SYNC_MEDIA_AND_PLAYER_STATE', () => {
    it('plays host media when a media update carries stopped transition state and media', async () => {
      const hostMedia = {
        title: 'Episode 2',
        type: 'episode',
        ratingKey: 'episode-2',
        machineIdentifier: 'server-1',
      };
      const bestMatch = {
        ...hostMedia,
        mediaIndex: 0,
      };
      const getters = {
        GET_HOST_USER: {
          state: 'stopped',
          media: hostMedia,
          time: 0,
          updatedAt: Date.now(),
          playbackRate: 1,
        },
      };
      const rootGetters = {
        'settings/GET_AUTOPLAY': true,
        'plexclients/IS_THIS_MEDIA_PLAYING': vi.fn(() => false),
      };
      const dispatch = vi.fn(async (type) => {
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return {
            state: 'playing',
            time: 120000,
            duration: 1800000,
            playbackRate: 1,
          };
        }
        if (type === 'plexservers/FIND_BEST_MEDIA_MATCH') {
          return bestMatch;
        }
        return undefined;
      });

      await actions._SYNC_MEDIA_AND_PLAYER_STATE(
        { getters, dispatch, rootGetters },
        new AbortController().signal,
      );

      expect(dispatch).toHaveBeenCalledWith(
        'plexservers/FIND_BEST_MEDIA_MATCH',
        { ...hostMedia, signal: expect.any(AbortSignal) },
        { root: true },
      );
      expect(dispatch).toHaveBeenCalledWith(
        'PLAY_MEDIA_AND_SYNC_TIME',
        { ...bestMatch, signal: expect.any(AbortSignal) },
      );
      expect(dispatch).not.toHaveBeenCalledWith('plexclients/PRESS_STOP', null, { root: true });
    });
  });

  describe('PROCESS_MEDIA_UPDATE', () => {
    it('sends null media and preview when the player reports stopped', async () => {
      socketMocks.emit.mockClear();
      socketMocks.isConnected.mockReturnValue(true);
      const commit = vi.fn();
      const stoppedState = {
        state: 'stopped',
        time: 0,
        duration: 1000,
        playbackRate: 1,
      };
      const dispatch = vi.fn(async (type) => {
        if (type === 'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE') {
          return stoppedState;
        }
        return undefined;
      });
      const getters = {
        IS_IN_ROOM: true,
        GET_UP_NEXT_TRIGGERED: false,
        GET_SOCKET_ID: 'socket-1',
      };
      const rootGetters = {
        GET_UP_NEXT_POST_PLAY_DATA: null,
        'plexclients/GET_ACTIVE_MEDIA_POLL_METADATA': { ratingKey: 'stale-media' },
        'plexclients/GET_ACTIVE_MEDIA_ROOM_PREVIEW': { title: 'Stale Preview' },
      };

      await actions.PROCESS_MEDIA_UPDATE({
        dispatch,
        getters,
        commit,
        rootGetters,
      }, true);

      expect(commit).toHaveBeenCalledWith('SET_USER_MEDIA', {
        id: 'socket-1',
        media: null,
      });
      expect(socketMocks.emit).toHaveBeenCalledWith({
        eventName: 'mediaUpdate',
        data: {
          media: null,
          roomPreview: null,
          ...stoppedState,
          userInitiated: true,
        },
      });
    });
  });

  describe('room preset join race', () => {
    it('does not overwrite a newer host preset with the join snapshot', async () => {
      let revision = 0;
      const commit = vi.fn();
      const getters = {
        GET_USERS: {},
        get GET_SYNC_PRESET_REVISION() { return revision; },
      };
      const dispatch = vi.fn(async (type) => {
        if (type === 'JOIN_ROOM') {
          revision = 1;
          return {
            user: { id: 'me', username: 'Me' }, users: {}, hostId: 'me', syncPreset: 'balanced',
          };
        }
        return undefined;
      });
      await actions.JOIN_ROOM_AND_INIT({
        getters,
        commit,
        dispatch,
        rootGetters: { 'plex/GET_PLEX_USER': {}, 'settings/GET_SYNCFLEXIBILITY': 7000 },
      }, { syncOnJoin: false });
      expect(commit.mock.calls.filter(([type]) => type === 'SET_SYNC_PRESET')).toHaveLength(0);
    });
  });
});
