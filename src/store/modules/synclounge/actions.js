import { CAF } from 'caf';
import hostPlaybackNotice from '@/utils/hostPlaybackNotice';
import { abortable, throwIfAborted } from '@/utils/cancellation';
import eventhandlers from '@/store/modules/synclounge/eventhandlers';
import { combineUrl, combineRelativeUrlParts } from '@/utils/combineurl';
import { fetchJson } from '@/utils/fetchutils';
import {
  open, close, on, off, waitForEvent, isConnected, hasSocket, emit,
} from '@/socket';
import notificationSound from '@/assets/sounds/notification_simple-01.wav';

const notificationAudio = new Audio(notificationSound);
const DEFAULT_SOCKET_EVENT_TIMEOUT = 15000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const getSocketEventTimeout = (rootGetters) => {
  const configuredTimeout = rootGetters.GET_CONFIG?.socket_event_timeout;
  return Number.isSafeInteger(configuredTimeout)
    && configuredTimeout > 0
    && configuredTimeout <= MAX_TIMEOUT_MS
    ? configuredTimeout
    : DEFAULT_SOCKET_EVENT_TIMEOUT;
};

let manualSyncRevision = 0;
let retriedGuestStartup = null;

// A guest can fail before a player exists. Keep these room diagnostics free of
// titles, server identifiers, URLs and exception strings.
const reportGuestStartup = (event) => {
  if (isConnected()) emit({ eventName: 'playbackDiagnostic', data: { event } });
};

const selectHostCopy = async ({ getters, rootGetters, dispatch }, signal) => {
  const room = getters.GET_ROOM;
  const hostId = getters.GET_HOST_ID;
  const { media } = getters.GET_HOST_USER;
  const ensureCurrent = () => {
    throwIfAborted(signal);
    if (room !== getters.GET_ROOM || hostId !== getters.GET_HOST_ID
      || media !== getters.GET_HOST_USER?.media) throw new DOMException('Host changed', 'AbortError');
  };
  const needsStartup = !rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA']
    || rootGetters['slplayer/GET_MASK_PLAYER_STATE'];
  if (needsStartup) reportGuestStartup('guest-media-lookup');
  let match;
  try {
    match = await abortable(dispatch('plexservers/FIND_BEST_MEDIA_MATCH', {
      ...media, signal,
    }, { root: true }), signal);
  } catch (error) {
    ensureCurrent();
    reportGuestStartup('guest-media-lookup-failed');
    throw error;
  }
  ensureCurrent();
  if (!match) {
    const server = rootGetters['plexservers/GET_PLEX_SERVER']?.(media.machineIdentifier);
    const enabled = rootGetters['plexservers/IS_PLEX_SERVER_ENABLED']?.(media.machineIdentifier);
    const notice = hostPlaybackNotice(getters.GET_HOST_USER, server, enabled);
    reportGuestStartup(notice.event);
    return { reason: `${notice.title}. ${notice.text}` };
  }
  if (!rootGetters['plexclients/IS_THIS_MEDIA_PLAYING'](match)) {
    reportGuestStartup('guest-media-start');
    try {
      await abortable(dispatch('PLAY_MEDIA_AND_SYNC_TIME', { ...match, signal }), signal);
    } catch (error) {
      ensureCurrent();
      reportGuestStartup('guest-media-start-failed');
      throw error;
    }
    ensureCurrent();
    return { started: true };
  }
  return { started: false };
};

// Hold the requested party-pause state until the host confirms the matching command.
let pendingPartyPause = null;
let pendingPartyPauseFallbackTimeout = null;
const clearPendingPartyPause = () => {
  if (pendingPartyPauseFallbackTimeout != null) {
    clearTimeout(pendingPartyPauseFallbackTimeout);
    pendingPartyPauseFallbackTimeout = null;
  }
  pendingPartyPause = null;
};

// Cooldown after buffering ends — prevents aggressive sync from causing rebuffering loop.
// The periodic 5s poll will handle sync after the player stabilizes.
let lastBufferingEndTime = null;
let wasBuffering = false;
const POST_BUFFERING_COOLDOWN_MS = 5000;

const isRecoveringFromBuffering = (state) => {
  if (state === 'stopped') {
    wasBuffering = false;
    lastBufferingEndTime = null;
    return false;
  }
  if (state === 'buffering') {
    wasBuffering = true;
    return true;
  }
  if (wasBuffering) {
    wasBuffering = false;
    lastBufferingEndTime = Date.now();
  }
  return lastBufferingEndTime != null
    && Date.now() - lastBufferingEndTime < POST_BUFFERING_COOLDOWN_MS;
};

// Visibility change handler reference for cleanup in DISCONNECT
let visibilityChangeHandler = null;
let roomJoinRevision = 0;
const beginRoomJoin = () => {
  roomJoinRevision += 1;
  return roomJoinRevision;
};
const ensureRoomJoinCurrent = (revision) => {
  if (revision !== roomJoinRevision) {
    throw new DOMException('Room join was superseded', 'AbortError');
  }
};
const invalidateRoomJoin = ({ commit }) => {
  const revision = beginRoomJoin();
  commit('SET_JOIN_SYNC_IN_PROGRESS', false);
  commit('SET_ROOM_JOIN_PENDING', false);
  return revision;
};

