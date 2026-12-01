const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// The generated dist module does not exist until build:server runs.
// eslint-disable-next-line import-x/extensions
const { createState } = require('../packages/syncloungeserver/dist/socketserver/state.js');

describe('socket server room state', () => {
  it('projects playing timestamps at the media rate during both network legs', (t) => {
    let now = 10000;
    t.mock.method(Date, 'now', () => now);
    const state = createState();
    state.createRoom({ id: 'room', hostId: 'host' });
    for (const socketId of ['host', 'guest']) {
      state.initSocketLatencyData(socketId);
      state.generateAndSetSocketLatencySecret(socketId);
      now += 200;
      state.updateSocketLatency(socketId);
      state.addUserToRoom({ socketId, roomId: 'room', desiredUsername: socketId });
    }

    for (const playbackRate of [0, 0.5, 1, 2]) {
      state.updateUserPlayerState({
        socketId: 'host', state: 'playing', time: 1000, duration: 10000, playbackRate,
      });
      now += 300;
      const { users } = state.getJoinData({ roomId: 'room', socketId: 'guest' });
      assert.equal(users.host.time, 1000 + (100 + 300 + 100) * playbackRate);
    }
  });

  it('allocates duplicate usernames when an existing similar name has a non-numeric suffix', () => {
    const state = createState();
    const roomId = `username-${Date.now()}-${Math.random()}`;
    state.createRoom({
      id: roomId,
      isPartyPausingEnabled: true,
      isAutoHostEnabled: false,
      hostId: 'socket-1',
    });

    state.addUserToRoom({
      socketId: 'socket-1',
      roomId,
      desiredUsername: 'Alice',
      thumb: '',
      playerProduct: 'test',
    });
    state.addUserToRoom({
      socketId: 'socket-2',
      roomId,
      desiredUsername: 'Alice(foo)',
      thumb: '',
      playerProduct: 'test',
    });

    assert.doesNotThrow(() => {
      state.addUserToRoom({
        socketId: 'socket-3',
        roomId,
        desiredUsername: 'Alice',
        thumb: '',
        playerProduct: 'test',
      });
    });
    assert.equal(state.getRoomUserData('socket-3').username, 'Alice(1)');
  });
});
