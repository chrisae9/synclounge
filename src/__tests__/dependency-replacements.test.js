import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import createPersistedState from '../store/persistedState';
import compareTwoStrings from '../utils/compareTwoStrings';

describe('compareTwoStrings', () => {
  it('preserves the media scoring similarity behavior', () => {
    expect(compareTwoStrings('healed', 'sealed')).toBe(0.8);
    expect(compareTwoStrings('hello world', 'helloworld')).toBe(1);
    expect(compareTwoStrings('a', 'b')).toBe(0);
    expect(compareTwoStrings('', '')).toBe(1);
  });
});

describe('createPersistedState', () => {
  it('restores and saves only configured paths', () => {
    const storage = {
      getItem: vi.fn(() => JSON.stringify({
        settings: { theme: 'dark' },
        plex: { user: { id: 'saved-user' }, ignored: 'discard me' },
        ignored: true,
      })),
      setItem: vi.fn(),
    };
    let subscriber;
    const store = {
      state: {
        settings: { theme: 'light', density: 'comfortable' },
        plex: { user: null, ignored: 'keep me' },
        ignored: false,
      },
      replaceState: vi.fn((state) => {
        store.state = state;
      }),
      subscribe: vi.fn((callback) => {
        subscriber = callback;
      }),
    };

    createPersistedState({
      paths: ['settings', 'plex.user'],
      storage,
    })(store);

    expect(store.state).toEqual({
      settings: { theme: 'dark', density: 'comfortable' },
      plex: { user: { id: 'saved-user' }, ignored: 'keep me' },
      ignored: false,
    });

    store.state.settings.theme = 'contrast';
    subscriber({}, store.state);

    expect(JSON.parse(storage.setItem.mock.calls[0][1])).toEqual({
      settings: { theme: 'contrast', density: 'comfortable' },
      plex: { user: { id: 'saved-user' } },
    });
  });

  it('keeps usable module defaults when a saved container has the wrong shape', () => {
    const store = {
      state: {
        settings: { sound: true }, servers: {}, blocked: [], listView: false,
      },
      replaceState: (state) => { store.state = state; },
      subscribe: vi.fn(),
    };
    createPersistedState({
      paths: ['settings', 'servers', 'blocked', 'listView'],
      storage: { getItem: () => '{"settings":null,"servers":[],"blocked":{},"listView":true}' },
    })(store);
    expect(store.state).toEqual({
      settings: { sound: true }, servers: {}, blocked: [], listView: true,
    });
  });

  it('prevents a stale tab from restoring the signed-out account on its next mutation', () => {
    let saved = JSON.stringify({ plex: { token: 'fixture' }, selectedServer: 'one' });
    const storage = {
      getItem: () => saved,
      setItem: (_key, value) => { saved = value; },
    };
    const newTab = () => {
      const tab = {
        state: { plex: { token: null }, selectedServer: null },
        replaceState: (value) => { tab.state = value; },
        subscribe: (fn) => { tab.save = () => fn({}, tab.state); },
      };
      createPersistedState({ paths: ['plex.token', 'selectedServer'], accountPath: 'plex.token', storage })(tab);
      return tab;
    };
    const viewing = newTab();
    const signingOut = newTab();
    signingOut.state.plex.token = null;
    signingOut.state.selectedServer = null;
    signingOut.save();
    viewing.state.selectedServer = 'two';
    viewing.save();
    expect(newTab().state).toEqual({ plex: { token: null }, selectedServer: null });

    const signingIn = newTab();
    signingIn.state.plex.token = 'new-account-fixture';
    signingIn.save();
    signingIn.state.selectedServer = 'new-server';
    signingIn.save();
    viewing.save();
    expect(newTab().state).toEqual(signingIn.state);
  });

  it('ignores malformed stored JSON', () => {
    const store = {
      state: { settings: { theme: 'light' } },
      replaceState: vi.fn(),
      subscribe: vi.fn(),
    };

    createPersistedState({
      paths: ['settings'],
      storage: {
        getItem: () => '{not-json',
        setItem: vi.fn(),
      },
    })(store);

    expect(store.replaceState).not.toHaveBeenCalled();
    expect(store.subscribe).toHaveBeenCalledOnce();
  });

  it('keeps mutations working when browser storage rejects writes', () => {
    let subscriber;
    const store = {
      state: { settings: { theme: 'light' } },
      replaceState: vi.fn(),
      subscribe: vi.fn((callback) => {
        subscriber = callback;
      }),
    };

    createPersistedState({
      paths: ['settings'],
      storage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(() => {
          throw new Error('storage quota exceeded');
        }),
      },
    })(store);

    expect(() => subscriber({}, store.state)).not.toThrow();
  });

  it('disables persistence when acquiring browser storage throws', () => {
    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const store = {
      state: { settings: { theme: 'light' } },
      replaceState: vi.fn(),
      subscribe: vi.fn(),
    };

    try {
      expect(() => createPersistedState({ paths: ['settings'] })(store)).not.toThrow();
      expect(store.replaceState).not.toHaveBeenCalled();
      expect(store.subscribe).not.toHaveBeenCalled();
    } finally {
      storageSpy.mockRestore();
    }
  });

  it('omits unsafe paths without changing object prototypes', () => {
    const originalObjectPrototype = Object.getPrototypeOf({});
    const storage = {
      getItem: vi.fn(() => JSON.stringify(JSON.parse(`{
        "settings": { "theme": "stored" },
        "__proto__": { "polluted": true },
        "nested": {
          "constructor": { "polluted": true },
          "prototype": { "polluted": true }
        }
      }`))),
      setItem: vi.fn(),
    };
    let subscriber;
    const store = {
      state: {
        settings: { theme: 'current' },
        nested: { retained: true },
      },
      replaceState: vi.fn((state) => {
        store.state = state;
      }),
      subscribe: vi.fn((callback) => {
        subscriber = callback;
      }),
    };

    createPersistedState({
      paths: [
        'settings',
        '__proto__.polluted',
        'nested.constructor.polluted',
        'nested.prototype.polluted',
      ],
      storage,
    })(store);

    expect(store.state).toEqual({
      settings: { theme: 'stored' },
      nested: { retained: true },
    });
    expect(Object.getPrototypeOf(store.state)).toBe(originalObjectPrototype);
    expect(Object.getPrototypeOf(store.state.nested)).toBe(originalObjectPrototype);
    expect(Object.prototype).not.toHaveProperty('polluted');

    subscriber({}, store.state);

    expect(JSON.parse(storage.setItem.mock.calls[0][1])).toEqual({
      settings: { theme: 'stored' },
    });
    expect(Object.getPrototypeOf(store.state)).toBe(originalObjectPrototype);
    expect(Object.getPrototypeOf(store.state.nested)).toBe(originalObjectPrototype);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});