export default {
  INVALIDATE_ROOM_JOIN: invalidateRoomJoin,

  CONNECT_AND_JOIN_ROOM: async ({ dispatch }, { revision = beginRoomJoin(), ...options } = {}) => {
    try {
      ensureRoomJoinCurrent(revision);
      await dispatch('ESTABLISH_SOCKET_CONNECTION', { revision });
      ensureRoomJoinCurrent(revision);
      await dispatch('JOIN_ROOM_AND_INIT', { ...options, revision });
      ensureRoomJoinCurrent(revision);
    } catch (error) {
      ensureRoomJoinCurrent(revision);
      if (error.name !== 'AbortError') await dispatch('DISCONNECT', { revision });
      ensureRoomJoinCurrent(revision);
      throw error;
    }
  },

  SET_AND_CONNECT_AND_JOIN_ROOM: async (
    { commit, dispatch, rootGetters = {} },
    { server, room, syncOnJoin = true },
  ) => {
    const revision = beginRoomJoin();
    commit('SET_ROOM_JOIN_PENDING', true);
    try {
      await dispatch('DISCONNECT_IF_CONNECTED', { revision });
      ensureRoomJoinCurrent(revision);

      commit('SET_SERVER', server);
      commit('SET_ROOM', room);

      if (rootGetters['plex/GET_PLEX_AUTH_TOKEN']) {
        await dispatch('plex/FETCH_PLEX_USER', null, { root: true });
        ensureRoomJoinCurrent(revision);
        await dispatch('plex/FETCH_PLEX_DEVICES', null, { root: true });
        ensureRoomJoinCurrent(revision);
      }

      return await dispatch('CONNECT_AND_JOIN_ROOM', { syncOnJoin, revision });
    } catch (error) {
      ensureRoomJoinCurrent(revision);
      throw error;
    } finally {
      if (revision === roomJoinRevision) commit('SET_ROOM_JOIN_PENDING', false);
    }
  },

  DISCONNECT_IF_CONNECTED: async ({ dispatch }, options) => {
    if (options) ensureRoomJoinCurrent(options.revision);
    if (isConnected() || hasSocket()) {
      await dispatch('DISCONNECT', options);
    }
  },

  ESTABLISH_SOCKET_CONNECTION: async ({
    getters, rootGetters, commit, dispatch,
  }, { revision = beginRoomJoin() } = {}) => {
    ensureRoomJoinCurrent(revision);
    await dispatch('DISCONNECT_IF_CONNECTED', { revision });
    ensureRoomJoinCurrent(revision);
    const properBase = new URL(getters.GET_SERVER || '/', window.location.origin);

    const url = combineUrl('socket.io', properBase.toString());
    console.log('ESTABLISH_SOCKET_CONNECTION', url.toString());

    const { id } = await open(url.origin, {
      path: url.pathname,
      auth: url.origin === window.location.origin && rootGetters.GET_CONFIG?.authentication?.mechanism === 'plex'
        ? { plexToken: rootGetters['plex/GET_PLEX_AUTH_TOKEN'] } : {},
      transports: ['websocket', 'polling'],
    });

    ensureRoomJoinCurrent(revision);
    commit('SET_SOCKET_ID', id);

    // Wait for initial slPing
    // Doing it this way rather than adding the normal listener because there is no guarentee on
    // the order of event handlers so, if I did a one time listener for slping just to wait, that
    // handler might be fired first, which means it will do stuff before actually responding to the
    // ping(which the normal handler does). I am not very happy with this but I don't know of a easy
    // better way atm. Maybe reactive streams in the future, but that's a bit over my head now
    const eventTimeout = getSocketEventTimeout(rootGetters);
    const secret = await waitForEvent('slPing', eventTimeout);
    ensureRoomJoinCurrent(revision);

    // Explicitly handling the slping because we haven't registered the events yet
    await dispatch('HANDLE_SLPING', secret);
    ensureRoomJoinCurrent(revision);
    await dispatch('ADD_EVENT_HANDLERS');
    ensureRoomJoinCurrent(revision);
  },

  JOIN_ROOM: async ({ getters, rootGetters, dispatch }, { revision = roomJoinRevision } = {}) => {
    ensureRoomJoinCurrent(revision);
    const joinPlayerData = await dispatch(
      'plexclients/FETCH_JOIN_PLAYER_DATA',
      null,
      { root: true },
    );

    ensureRoomJoinCurrent(revision);

    emit({
      eventName: 'join',
      data: {
        roomId: getters.GET_ROOM,
        desiredUsername: getters.GET_DISPLAY_USERNAME,
        desiredPartyPausingEnabled: getters.IS_PARTY_PAUSING_ENABLED,
        desiredAutoHostEnabled: getters.IS_AUTO_HOST_ENABLED,
        thumb: rootGetters['plex/GET_PLEX_USER'].thumb,
        syncFlexibility: rootGetters['settings/GET_SYNCFLEXIBILITY'],
        ...joinPlayerData,
      },
    });

    const eventTimeout = getSocketEventTimeout(rootGetters);
    const { success, error, ...rest } = await waitForEvent('joinResult', eventTimeout);
    ensureRoomJoinCurrent(revision);
    if (!success) {
      throw new Error(error);
    }

    return rest;
  },

  JOIN_ROOM_AND_INIT: async ({
    getters, rootGetters, dispatch, commit,
  }, { syncOnJoin = true, reconnecting = false, revision = beginRoomJoin() } = {}) => {
    // Note: this is also called on rejoining, so be careful not to register handlers twice
    // or duplicate tasks
    ensureRoomJoinCurrent(revision);
    const roomFieldRevisions = { ...getters.GET_ROOM_FIELD_REVISIONS };
    const hasNewRoomField = (field) => (getters.GET_ROOM_FIELD_REVISIONS?.[field] || 0)
      !== (roomFieldRevisions[field] || 0);
    const joinStartRevision = getters.GET_USER_EVENT_REVISION || 0;
    const presetRevision = getters.GET_SYNC_PRESET_REVISION || 0;
    const {
      user: { id, ...rest }, users, isPartyPausingEnabled, isAutoHostEnabled, hostId, syncPreset,
    } = await dispatch('JOIN_ROOM', { revision });
    ensureRoomJoinCurrent(revision);
    clearPendingPartyPause();
    // Preserve host transitions received while the join snapshot was pending.
    if (!hasNewRoomField('host')) await dispatch('CLEAR_HOST_GRACE_PERIOD');
    ensureRoomJoinCurrent(revision);
    if (!hasNewRoomField('host')) await dispatch('CLEAR_HOST_RESTORE_PENDING');
    ensureRoomJoinCurrent(revision);
    const timeline = await dispatch('plexclients/FETCH_TIMELINE_POLL_DATA_CACHE', null, { root: true });
    ensureRoomJoinCurrent(revision);
    const updatedAt = Date.now();
    const currentUsers = getters.GET_USERS;
    const eventRevisions = getters.GET_USER_EVENT_REVISIONS || {};

    if (!hasNewRoomField('host')) commit('SET_HOST_ID', hostId);

    // Apply the snapshot without discarding socket events processed while JOIN_ROOM was pending.
    commit('SET_USERS', Object.fromEntries(
      [
        ...Object.entries(users)
          .filter(([socketId]) => {
            const membershipChanged = eventRevisions[socketId]?.membership > joinStartRevision;
            return !membershipChanged || currentUsers[socketId];
          })
          .map(([socketId, data]) => {
            const current = currentUsers[socketId];
            const revisions = eventRevisions[socketId] || {};
            const membershipChanged = revisions.membership > joinStartRevision;
            const receivedPlayerUpdate = revisions.player > joinStartRevision;
            const receivedMediaUpdate = revisions.media > joinStartRevision;
            const receivedSyncFlexibilityUpdate = revisions.syncFlexibility > joinStartRevision;
            return [socketId, {
              ...(membershipChanged ? current : data),
              ...(receivedPlayerUpdate ? {
                state: current.state,
                time: current.time,
                duration: current.duration,
                playbackRate: current.playbackRate,
              } : {}),
              ...(receivedMediaUpdate ? { media: current.media } : {}),
              ...(receivedSyncFlexibilityUpdate
                ? { syncFlexibility: current.syncFlexibility }
                : {}),
              updatedAt: membershipChanged || receivedPlayerUpdate
                ? current.updatedAt
                : updatedAt,
            }];
          }),
        ...Object.entries(currentUsers)
          .filter(([socketId]) => !users[socketId]
            && eventRevisions[socketId]?.membership > joinStartRevision),
      ],
    ));
    commit('RESET_USER_EVENTS');

    // Add ourselves to user list
    commit('SET_USER', {
      id,
      data: {
        ...rest,
        thumb: rootGetters['plex/GET_PLEX_USER'].thumb,
        media: rootGetters['plexclients/GET_ACTIVE_MEDIA_POLL_METADATA'],
        playerProduct: rootGetters['plexclients/GET_CHOSEN_CLIENT']?.product,
        syncFlexibility: rootGetters['settings/GET_SYNCFLEXIBILITY'],
        updatedAt,
        ...timeline,
      },
    });

    if ((getters.GET_SYNC_PRESET_REVISION || 0) === presetRevision) {
      commit('SET_SYNC_PRESET', syncPreset ?? null);
    }
    if (!hasNewRoomField('partyPause')) {
      commit('SET_IS_PARTY_PAUSING_ENABLED', isPartyPausingEnabled);
    }
    if (!hasNewRoomField('autoHost')) commit('SET_IS_AUTO_HOST_ENABLED', isAutoHostEnabled);
    commit('SET_IS_IN_ROOM', true);
    await dispatch('SEND_SYNC_FLEXIBILITY_UPDATE');
    ensureRoomJoinCurrent(revision);

    if (!reconnecting) {
      await dispatch('DISPLAY_NOTIFICATION', {
        text: 'Joined room',
        color: 'success',
      }, { root: true });
      ensureRoomJoinCurrent(revision);
    }

    if (!getters.AM_I_HOST && getters.GET_HOST_USER?.media) {
      if (!syncOnJoin) reportGuestStartup('guest-joined-browsing');
      else if (!rootGetters['settings/GET_AUTOPLAY']) reportGuestStartup('guest-autoplay-off');
    }

    if (syncOnJoin) {
      commit('SET_JOIN_SYNC_IN_PROGRESS', true);
      try {
        await dispatch('SYNC_MEDIA_AND_PLAYER_STATE');
      } finally {
        if (revision === roomJoinRevision) commit('SET_JOIN_SYNC_IN_PROGRESS', false);
      }
      ensureRoomJoinCurrent(revision);

      // Schedule a delayed re-sync to catch up after initial media load settles
      setTimeout(() => {
        if (revision === roomJoinRevision && getters.IS_IN_ROOM) {
          dispatch('SYNC_MEDIA_AND_PLAYER_STATE');
        }
      }, 2000);
    }

    // Room maintenance must also run after a browse-only join.
    dispatch('START_SYNC_POLL_INTERVAL');

    // Re-sync when the tab becomes visible again (Chrome pauses video in background tabs)
    if (visibilityChangeHandler) {
      document.removeEventListener('visibilitychange', visibilityChangeHandler);
    }
    visibilityChangeHandler = () => {
      if (document.visibilityState === 'visible' && getters.IS_IN_ROOM && !getters.AM_I_HOST) {
        dispatch('SYNC_PLAYER_STATE');
      }
    };
    document.addEventListener('visibilitychange', visibilityChangeHandler);
  },

  DISCONNECT: async ({ commit, dispatch }, { revision = invalidateRoomJoin({ commit }) } = {}) => {
    if (revision !== roomJoinRevision) return;
    commit('SET_JOIN_SYNC_IN_PROGRESS', false);
    isRecoveringFromBuffering('stopped');
    await dispatch('plexclients/CANCEL_PLAY_MEDIA', null, { root: true });
    if (revision !== roomJoinRevision) return;
    await dispatch('INVALIDATE_PARTY_PAUSE_COMMANDS');
    if (revision !== roomJoinRevision) return;
    clearPendingPartyPause();
    await dispatch('CANCEL_IN_PROGRESS_SYNC');
    if (revision !== roomJoinRevision) return;
    await dispatch('CANCEL_UPNEXT');
    if (revision !== roomJoinRevision) return;
    await dispatch('STOP_SYNC_POLL_INTERVAL');
    if (revision !== roomJoinRevision) return;

    // Clean up visibilitychange handler
    if (visibilityChangeHandler) {
      document.removeEventListener('visibilitychange', visibilityChangeHandler);
      visibilityChangeHandler = null;
    }

    // Clean up host grace period timer
    await dispatch('CLEAR_HOST_GRACE_PERIOD');
    if (revision !== roomJoinRevision) return;
    await dispatch('CLEAR_HOST_RESTORE_PENDING');
    if (revision !== roomJoinRevision) return;

    close();
    commit('SET_IS_IN_ROOM', false);
    commit('SET_USERS', {});
    commit('RESET_USER_EVENTS');
    commit('SET_HOST_ID', null);
    commit('SET_SERVER', null);
    commit('SET_ROOM', null);
    commit('SET_SOCKET_ID', null);
    commit('CLEAR_MESSAGES');
    commit('SET_MESSAGES_USER_CACHE', {});
    commit('SET_IS_PARTY_PAUSING_ENABLED', null);
    commit('SET_IS_AUTO_HOST_ENABLED', null);
    commit('SET_SYNC_PRESET', null);
  },

  SEND_MESSAGE: async ({ dispatch, getters }, msg) => {
    if (!isConnected()) {
      throw new Error('Cannot send message: not connected');
    }

    await dispatch('ADD_MESSAGE_AND_CACHE', {
      senderId: getters.GET_SOCKET_ID,
      text: msg,
    });

    emit({
      eventName: 'sendMessage',
      data: msg,
    });
  },

  TRANSFER_HOST: (context, id) => {
    emit({
      eventName: 'transferHost',
      data: id,
    });
  },

  SEND_SET_PARTY_PAUSING_ENABLED: (context, value) => {
    emit({
      eventName: 'setPartyPausingEnabled',
      data: value,
    });
  },

  SEND_SET_AUTO_HOST_ENABLED: (context, value) => {
    emit({
      eventName: 'setAutoHostEnabled',
      data: value,
    });
  },

  sendPartyPause: async ({ getters, dispatch }, isPause) => {
    if (!getters.AM_I_HOST && getters.IS_PARTY_PAUSING_ENABLED) {
      await dispatch('MARK_PARTY_PAUSE_RECEIVED', { isPause, requestId: null });
      emit({
        eventName: 'partyPause',
        data: isPause,
      });
    }
  },

  MARK_PARTY_PAUSE_RECEIVED: (context, { isPause, requestId }) => {
    clearPendingPartyPause();
    pendingPartyPause = {
      requestId,
      state: isPause ? 'paused' : 'playing',
    };

    // Preserve legacy-server behavior while preventing a missing current-server ack
    // from suppressing synchronization indefinitely.
    pendingPartyPauseFallbackTimeout = setTimeout(
      clearPendingPartyPause,
      requestId ? 30000 : 5000,
    );
  },

  CLEAR_PENDING_PARTY_PAUSE: () => {
    clearPendingPartyPause();
  },

  ACKNOWLEDGE_PARTY_PAUSE: (context, requestId) => {
    if (!requestId || pendingPartyPause?.requestId !== requestId) {
      return false;
    }
    clearPendingPartyPause();
    return true;
  },

  SEND_PARTY_PAUSE_ACK: (context, requestId) => {
    if (requestId) {
      emit({
        eventName: 'partyPauseAck',
        data: { requestId },
      });
    }
  },

  FETCH_SERVERS_HEALTH: async ({ rootGetters, commit }) => {
    const start = Date.now();
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, rootGetters.GET_CONFIG.socket_server_health_timeout);

    const results = await Promise.allSettled(
      rootGetters.GET_CONFIG.servers.map(async ({ url }) => [
        url,
        {
          ...await fetchJson(
            combineRelativeUrlParts(url, 'health'),
            null,
            { signal: controller.signal },
          ),
          latency: Date.now() - start,
        },
      ]),
    );

    clearTimeout(timeout);

    const aliveServerHealths = Object.fromEntries(
      results.filter((result) => result.status === 'fulfilled')
        .map(({ value }) => value),
    );

    commit('SET_SERVERS_HEALTH', aliveServerHealths);
  },

  REMOVE_EVENT_HANDLERS: () => {
    const eventNames = [
      'userJoined', 'userLeft', 'newHost', 'newMessage', 'slPing',
      'playerStateUpdate', 'mediaUpdate', 'syncFlexibilityUpdate',
      'participantHealth', 'setSyncPreset', 'setPartyPausingEnabled', 'setAutoHostEnabled', 'partyPause',
      'partyPauseAck', 'disconnect', 'connect', 'kicked',
    ];
    eventNames.forEach((eventName) => off({ eventName }));
  },

  ADD_EVENT_HANDLERS: ({ dispatch }) => {
    // Remove any existing listeners first to prevent duplicates on reconnect
    dispatch('REMOVE_EVENT_HANDLERS');

    const makeHandler = (action) => (data) => dispatch(action, data);

    const registerListener = ({ eventName, action }) => on({
      eventName,
      handler: makeHandler(action),
    });

    registerListener({ eventName: 'userJoined', action: 'HANDLE_USER_JOINED' });
    registerListener({ eventName: 'userLeft', action: 'HANDLE_USER_LEFT' });
    registerListener({ eventName: 'newHost', action: 'HANDLE_NEW_HOST' });
    registerListener({ eventName: 'newMessage', action: 'ADD_MESSAGE_AND_CACHE_AND_NOTIFY' });
    registerListener({ eventName: 'slPing', action: 'HANDLE_SLPING' });
    registerListener({ eventName: 'playerStateUpdate', action: 'HANDLE_PLAYER_STATE_UPDATE' });
    registerListener({ eventName: 'mediaUpdate', action: 'HANDLE_MEDIA_UPDATE' });
    registerListener({
      eventName: 'syncFlexibilityUpdate',
      action: 'HANDLE_SYNC_FLEXIBILITY_UPDATE',
    });
    registerListener({
      eventName: 'setPartyPausingEnabled',
      action: 'HANDLE_SET_PARTY_PAUSING_ENABLED',
    });

    registerListener({
      eventName: 'setAutoHostEnabled',
      action: 'HANDLE_SET_AUTO_HOST_ENABLED',
    });
    registerListener({ eventName: 'participantHealth', action: 'HANDLE_PARTICIPANT_HEALTH' });
    registerListener({ eventName: 'setSyncPreset', action: 'HANDLE_SYNC_PRESET' });
    registerListener({ eventName: 'partyPause', action: 'HANDLE_PARTY_PAUSE' });
    registerListener({ eventName: 'partyPauseAck', action: 'HANDLE_PARTY_PAUSE_ACK' });
    registerListener({ eventName: 'disconnect', action: 'HANDLE_DISCONNECT' });
    registerListener({ eventName: 'connect', action: 'HANDLE_RECONNECT' });
    registerListener({ eventName: 'kicked', action: 'HANDLE_KICKED' });
  },

  CANCEL_UPNEXT: ({ getters, commit }) => {
    if (getters.GET_UPNEXT_TIMEOUT_ID != null) {
      clearTimeout(getters.GET_UPNEXT_TIMEOUT_ID);
      commit('SET_UPNEXT_TIMEOUT_ID', null);
    }
  },

  DISPLAY_UPNEXT: async ({ rootGetters, dispatch, commit }) => {
    console.debug('DISPLAY_UPNEXT');
    if (rootGetters['plexclients/ACTIVE_PLAY_QUEUE_NEXT_ITEM_EXISTS']) {
      commit(
        'SET_UP_NEXT_POST_PLAY_DATA',
        await dispatch(
          'plexclients/FETCH_METADATA_OF_PLAY_QUEUE_ITEM',
          rootGetters['plexclients/GET_ACTIVE_PLAY_QUEUE'].Metadata[
            rootGetters['plexclients/GET_ACTIVE_PLAY_QUEUE'].playQueueSelectedItemOffset + 1],
          { root: true },
        ),
        { root: true },
      );
    }

    commit('SET_UP_NEXT_TRIGGERED', true);
  },

  SCHEDULE_UPNEXT: async ({ rootGetters, dispatch, commit }, playerState) => {
    if (playerState.duration && !Number.isNaN(playerState.time)) {
      const timeUntilUpnextTrigger = playerState.duration - playerState.time
        - rootGetters.GET_CONFIG.synclounge_upnext_trigger_time_from_end;

      // If already past the trigger point, show immediately
      if (timeUntilUpnextTrigger <= 0) {
        dispatch('DISPLAY_UPNEXT');
        return;
      }

      console.debug('SCHEDULE_UPNEXT', timeUntilUpnextTrigger);
      commit('SET_UPNEXT_TIMEOUT_ID', setTimeout(
        () => dispatch('DISPLAY_UPNEXT'),
        timeUntilUpnextTrigger,
      ));
    }
  },

  CALC_IS_IN_UPNEXT_REGION: async ({ rootGetters }, playerState) => playerState.duration
    && playerState.time
      && (playerState.duration - playerState.time)
        < rootGetters.GET_CONFIG.synclounge_upnext_trigger_time_from_end,

  PROCESS_UPNEXT: async ({
    getters, rootGetters, dispatch,
  }, playerState) => {
    // Cancel any timers because the state has changed and previous is now invalid
    await dispatch('CANCEL_UPNEXT');

    // Check if we need to activate the upnext feature
    if (getters.AM_I_HOST && playerState.state !== 'stopped'
      && !rootGetters.GET_UP_NEXT_POST_PLAY_DATA) {
      // If in region and not already scheduled
      if (await dispatch('CALC_IS_IN_UPNEXT_REGION', playerState)) {
        if (!getters.GET_UP_NEXT_TRIGGERED) {
          // Display upnext immediately
          await dispatch('DISPLAY_UPNEXT');
        }
      } else if (playerState.state === 'playing') {
        await dispatch('SCHEDULE_UPNEXT', playerState);
      }
    }
  },

  PROCESS_PLAYER_STATE_UPDATE: async ({ getters, dispatch, commit }, options) => {
    const noSync = typeof options === 'object' ? options?.noSync : options;
    const userInitiatedSeek = options?.userInitiatedSeek === true;
    if (!getters.IS_IN_ROOM || !isConnected()) return;

    const playerState = await dispatch(
      'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE',
      null,
      { root: true },
    );

    const inPostBufferingCooldown = isRecoveringFromBuffering(playerState.state);

    commit('SET_USER_PLAYER_STATE', {
      ...playerState,
      id: getters.GET_SOCKET_ID,
    });

    emit({
      eventName: 'playerStateUpdate',
      data: { ...playerState, userInitiatedSeek },
    });

    await dispatch('PROCESS_UPNEXT', playerState);

    if (playerState.state === 'buffering') return;

    if (!noSync && !getters.IS_JOIN_SYNC_IN_PROGRESS && !inPostBufferingCooldown) {
      await dispatch('SYNC_PLAYER_STATE');
    } else if (inPostBufferingCooldown) {
      console.debug('PROCESS_PLAYER_STATE_UPDATE: skipping sync during post-buffering cooldown');
    }
  },

  PUBLISH_CANCELLED_PLAYBACK: ({ getters, commit }) => {
    const id = getters.GET_SOCKET_ID;
    if (!getters.IS_IN_ROOM || !isConnected() || !getters.GET_USER(id)) return;
    const playerState = {
      state: 'stopped', time: 0, duration: 0, playbackRate: 0,
    };
    commit('SET_USER_MEDIA', { id, media: null });
    commit('SET_USER_PLAYER_STATE', { id, ...playerState });
    // Synchronous publication cannot arrive after a newer local play request's update.
    emit({
      eventName: 'mediaUpdate',
      data: {
        media: null, roomPreview: null, ...playerState, userInitiated: false,
      },
    });
  },

  PROCESS_MEDIA_UPDATE: async ({
    dispatch, getters, commit, rootGetters,
  }, userInitiated) => {
    if (!getters.IS_IN_ROOM || !isConnected()) return;

    const playerState = await dispatch(
      'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE',
      null,
      { root: true },
    );

    if (playerState.state !== 'stopped') {
      if (rootGetters.GET_UP_NEXT_POST_PLAY_DATA) {
        commit('SET_UP_NEXT_POST_PLAY_DATA', null, { root: true });
      }
    }

    if (getters.GET_UP_NEXT_TRIGGERED) {
      commit('SET_UP_NEXT_TRIGGERED', false);
    }

    const isStopped = playerState.state === 'stopped';
    const media = isStopped
      ? null
      : rootGetters['plexclients/GET_ACTIVE_MEDIA_POLL_METADATA'];
    const roomPreview = isStopped
      ? null
      : rootGetters['plexclients/GET_ACTIVE_MEDIA_ROOM_PREVIEW'];

    commit('SET_USER_MEDIA', {
      id: getters.GET_SOCKET_ID,
      media,
    });

    commit('SET_USER_PLAYER_STATE', {
      ...playerState,
      id: getters.GET_SOCKET_ID,
    });

    emit({
      eventName: 'mediaUpdate',
      data: {
        media,
        roomPreview,
        ...playerState,
        userInitiated,
      },
    });

    await dispatch('PROCESS_UPNEXT', playerState);

    if (!userInitiated) {
      await dispatch('SYNC_PLAYER_STATE');
    }
  },

  ADD_MESSAGE_AND_CACHE_AND_NOTIFY: async ({ getters, dispatch }, msg) => {
    // Intercept force sync commands — don't display in chat, trigger sync instead
    if (msg.text && msg.text.startsWith('!forcesync')) {
      await dispatch('MANUAL_SYNC');
      return;
    }

    await dispatch('ADD_MESSAGE_AND_CACHE', msg);

    if (getters.ARE_SOUND_NOTIFICATIONS_ENABLED) {
      notificationAudio.play();
    }

    if (getters.ARE_NOTIFICATIONS_ENABLED) {
      if (Notification.permission !== 'granted') {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          return;
        }
      }

      const { username, thumb } = getters.GET_MESSAGES_USER_CACHE_USER(msg.senderId);

      // TODO: notifications don't work when on http. Maybe make alternative popup thing?
      // eslint-disable-next-line no-new
      new Notification(username, {
        body: msg.text,
        icon: thumb,
      });
    }
  },

  ADD_MESSAGE_AND_CACHE: ({ getters, commit }, msg) => {
    const { username, thumb } = getters.GET_USER(msg.senderId);
    if (!getters.GET_MESSAGES_USER_CACHE_USER(msg.senderId)) {
      // Cache user details so we can still display user avatar and username after user leaves

      commit('SET_MESSAGES_USER_CACHE_USER', {
        id: msg.senderId,
        data: {
          username, thumb,
        },
      });
    }

    commit('ADD_MESSAGE', {
      ...msg,
      time: Date.now(),
    });
  },

  CANCEL_IN_PROGRESS_SYNC: ({ getters, commit }) => {
    // TODO: if the slplayer is currently being initialized, wait for that to finish
    if (!getters.GET_SYNC_CANCEL_TOKEN) {
      return;
    }

    // If sync in progress, cancel it
    getters.GET_SYNC_CANCEL_TOKEN.abort('Sync cancelled');
    console.log('sync cancelled');
    commit('SET_SYNC_CANCEL_TOKEN', null);
  },

  MANUAL_SYNC: async ({
    getters, dispatch, commit, rootGetters,
  }, { notify = false } = {}) => {
    manualSyncRevision += 1;
    const revision = manualSyncRevision;
    let token;
    const unavailableReason = () => {
      if (!getters.IS_IN_ROOM || !isConnected()) {
        return 'Reconnect to your room before syncing.';
      }
      const host = getters.GET_HOST_USER;
      if (!host || !['playing', 'paused', 'buffering'].includes(host.state)
        || !Number.isFinite(host.time) || host.time < 0
        || (host.state === 'playing' && !Number.isFinite(host.updatedAt))) {
        return 'Wait for the host to start playback, then try syncing again.';
      }
      return null;
    };
    const finish = async (status, text) => {
      if (token && getters.GET_SYNC_CANCEL_TOKEN === token) commit('SET_SYNC_CANCEL_TOKEN', null);
      if (revision !== manualSyncRevision) return { status: 'cancelled' };
      if (notify && status !== 'cancelled') {
        await dispatch('DISPLAY_NOTIFICATION', {
          text: text || 'Synced', color: status === 'success' ? 'success' : 'error',
        }, { root: true });
      }
      return { status };
    };
    const initialReason = unavailableReason();
    if (initialReason) return finish('failure', initialReason);
    await dispatch('CANCEL_IN_PROGRESS_SYNC');
    if (revision !== manualSyncRevision) return { status: 'cancelled' };

    // eslint-disable-next-line new-cap
    token = new CAF.cancelToken();
    commit('SET_SYNC_CANCEL_TOKEN', token);
    const isCurrent = () => revision === manualSyncRevision
      && !token.signal.aborted && getters.GET_SYNC_CANCEL_TOKEN === token;
    const hostMedia = getters.GET_HOST_USER.media;
    const hostId = getters.GET_HOST_ID;
    const room = getters.GET_ROOM;
    const sameSelection = () => hostId === getters.GET_HOST_ID && room === getters.GET_ROOM
      && hostMedia === getters.GET_HOST_USER?.media;
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      token.abort('Manual sync timed out');
    }, 30000);
    try {
      const reasonBeforeSync = unavailableReason();
      if (reasonBeforeSync) return finish('failure', reasonBeforeSync);
      if (hostMedia && notify && !getters.AM_I_HOST
        && !rootGetters['plexclients/IS_THIS_MEDIA_PLAYING'](hostMedia)) {
        const { reason } = await selectHostCopy({ getters, dispatch, rootGetters }, token.signal);
        if (!isCurrent() || !sameSelection()) return finish('cancelled');
        if (reason) return finish('failure', reason);
      }
      await abortable(dispatch('plexclients/SYNC', token.signal, { root: true }), token.signal);
      if (!isCurrent()) return finish('cancelled');
      const reasonAfterSync = unavailableReason();
      if (reasonAfterSync) return finish('failure', reasonAfterSync);
      // Refresh stored time/updatedAt only after a completed sync.
      await dispatch('PROCESS_PLAYER_STATE_UPDATE', true);
    } catch (error) {
      if (timedOut) return finish('failure', 'Sync timed out. Check your Plex connection and try again.');
      if (!isCurrent() || error?.name === 'AbortError') return finish('cancelled');
      console.error('Error in manual sync:', error);
      return finish('failure', 'Could not sync. Please try again.');
    } finally {
      clearTimeout(deadline);
    }

    if (!isCurrent()) return finish('cancelled');
    const finalReason = unavailableReason();
    if (!finalReason && !sameSelection()) return finish('cancelled');
    return finish(finalReason ? 'failure' : 'success', finalReason);
  },

  FORCE_SYNC_ALL: async ({ dispatch }) => {
    emit({
      eventName: 'sendMessage',
      data: '!forcesync',
    });
    await dispatch('DISPLAY_NOTIFICATION', {
      text: 'Force sync sent to all users',
      color: 'success',
    }, { root: true });
  },

  SYNC_MEDIA_AND_PLAYER_STATE: async ({ getters, commit, dispatch }) => {
    if (getters.AM_I_HOST || getters.GET_SYNC_CANCEL_TOKEN || getters.IS_HOST_GRACE_PERIOD
      || getters.GET_HOST_RESTORE_PENDING_ID) {
      return;
    }

    /* This is data from the host, we should react to this data by potentially changing
        what we're playing or seeking to get back in sync with the host.

        We need to limit how ourself to make sure we dont hit the client too hard.
        We'll only fetch new data if our data is older than 1000ms.
        If we need to fetch new data, we'll do that and then decide
        if we need to seek or start playing something.
      */

    // eslint-disable-next-line new-cap
    const token = new CAF.cancelToken();
    token.kind = 'media';
    commit('SET_SYNC_CANCEL_TOKEN', token);

    // Safety timeout: abort if sync takes too long, preventing token deadlock
    const safetyTimeout = setTimeout(() => {
      if (!token.signal.aborted) {
        reportGuestStartup('guest-media-sync-timeout');
        console.warn('SYNC_MEDIA_AND_PLAYER_STATE: aborting after 30s safety timeout');
        token.abort('Sync safety timeout');
      }
    }, 30000);

    try {
      await abortable(dispatch('_SYNC_MEDIA_AND_PLAYER_STATE', token.signal), token.signal);
    } catch (e) {
      if (!token.signal.aborted) {
        console.error('Error in sync media logic:', e);
      }
    } finally {
      clearTimeout(safetyTimeout);
      // Only clear our own token. If a concurrent operation replaced it,
      // the new owner is responsible for their own cleanup.
      if (getters.GET_SYNC_CANCEL_TOKEN === token) {
        commit('SET_SYNC_CANCEL_TOKEN', null);
      }
    }
  },

  // Interal action without lock. Use the one with the lock to stop multiple syncs from happening
  // at once
  _SYNC_MEDIA_AND_PLAYER_STATE: async ({ getters, dispatch, rootGetters }, cancelSignal) => {
    if (!getters.GET_HOST_USER) {
      return;
    }
    throwIfAborted(cancelSignal);
    const hostId = getters.GET_HOST_ID;
    const room = getters.GET_ROOM;
    const { media } = getters.GET_HOST_USER;
    const ensureCurrent = () => {
      throwIfAborted(cancelSignal);
      if (hostId !== getters.GET_HOST_ID || room !== getters.GET_ROOM
        || media !== getters.GET_HOST_USER?.media) {
        throw new DOMException('Host selection changed', 'AbortError');
      }
    };
    console.debug('_SYNC_MEDIA_AND_PLAYER_STATE');
    const timeline = await dispatch(
      'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE',
      null,
      { root: true },
    );

    throwIfAborted(cancelSignal);
    // Host may have left the room during the await above — re-check before use
    const hostUser = getters.GET_HOST_USER;
    if (!hostUser) {
      return;
    }

    ensureCurrent();

    const stopIfNeeded = async () => {
      if (timeline.state !== 'stopped') {
        await dispatch('DISPLAY_NOTIFICATION', {
          text: 'The host pressed stop',
          color: 'info',
        }, { root: true });
        ensureCurrent();
        await dispatch('plexclients/PRESS_STOP', null, { root: true });
      }
    };

    if (!hostUser.media) {
      await stopIfNeeded();
      return;
    }

    if (rootGetters['settings/GET_AUTOPLAY']) {
      let selection;
      try {
        selection = await selectHostCopy({ getters, dispatch, rootGetters }, cancelSignal);
      } catch (error) {
        if (!getters.GET_HOST_USER && !cancelSignal?.aborted) return;
        throw error;
      }
      ensureCurrent();
      if (selection.reason) {
        await dispatch('DISPLAY_NOTIFICATION', { text: selection.reason, color: 'error' }, { root: true });
        return;
      }
      if (selection.started && getters.GET_HOST_USER.state === 'stopped') return;
    }

    if (getters.GET_HOST_USER.state === 'stopped') {
      await stopIfNeeded();
      return;
    }

    await dispatch('_SYNC_PLAYER_STATE', cancelSignal);
  },

  SYNC_PLAYER_STATE: async ({
    dispatch, getters, commit, rootGetters,
  }) => {
    if (getters.AM_I_HOST || getters.GET_SYNC_CANCEL_TOKEN || getters.IS_HOST_GRACE_PERIOD
      || getters.GET_HOST_RESTORE_PENDING_ID) {
      return;
    }

    // A cancelled startup can leave selected metadata without a loaded stream.
    // Retry media selection once, rather than polling/seeking an empty decoder forever.
    if (rootGetters?.['slplayer/GET_MASK_PLAYER_STATE']) {
      if (rootGetters['slplayer/IS_CHANGING_SOURCE']) return;
      const media = getters.GET_HOST_USER?.media;
      if (!media || !rootGetters['settings/GET_AUTOPLAY']) return;
      const key = JSON.stringify([
        getters.GET_ROOM, getters.GET_HOST_ID, media.machineIdentifier, media.ratingKey,
      ]);
      if (retriedGuestStartup === key) return;
      retriedGuestStartup = key;
      dispatch('slplayer/REPORT_PLAYBACK_DIAGNOSTIC', { event: 'guest-startup-retry' }, { root: true });
      await dispatch('SYNC_MEDIA_AND_PLAYER_STATE');
      return;
    }
    retriedGuestStartup = null;

    // eslint-disable-next-line new-cap
    const token = new CAF.cancelToken();
    commit('SET_SYNC_CANCEL_TOKEN', token);

    // Safety timeout: abort if sync takes too long, preventing token deadlock
    const safetyTimeout = setTimeout(() => {
      if (!token.signal.aborted) {
        console.warn('SYNC_PLAYER_STATE: aborting after 30s safety timeout');
        token.abort('Sync safety timeout');
      }
    }, 30000);

    try {
      await abortable(dispatch('_SYNC_PLAYER_STATE', token.signal), token.signal);
    } catch (e) {
      if (!token.signal.aborted) {
        console.error('Error in sync player logic:', e);
      }
    } finally {
      clearTimeout(safetyTimeout);
      // Only clear our own token. If a concurrent operation replaced it,
      // the new owner is responsible for their own cleanup.
      if (getters.GET_SYNC_CANCEL_TOKEN === token) {
        commit('SET_SYNC_CANCEL_TOKEN', null);
      }
    }
  },

  // Private version without lock. Please use the locking version unless you know what you are doing
  _SYNC_PLAYER_STATE: async ({ getters, dispatch }, cancelSignal) => {
    if (!getters.GET_HOST_USER) {
      return;
    }
    throwIfAborted(cancelSignal);
    console.debug('_SYNC_PLAYER_STATE:', {
      hostState: getters.GET_HOST_USER.state,
      hostTime: getters.GET_HOST_USER.time,
    });
    const timeline = await dispatch(
      'plexclients/FETCH_TIMELINE_POLL_DATA_CACHE',
      null,
      { root: true },
    );

    throwIfAborted(cancelSignal);
    // Host may have left the room during the await above — re-check before use
    const hostUser = getters.GET_HOST_USER;
    if (!hostUser) {
      return;
    }

    // If we didn't find a good match or .... wtf??
    if (timeline.state === 'stopped') {
      return;
    }

    if (pendingPartyPause) {
      console.debug('_SYNC_PLAYER_STATE: waiting for host party pause confirmation');
      return;
    }

    if (hostUser.state === 'playing'
      && timeline.state === 'paused') {
      await dispatch('DISPLAY_NOTIFICATION', {
        text: 'Resuming..',
        color: 'info',
      }, { root: true });
      throwIfAborted(cancelSignal);
      await dispatch('plexclients/PRESS_PLAY', cancelSignal, { root: true });
      // Fall through to SYNC below to also seek to the correct host position
    }

    if (hostUser.state === 'paused' && timeline.state === 'playing') {
      await dispatch('DISPLAY_NOTIFICATION', {
        text: 'Pausing..',
        color: 'info',
      }, { root: true });
      throwIfAborted(cancelSignal);
      await dispatch('plexclients/PRESS_PAUSE', cancelSignal, { root: true });
      return;
    }

    // When host is buffering, don't pause other users — just skip sync until host recovers
    if (hostUser.state === 'buffering') {
      return;
    }

    // Polls and host events also reach this path, bypassing PROCESS_PLAYER_STATE_UPDATE.
    // Let a recovering follower fill its buffer before another automatic correction.
    // Host pause commands above and explicit MANUAL_SYNC remain available.
    if (isRecoveringFromBuffering(timeline.state) && hostUser.state === 'playing') return;

    // TODO: potentially update the player state if we paused or played so we know in the sync
    await dispatch('plexclients/SYNC', cancelSignal, { root: true });
    console.debug('_SYNC_PLAYER_STATE: sync complete');
  },

  PLAY_MEDIA_AND_SYNC_TIME: async ({ getters, dispatch }, media) => {
    throwIfAborted(media.signal);
    const offset = getters.GET_ADJUSTED_HOST_TIME();

    await dispatch('plexclients/PLAY_MEDIA', {
      signal: media.signal,
      mediaIndex: media.mediaIndex || 0,
      // TODO: potentially play ahead a bit by the time it takes to buffer / transcode.
      offset: offset || 0,
      metadata: media,
      machineIdentifier: media.machineIdentifier,
      shouldPlay: getters.GET_HOST_USER?.state === 'playing',
    }, { root: true });
  },

  REQUEST_ALLOW_NOTIFICATIONS: async ({ commit }) => {
    const permission = await Notification.requestPermission();
    commit('SET_ARE_NOTIFICATIONS_ENABLED', permission === 'granted');
  },

  CHANGE_NOTIFICATIONS_ENABLED: async ({ commit, dispatch }, enabled) => {
    if (enabled) {
      if (Notification.permission === 'granted') {
        commit('SET_ARE_NOTIFICATIONS_ENABLED', true);
      } else {
        await dispatch('REQUEST_ALLOW_NOTIFICATIONS');
      }
    } else {
      commit('SET_ARE_NOTIFICATIONS_ENABLED', false);
    }
  },

  SEND_SYNC_PRESET: ({ getters }, preset) => {
    if (getters.AM_I_HOST) emit({ eventName: 'setSyncPreset', data: preset });
  },

  SEND_SYNC_FLEXIBILITY_UPDATE: ({ getters, rootGetters, commit }) => {
    if (getters.IS_IN_ROOM) {
      commit('SET_USER_SYNC_FLEXIBILITY', {
        id: getters.GET_SOCKET_ID, syncFlexibility: rootGetters['settings/GET_SYNCFLEXIBILITY'],
      });
    }
    emit({
      eventName: 'syncFlexibilityUpdate',
      data: rootGetters['settings/GET_SYNCFLEXIBILITY'],
    });
  },

  UPDATE_SYNC_FLEXIBILITY: async ({ getters, dispatch, commit }, syncFlexibility) => {
    commit('settings/SET_SYNCFLEXIBILITY', syncFlexibility, { root: true });

    if (getters.IS_IN_ROOM) {
      commit('SET_USER_SYNC_FLEXIBILITY', {
        id: getters.GET_SOCKET_ID,
        syncFlexibility,
      });

      await dispatch('SEND_SYNC_FLEXIBILITY_UPDATE');
    }
  },

  KICK_USER: (ctx, id) => {
    console.log('KICK_USER', id);
    emit({
      eventName: 'kick',
      data: id,
    });
  },

  DISCONNECT_AND_NAVIGATE_HOME: async ({ dispatch }) => {
    await dispatch('DISCONNECT');
    await dispatch('NAVIGATE_HOME', null, { root: true });
  },

  START_SYNC_POLL_INTERVAL: ({ getters, commit, dispatch }) => {
    dispatch('STOP_SYNC_POLL_INTERVAL');

    const id = setInterval(() => {
      if (!getters.IS_IN_ROOM || getters.AM_I_HOST || getters.GET_SYNC_CANCEL_TOKEN
        || getters.IS_HOST_GRACE_PERIOD || getters.GET_HOST_RESTORE_PENDING_ID) {
        return;
      }
      dispatch('SYNC_PLAYER_STATE');
    }, 5000);

    commit('SET_SYNC_POLL_INTERVAL_ID', id);
  },

  STOP_SYNC_POLL_INTERVAL: ({ commit }) => {
    commit('CLEAR_SYNC_POLL_INTERVAL');
  },

  ...eventhandlers,
};
