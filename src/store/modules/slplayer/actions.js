import { CAF } from 'caf';
import { markRaw } from 'vue';
import createStreamRecovery, { waitForVideoReady } from '@/utils/streamrecovery';
import recommendLowerQuality from '@/utils/qualityrecovery';
import { rememberDiagnostic } from '@/utils/problemreport';
import {
  consumeUserSeekIntent, hasPendingUserSeek, recordSeekIntent, getUserSeekRevision,
} from '@/player/seekIntent';
import isSeekLandingValid from '@/utils/seeklanding';
import { abortable, throwIfAborted } from '@/utils/cancellation';

import { getRandomPlexId } from '@/utils/random';
import { fetchJson, queryFetch } from '@/utils/fetchutils';
import { getVideoSupportDetails } from '@/utils/mediasupport';
import { summarizePlayerError } from '@/utils/playbackdiagnostics';
import { emit, isConnected } from '@/socket';
import {
  play, pause, getDurationMs, getCurrentTimeMs, isTimeInBufferedRange,
  isMediaElementAttached, isPlaying, isPresentationPaused, isBuffering, getVolume, isPaused,
  waitForMediaElementEvent, destroy, cancelTrickPlay, load, setPlaybackRate, getPlaybackRate,
  setCurrentTimeMs, setVolume, addEventListener, removeEventListener, areControlsShown,
  getSmallPlayButton, getBigPlayButton, unload, isCasting, getMediaElement,
  addCastStatusListener, removeCastStatusListener, getPlaybackDiagnostics,
} from '@/player';
import Deferred from '@/utils/deferredpromise';
import subtitleActions from './subtitleActions';

// Module-level guard for play queue transitions (not reactive, so reads are synchronous)
let isPlayQueueTransitioning = false;
let sourceRevision = 0;
let automaticSeekRevision = 0;
let seekRebaseRevision = null;
let blockedSeekRevision = null;
let isPlayerStopping = false;
const streamRecovery = createStreamRecovery();
let presentationTimeline = null;
const setPresentationPaused = (paused) => {
  if (!presentationTimeline || presentationTimeline.paused === paused) return;
  if (!presentationTimeline.paused) presentationTimeline.offset += Date.now() - presentationTimeline.at;
  presentationTimeline.at = Date.now();
  presentationTimeline.paused = paused;
};
let bufferingStartedAt = null;
let bufferingEpisode = 0;
let lastHealthDiagnosticAt = 0;
let pendingPlexTimelineUpdate = null;

const HEALTH_DIAGNOSTIC_INTERVAL_MS = 60 * 1000;

const summarizeStream = (stream) => (stream ? Object.fromEntries([
  'streamType',
  'codec',
  'profile',
  'level',
  'bitDepth',
  'bitrate',
  'width',
  'height',
  'frameRate',
  'colorPrimaries',
  'colorSpace',
  'colorTrc',
  'decision',
  'selected',
].filter((key) => stream[key] !== undefined).map((key) => [key, stream[key]])) : null);

const rejectPendingInitialization = ({ getters, commit }, error) => {
  const deferred = getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE;
  deferred?.removeAbortListener?.();
  commit('SET_PLAYER_INITIALIZED_DEFERRED_PROMISE', null);
  deferred?.reject(error);
};

export default {
  REPORT_PLAYBACK_DIAGNOSTIC: ({ state, getters, rootGetters }, {
    event,
    details = null,
  }) => {
    if (!rootGetters['synclounge/IS_IN_ROOM'] || !isConnected()) return;

    const now = Date.now();
    if (event === 'playback-health') {
      if (now - lastHealthDiagnosticAt < HEALTH_DIAGNOSTIC_INTERVAL_MS) return;
      lastHealthDiagnosticAt = now;
    }

    const browser = rootGetters.GET_BROWSER || {};
    const sourceVideo = getters.GET_STREAMS.find(({ streamType }) => streamType === 1);
    const sourceAudio = getters.GET_STREAMS.find(({ streamType, selected }) => (
      streamType === 2 && selected
    ));
    const decisionPart = getters.GET_DECISION_PART;
    const decisionVideo = decisionPart?.Stream?.find(({ streamType }) => streamType === 1);
    const decisionAudio = decisionPart?.Stream?.find(({ streamType }) => streamType === 2);
    const request = getters.GET_DECISION_AND_START_PARAMS;

    const diagnostic = {
      event,
      clientTimestamp: new Date(now).toISOString(),
      browser: {
        name: browser.name,
        version: browser.version,
        os: browser.os,
        type: browser.type,
        userAgent: globalThis.navigator?.userAgent,
      },
      sessions: {
        plex: getters.GET_X_PLEX_SESSION_ID,
        transcode: state.session,
      },
      stream: {
        ratingKey: rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA']?.ratingKey,
        sourceVideo: summarizeStream(sourceVideo),
        sourceAudio: summarizeStream(sourceAudio),
        videoSupport: sourceVideo ? getVideoSupportDetails(sourceVideo) : null,
        request: {
          protocol: getters.GET_STREAMING_PROTOCOL,
          directPlay: request.directPlay,
          directStream: request.directStream,
          directStreamAudio: request.directStreamAudio,
          videoCodec: request.videoCodec,
          audioCodec: request.audioCodec,
          maxVideoBitrate: request.maxVideoBitrate,
          forceTranscode: getters.GET_FORCE_TRANSCODE,
          allowDirectPlay: state.allowDirectPlay,
          canDirectStreamHevc: getters.GET_CAN_DIRECT_STREAM_HEVC_VIDEO,
        },
        decision: {
          part: decisionPart?.decision,
          video: summarizeStream(decisionVideo),
          audio: summarizeStream(decisionAudio),
          directPlayCode: getters.GET_PLEX_DECISION?.MediaContainer?.directPlayDecisionCode,
          transcodeCode: getters.GET_PLEX_DECISION?.MediaContainer?.transcodeDecisionCode,
        },
      },
      playback: {
        ...getPlaybackDiagnostics(),
        reportedState: getters.GET_PLAYER_STATE,
        sourceChanging: state.isChangingSource,
        stateMasked: getters.GET_MASK_PLAYER_STATE,
      },
      details,
    };
    rememberDiagnostic(diagnostic);
    emit({ eventName: 'playbackDiagnostic', data: diagnostic });
  },

  MAKE_TIMELINE_PARAMS: async ({ getters, rootGetters, dispatch }) => ({
    ratingKey: rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA']?.ratingKey,
    key: rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA']?.key,
    // playbackTime: 591
    playQueueItemID: rootGetters['plexclients/GET_ACTIVE_PLAY_QUEUE_SELECTED_ITEM']?.playQueueItemID,
    state: getters.GET_PLAYER_STATE,
    hasMDE: 1,
    time: Math.floor(await dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK')),
    duration: Math.floor(getDurationMs()),
    'X-Plex-Session-Identifier': getters.GET_X_PLEX_SESSION_ID,
    ...getters.GET_PART_PARAMS,
  }),

  FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK: ({ getters }) => {
    if (getters.GET_MASK_PLAYER_STATE || !isMediaElementAttached()) return getters.GET_OFFSET_MS;
    const time = getCurrentTimeMs();
    return Number.isFinite(time) ? time : getters.GET_OFFSET_MS;
  },

  SEND_PLEX_DECISION_REQUEST: async ({ getters, commit, dispatch }, { signal, ensureCurrent = () => {} } = {}) => {
    console.debug('SEND_PLEX_DECISION_REQUEST:', getters.GET_DECISION_URL);
    const data = await fetchJson(getters.GET_DECISION_URL, getters.GET_DECISION_AND_START_PARAMS, { signal });
    throwIfAborted(signal);
    ensureCurrent();
    const meta = data?.MediaContainer?.Metadata?.[0];
    const part = meta?.Media?.[0]?.Part?.[0];
    console.debug('Plex decision:', {
      directPlayCode: data?.MediaContainer?.directPlayDecisionCode,
      transcodeCode: data?.MediaContainer?.transcodeDecisionCode,
      partDecision: part?.decision,
      videoDecision: part?.Stream?.find((s) => s.streamType === 1)?.decision,
      audioDecision: part?.Stream?.find((s) => s.streamType === 2)?.decision,
      subtitleStream: part?.Stream?.find((s) => s.streamType === 3 && s.selected),
    });
    commit('SET_PLEX_DECISION', data);
    commit('SET_SUBTITLE_OFFSET', parseInt(getters.GET_SUBTITLE_STREAM?.offset || 0, 10));
    dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'stream-decision' });
  },

  ACCEPT_QUALITY_RECOMMENDATION: async ({ state, dispatch, commit }) => {
    const recommendation = state.qualityRecommendation;
    if (!recommendation || state.isChangingSource) return;
    commit('SET_QUALITY_RECOMMENDATION', null);
    await dispatch('CHANGE_MAX_VIDEO_BITRATE', recommendation.maxVideoBitrate);
  },

  CHANGE_MAX_VIDEO_BITRATE: async ({ commit, dispatch }, bitrate) => {
    commit('SET_VIDEO_QUOTA_FALLBACK', false);
    commit('settings/SET_SLPLAYERQUALITY', bitrate, { root: true });
    await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME', { personalChange: true });
  },

  CHANGE_AUDIO_STREAM: async ({ getters, dispatch }, audioStreamID) => {
    console.debug('CHANGE_AUDIO_STREAM:', audioStreamID);
    await queryFetch(getters.GET_PART_URL, {
      audioStreamID,
      ...getters.GET_PART_PARAMS,
    }, { method: 'PUT' });

    await dispatch('plexclients/RELOAD_ACTIVE_MEDIA_METADATA', null, { root: true });

    // Redo src
    await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME', { personalChange: true });
  },

  CHANGE_SUBTITLE_STREAM: async ({ getters, dispatch }, subtitleStreamID) => {
    console.debug('CHANGE_SUBTITLE_STREAM:', subtitleStreamID);
    await queryFetch(getters.GET_PART_URL, {
      subtitleStreamID,
      ...getters.GET_PART_PARAMS,
    }, { method: 'PUT' });

    await dispatch('plexclients/RELOAD_ACTIVE_MEDIA_METADATA', null, { root: true });

    // Redo src
    await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME', { personalChange: true });
  },

  CHANGE_MEDIA_INDEX: async ({ commit, dispatch }, index) => {
    commit('SET_MEDIA_INDEX', index);
    await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME', { personalChange: true });
  },

  // Changes the player src to the new one and restores the time afterwards
  UPDATE_PLAYER_SRC_AND_KEEP_TIME: async ({ commit, dispatch }, options) => {
    const revision = sourceRevision;
    const previous = presentationTimeline;
    const paused = previous ? previous.paused : isPaused();
    const offset = previous
      ? previous.offset + (previous.paused ? 0 : Date.now() - previous.at)
      : await abortable(dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK'), options?.signal);
    throwIfAborted(options?.signal);
    if (revision !== sourceRevision) throw new DOMException('Source replaced', 'AbortError');
    if (!options?.personalChange) {
      commit('SET_OFFSET_MS', offset);
      await dispatch('CHANGE_PLAYER_SRC', options);
      return;
    }
    // Personal stream settings must not freeze or rewind the room's host clock.
    const restorePaused = options?.restorePaused ?? paused;
    const anchor = { offset, at: Date.now(), paused: restorePaused };
    const getRestoreTime = () => anchor.offset + (anchor.paused ? 0 : Date.now() - anchor.at);
    const getRestorePaused = () => anchor.paused;
    presentationTimeline = anchor;
    commit('SET_OFFSET_MS', offset);
    try {
      await dispatch('CHANGE_PLAYER_SRC', {
        ...options, restorePaused, getRestoreTime, getRestorePaused,
      });
    } finally {
      if (presentationTimeline === anchor) presentationTimeline = null;
    }
  },

  CHANGE_SUBTITLES: async ({ getters, dispatch }, options) => {
    console.debug('CHANGE_SUBTITLES:', {
      isUsingNative: getters.IS_USING_NATIVE_SUBTITLES,
      subtitleStreamId: getters.GET_SUBTITLE_STREAM_ID,
      canDirectPlaySubs: getters.CAN_DIRECT_PLAY_SUBTITLES,
    });
    if (getters.IS_USING_NATIVE_SUBTITLES) {
      await dispatch('SET_SUBTITLE_URL', options);
    } else {
      await dispatch('DESTROY_ASS');
    }
  },

  CHANGE_PLAYER_SRC: async ({ getters, commit, dispatch }, {
    signal, restorePaused, getRestoreTime, getRestorePaused, ensureOwner = () => {},
  } = {}) => {
    throwIfAborted(signal);
    if (!signal || restorePaused === undefined) streamRecovery.cancel();
    isPlayerStopping = false;
    sourceRevision += 1;
    const revision = sourceRevision;
    const ensureCurrent = () => {
      ensureOwner();
      throwIfAborted(signal);
      if (revision !== sourceRevision) throw new DOMException('Source replaced', 'AbortError');
    };
    ensureCurrent();
    console.debug('CHANGE_PLAYER_SRC');
    recordSeekIntent();

    const previousSession = getters.GET_X_PLEX_SESSION_ID;
    let loadStarted = false;
    let subtitlesDestroyed = false;
    const onLoadStart = () => { ensureCurrent(); loadStarted = true; };

    if (getters.GET_FORCE_TRANSCODE_RETRY) {
      commit('SET_FORCE_TRANSCODE_RETRY', false);
    }

    commit('SET_SESSION', getRandomPlexId());

    // Suppress intermediate player events until the replacement stream has loaded.
    commit('SET_IS_CHANGING_SOURCE', true);

    try {
      // Keep teardown inside the same ownership cleanup as decision/load.
      await dispatch('DESTROY_ASS');
      subtitlesDestroyed = true;
      ensureCurrent();
      try {
        await abortable(dispatch('SEND_PLEX_DECISION_REQUEST', { signal, ensureCurrent }), signal);
        ensureCurrent();
        await abortable(dispatch('LOAD_PLAYER_SRC', {
          signal, ensureCurrent, restorePaused, getRestoreTime, getRestorePaused, onLoadStart,
        }), signal);
        ensureCurrent();
      } catch (e) {
        ensureCurrent();
        if (getters.GET_FORCE_TRANSCODE) {
          throw e;
        }
        console.warn('Error loading stream from plex. Retrying with forced transcoding', e);

        // Try again with forced transcoding
        commit('SET_FORCE_TRANSCODE_RETRY', true);
        await abortable(dispatch('SEND_PLEX_DECISION_REQUEST', { signal, ensureCurrent }), signal);
        ensureCurrent();
        await abortable(dispatch('LOAD_PLAYER_SRC', {
          signal, ensureCurrent, restorePaused, getRestoreTime, getRestorePaused, onLoadStart,
        }), signal);
        ensureCurrent();
      }

      // TODO: potentially avoid sending updates on media change since we already do that
      if (getters.GET_MASK_PLAYER_STATE) {
        commit('SET_MASK_PLAYER_STATE', false);
      }
    } finally {
      let ownerCancelled = false;
      try { ensureOwner(); } catch { ownerCancelled = true; }
      if ((signal?.aborted || ownerCancelled) && revision === sourceRevision) {
        dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'source-startup-cancelled' });
        if (loadStarted) {
          try {
            await unload();
          } catch (error) {
            console.warn('Cancelled source cleanup failed', error);
          }
        } else {
          // The old stream is intact; keep its Plex session and subtitle renderer.
          commit('SET_SESSION', previousSession);
          if (subtitlesDestroyed) {
            const ensureRestorationCurrent = () => {
              if (revision !== sourceRevision) throw new DOMException('Source replaced', 'AbortError');
            };
            Promise.resolve(dispatch('CHANGE_SUBTITLES', { ensureCurrent: ensureRestorationCurrent }))
              .catch(() => {});
          }
        }
      }
      if (revision === sourceRevision) commit('SET_IS_CHANGING_SOURCE', false);
    }
    ensureCurrent();
    // Subtitle streams can remain pending while video is already playing. They must
    // not mask the room timeline or prevent callers from restarting periodic reports.
    // Each subtitle task guards its renderer writes against source replacement/stop.
    Promise.resolve(dispatch('CHANGE_SUBTITLES', { ensureCurrent })).catch((error) => {
      if (error?.name === 'AbortError' || revision !== sourceRevision) return;
      dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'subtitle-load-failed' });
      dispatch('DISPLAY_NOTIFICATION', {
        text: 'Subtitles could not be loaded. Try selecting the subtitle track again.',
        color: 'warning',
      }, { root: true });
    });
    // Publish readiness only after cancellation cleanup can no longer unload this source.
    await dispatch('REFRESH_PLAYER_STATE');
  },

  SEND_PLEX_TIMELINE_UPDATE: async (
    { getters, dispatch },
    { signal, ...extraParams } = {},
  ) => queryFetch(
    getters.GET_TIMELINE_URL,
    {
      ...await dispatch('MAKE_TIMELINE_PARAMS'),
      ...(extraParams.state !== undefined && { state: extraParams.state }),
      ...(extraParams.continuing !== undefined && { continuing: extraParams.continuing }),
    },
    { signal },
  ),

  FETCH_TIMELINE_POLL_DATA: async ({ getters, dispatch }) => {
    if (presentationTimeline) {
      return {
        time: presentationTimeline.offset + (presentationTimeline.paused ? 0 : Date.now() - presentationTimeline.at),
        duration: getDurationMs(),
        playbackRate: 1,
        state: presentationTimeline.paused ? 'paused' : 'playing',
      };
    }
    if (isMediaElementAttached()) {
      return {
        time: await dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK'),
        duration: getDurationMs(),
        playbackRate: getPlaybackRate(),
        state: getters.GET_PLAYER_STATE,
      };
    }
    return {
      time: getters.GET_OFFSET_MS, duration: 0, playbackRate: 0, state: getters.GET_PLAYER_STATE,
    };
  },

  HANDLE_PLAYER_PLAYING: async ({ getters, dispatch }) => {
    if (getters.GET_PLAYER_STATE === 'stopped') {
      return;
    }
    if (isPlaying()) {
      await dispatch('CHANGE_PLAYER_STATE', 'playing');
    }
  },

  HANDLE_PLAYER_PAUSE: async ({ getters, dispatch }) => {
    // Ignore pause events after the player has been stopped/destroyed — the media element
    // fires a pause event during teardown which would overwrite 'stopped' with 'paused'
    if (getters.GET_PLAYER_STATE === 'stopped') {
      return;
    }

    if (isBuffering()) {
      // If we are buffering, then we don't need to actually change the state, but we should send
      // out a new state update to synclounge since we have seeked

      // Wait for seeking since time isn't updated until we get that event
      dispatch('PROCESS_STATE_UPDATE_ON_PLAYER_EVENT', {
        type: 'seeking',
        signal: getters.GET_PLAYER_DESTROY_CANCEL_TOKEN.signal,
      });
      await dispatch('synclounge/PROCESS_PLAYER_STATE_UPDATE', null, { root: true });
    } else if (isPresentationPaused()) {
      await dispatch('CHANGE_PLAYER_STATE', 'paused');
    }
  },

  HANDLE_PLAYER_BUFFERING: async ({
    state, getters, rootGetters, commit, dispatch,
  }, event) => {
    if (getters.GET_PLAYER_STATE === 'stopped') {
      return;
    }
    console.debug('HANDLE_PLAYER_BUFFERING:', event.buffering ? 'started' : 'ended');
    if (event.buffering) {
      if (bufferingStartedAt == null) {
        bufferingStartedAt = Date.now();
        bufferingEpisode += 1;
        dispatch('REPORT_PLAYBACK_DIAGNOSTIC', {
          event: 'buffering-start',
          details: { episode: bufferingEpisode },
        });
      }
      await dispatch('CHANGE_PLAYER_STATE', 'buffering');
    } else {
      const startedAt = bufferingStartedAt;
      bufferingStartedAt = null;
      if (startedAt != null) {
        const snapshot = getPlaybackDiagnostics();
        if (!state.isChangingSource && !state.syncSeekTarget && !snapshot.seeking && !snapshot.isCasting) {
          commit('RECORD_BUFFERING_EPISODE', { at: Date.now(), durationMs: Date.now() - startedAt });
          commit('SET_QUALITY_RECOMMENDATION', recommendLowerQuality({
            episodes: state.bufferingHistory,
            now: Date.now(),
            currentLimit: rootGetters['settings/GET_SLPLAYERQUALITY'],
            streamBitrate: snapshot.shaka?.streamBandwidth
              || (getters.GET_STREAMS?.find((stream) => stream.streamType === 1)?.bitrate || 0) * 1000,
            bufferAhead: snapshot.bufferAhead,
          }));
        }
        dispatch('REPORT_PLAYBACK_DIAGNOSTIC', {
          event: 'buffering-end',
          details: { episode: bufferingEpisode, durationMs: Date.now() - startedAt },
        });
      }
      // Report back if player is playing
      await dispatch('CHANGE_PLAYER_STATE', isPaused() ? 'paused' : 'playing');
    }
  },

  HANDLE_PLAYER_VOLUME_CHANGE: ({ commit }) => {
    commit('settings/SET_SLPLAYERVOLUME', getVolume(), { root: true });
  },

  HANDLE_PLAYER_CLICK: async ({ dispatch }, e) => {
    const { target } = e;
    const playButton = target?.closest?.('.shaka-small-play-button, .shaka-play-button');
    // Play buttons have their own listeners; ignore their bubbled container click.
    if (playButton && e.currentTarget !== playButton) return;
    if (!playButton && target?.tagName !== 'VIDEO') return;
    await dispatch('SEND_PARTY_PLAY_PAUSE');
  },

  HANDLE_SEEKING: async ({ state, dispatch }) => {
    if (state.isChangingSource) {
      return;
    }
    console.debug('HANDLE_SEEKING');
    await dispatch('DESTROY_ASS');
  },

  HANDLE_SEEKED: async ({ state, commit, dispatch }) => {
    if (state.isChangingSource) {
      return;
    }
    console.debug('HANDLE_SEEKED');
    const userInitiatedSeek = consumeUserSeekIntent();
    commit('SET_SYNC_SEEK_TARGET', null);
    await dispatch('synclounge/PROCESS_PLAYER_STATE_UPDATE', {
      noSync: true,
      userInitiatedSeek,
    }, { root: true });
    await dispatch('CHANGE_SUBTITLES');
  },

  HANDLE_CAST_STATUS_CHANGE: async ({
    state, commit, getters, dispatch,
  }) => {
    const casting = isCasting();
    if (casting === state.isCasting) {
      return;
    }

    commit('SET_IS_CASTING', casting);
    console.debug('Cast state changed:', casting);

    // Start/stop cast sync interval BEFORE source reload so it runs even if reload fails
    if (casting) {
      dispatch('START_CAST_SYNC_INTERVAL');
    } else {
      commit('CLEAR_CAST_SYNC_INTERVAL');
    }

    // Reload stream with correct params (burn subtitles + transcode when casting)
    if (getters.IS_PLAYER_INITIALIZED) {
      try {
        await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME');
      } catch (e) {
        console.warn('Failed to reload source after cast status change:', e);
      }
    }
  },

  START_CAST_SYNC_INTERVAL: ({ state, commit, dispatch }) => {
    commit('CLEAR_CAST_SYNC_INTERVAL');
    console.debug('Starting cast sync interval');

    const interval = setInterval(async () => {
      if (!isCasting()) return;

      try {
        let newState = 'playing';
        if (isBuffering()) {
          newState = 'buffering';
        } else if (isPaused()) {
          newState = 'paused';
        }

        // Only broadcast when state actually changes to avoid triggering
        // unnecessary syncs (seeks → rebuffering) on non-host clients
        if (newState !== state.playerState) {
          console.debug('Cast state transition:', state.playerState, '->', newState);
          await dispatch('CHANGE_PLAYER_STATE', newState);
        }
      } catch (e) {
        console.warn('Cast sync interval error:', e);
      }
    }, 2000);

    commit('SET_CAST_SYNC_INTERVAL', interval);
  },

  HANDLE_PICTURE_IN_PICTURE_CHANGE: async ({ getters, commit, dispatch }) => {
    commit('SET_IS_IN_PICTURE_IN_PICTURE', document.pictureInPictureElement != null);
    if (getters.IS_IN_PICTURE_IN_PICTURE && getters.IS_USING_NATIVE_SUBTITLES) {
      // If we are in picture and picture, we must burn subtitles
      // Redo src
      await dispatch('UPDATE_PLAYER_SRC_AND_KEEP_TIME');
    }
  },

  HANDLE_ERROR: ({ dispatch, commit, state }, e) => {
    if (isPlayerStopping) return Promise.resolve('cancelled');
    const details = summarizePlayerError(e);
    dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'player-error', details });
    const videoQuotaExceeded = details?.code === 3017 && details.data?.[0] === 'video';
    const restorePaused = Boolean(isPaused());
    // Capture the failure position before backoff or a failed reload resets the decoder.
    // Keep a rejected lookup handled even if a coalesced/cancelled task never awaits it.
    const savedOffset = dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK');
    Promise.resolve(savedOffset).catch(() => {});
    return streamRecovery.run(async (signal, attempt) => {
      await dispatch('REPORT_PLAYBACK_DIAGNOSTIC', {
        event: 'stream-recovery-start', details: { attempt },
      });
      throwIfAborted(signal);
      const offset = await abortable(savedOffset, signal);
      throwIfAborted(signal);
      if (videoQuotaExceeded) commit('SET_VIDEO_QUOTA_FALLBACK', true);
      commit('SET_OFFSET_MS', offset);
      await dispatch('CHANGE_PLAYER_SRC', { signal, restorePaused });
      throwIfAborted(signal);
      await dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'stream-recovery-complete' });
    }, async (signal) => {
      await dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'stream-recovery-exhausted' });
      throwIfAborted(signal);
      await dispatch('DISPLAY_NOTIFICATION', {
        text: videoQuotaExceeded
          ? 'Your browser ran out of video buffer space. Choose a lower quality and reopen the movie.'
          : 'Playback could not recover. Check your connection, then reopen the movie to retry.',
        color: 'error',
      }, { root: true });
    }, { retry: !(videoQuotaExceeded && state?.videoQuotaFallback) });
  },

  PRESS_PLAY: async ({ commit }) => {
    setPresentationPaused(false);
    const success = await play();
    if (!success) {
      // Muted autoplay is always allowed by browsers
      const mediaElement = getMediaElement();
      if (mediaElement) {
        mediaElement.muted = true;
        commit('SET_AUTOPLAY_BLOCKED', true);
        await play();
      }
    }
  },

  UNMUTE_AFTER_AUTOPLAY_BLOCK: async ({ commit, dispatch }) => {
    const mediaElement = getMediaElement();
    if (mediaElement) {
      mediaElement.muted = false;
      if (mediaElement.volume === 0) mediaElement.volume = 1;
    }
    commit('SET_AUTOPLAY_BLOCKED', false);
    await dispatch('PRESS_PLAY');
  },

  PRESS_PAUSE: () => {
    setPresentationPaused(true);
    pause();
  },

  REFRESH_PLAYER_STATE: ({ commit, dispatch }) => {
    let state = 'playing';
    if (isPaused()) {
      state = 'paused';
    } else if (isBuffering()) {
      state = 'buffering';
    }
    commit('SET_PLAYER_STATE', state);
    return dispatch('synclounge/PROCESS_PLAYER_STATE_UPDATE', true, { root: true });
  },

  PRESS_STOP: async ({ getters, commit, dispatch }) => {
    presentationTimeline = null;
    isPlayerStopping = true;
    streamRecovery.cancel();
    sourceRevision += 1;
    const cancelledStartup = await dispatch('plexclients/CANCEL_PLAY_MEDIA', null, { root: true });
    if (getters.IS_PLAYER_INITIALIZED === false) {
      commit('SET_PLAYER_STATE', 'stopped');
      if (cancelledStartup !== true) {
        await dispatch('synclounge/PUBLISH_CANCELLED_PLAYBACK', null, { root: true });
      }
      return;
    }
    const mediaElement = getMediaElement();
    if (getters.IS_AUTOPLAY_BLOCKED && mediaElement) {
      mediaElement.muted = false;
    }
    commit('SET_AUTOPLAY_BLOCKED', false);
    await dispatch('CHANGE_PLAYER_STATE', 'stopped');
  },

  SOFT_SEEK: ({ commit }, seekToMs) => {
    if (hasPendingUserSeek()) return;
    automaticSeekRevision += 1;
    console.debug('SOFT_SEEK', seekToMs);
    if (!isTimeInBufferedRange(seekToMs)) {
      throw new Error('Soft seek not allowed outside of buffered range');
    }

    commit('SET_SYNC_SEEK_TARGET', seekToMs);
    commit('SET_OFFSET_MS', seekToMs);
    setCurrentTimeMs(seekToMs);
  },

  PROCESS_STATE_UPDATE_ON_PLAYER_EVENT: async ({ dispatch }, { signal, type, noSync }) => {
    await waitForMediaElementEvent({ signal, type });
    await dispatch('synclounge/PROCESS_PLAYER_STATE_UPDATE', noSync, { root: true });
  },

  SPEED_SEEK: async ({ dispatch, rootGetters }, { cancelSignal, seekToMs }) => {
    console.debug('SPEED_SEEK', seekToMs);
    const currentTimeMs = await dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK');
    const difference = seekToMs - currentTimeMs;
    const rate = 1 + (Math.sign(difference) * rootGetters.GET_CONFIG.slplayer_speed_sync_rate);
    const timeUntilSynced = (seekToMs - currentTimeMs) / (rate - 1);
    console.log('ms until synced: ', timeUntilSynced);

    const main = CAF(function* syncPlaybackRate(signal) {
      // Register listener before setting rate — setPlaybackRate fires ratechange synchronously
      const rateChangePromise = dispatch('PROCESS_STATE_UPDATE_ON_PLAYER_EVENT', {
        signal,
        type: 'ratechange',
        noSync: true,
      });
      setPlaybackRate(rate);

      try {
        yield Promise.all([
          CAF.delay(signal, timeUntilSynced),
          rateChangePromise,
        ]);
      } finally {
        // eslint-disable-next-line new-cap
        const resetToken = new CAF.cancelToken();
        // Register listener before resetting rate — setPlaybackRate fires ratechange synchronously
        dispatch('PROCESS_STATE_UPDATE_ON_PLAYER_EVENT', {
          signal: resetToken.signal,
          type: 'ratechange',
          noSync: signal.aborted,
        }).catch(() => {}); // Expected rejection when signal is already aborted
        setPlaybackRate(1);
      }
    });

    return main(cancelSignal);
  },

  NORMAL_SEEK: async ({ rootGetters, commit, dispatch }, { cancelSignal, seekToMs }) => {
    throwIfAborted(cancelSignal);
    if (!Number.isFinite(seekToMs) || seekToMs < 0) throw new Error('Invalid seek target');
    if (hasPendingUserSeek() || blockedSeekRevision === sourceRevision) return;
    automaticSeekRevision += 1;
    const operation = automaticSeekRevision;
    let revision = sourceRevision;
    const userRevision = getUserSeekRevision();
    const ensureOwner = () => {
      throwIfAborted(cancelSignal);
      if (operation !== automaticSeekRevision || userRevision !== getUserSeekRevision()) {
        throw new DOMException('Seek replaced', 'AbortError');
      }
    };
    const ensureCurrent = () => {
      ensureOwner();
      if (revision !== sourceRevision) throw new DOMException('Source replaced', 'AbortError');
    };
    const paused = Boolean(isPaused());
    const rate = getPlaybackRate() || 1;
    const startedAt = Date.now();
    const tolerance = rootGetters.GET_CONFIG.slplayer_seek_settle_tolerance ?? 250;
    const landed = (target, since) => isSeekLandingValid({
      target, actual: getCurrentTimeMs(), elapsedMs: Date.now() - since, paused, rate, tolerance,
    });
    const blockCorrection = () => {
      ensureCurrent();
      blockedSeekRevision = revision;
      dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'seek-recovery-blocked' });
      dispatch('DISPLAY_NOTIFICATION', {
        text: 'Automatic sync could not reach the requested position. Reload the player to retry.',
        color: 'warning',
      }, { root: true });
    };
    console.debug('NORMAL_SEEK', seekToMs);
    commit('SET_SYNC_SEEK_TARGET', seekToMs);
    commit('SET_OFFSET_MS', seekToMs);

    const seekTimeout = rootGetters.GET_CONFIG.slplayer_seek_timeout ?? 15000;
    const timeoutToken = CAF.timeout(
      seekTimeout,
      'Normal seek took too long',
    );

    const timeoutSignal = timeoutToken.signal;
    const anySignal = CAF.signalRace([cancelSignal, timeoutSignal]);

    const main = CAF(function* waitForSeek(signal) {
      yield waitForMediaElementEvent({ signal, type: 'seeked' });
    });

    try {
      const seekedPromise = main(anySignal);
      setCurrentTimeMs(seekToMs);
      const settleTimeout = rootGetters.GET_CONFIG.slplayer_seek_settle_timeout ?? 500;
      const settledWithoutEvent = CAF(function* waitForSettledPosition(signal) {
        while (true) {
          yield CAF.delay(signal, settleTimeout);
          ensureCurrent();
          if (!getMediaElement()?.seeking && landed(seekToMs, startedAt)) return;
        }
      });
      let timedOut = false;
      try {
        await Promise.race([seekedPromise, settledWithoutEvent(anySignal)]);
      } catch (error) {
        ensureCurrent();
        if (!timeoutSignal.aborted) throw error;
        timedOut = true;
      }
      ensureCurrent();
      timeoutToken.abort();
      if (timedOut || !landed(seekToMs, startedAt)) {
        dispatch('REPORT_PLAYBACK_DIAGNOSTIC', {
          event: 'seek-landing-missed',
          details: { targetTimeMs: seekToMs, actualTimeMs: getCurrentTimeMs(), elapsedMs: Date.now() - startedAt },
        });
        // One fresh Plex session per source. Repeated bad landings must not
        // create a seek/reload storm; an explicit source change allows another try.
        if (seekRebaseRevision === revision) {
          blockCorrection();
          return;
        }
        const offset = seekToMs + (paused ? 0 : (Date.now() - startedAt) * rate);
        commit('SET_OFFSET_MS', offset);
        const rebaseStartedAt = Date.now();
        const recovery = new AbortController();
        const cancelRecovery = () => recovery.abort();
        cancelSignal?.addEventListener('abort', cancelRecovery, { once: true });
        let recoveryTimedOut = false;
        const deadline = setTimeout(() => {
          recoveryTimedOut = true;
          recovery.abort();
        }, seekTimeout);
        const rebase = dispatch('CHANGE_PLAYER_SRC', {
          signal: recovery.signal, restorePaused: paused, ensureOwner,
        });
        revision = sourceRevision;
        seekRebaseRevision = revision;
        try {
          if (cancelSignal?.aborted) recovery.abort();
          await abortable(rebase, recovery.signal);
          ensureCurrent();
          if (!landed(offset, rebaseStartedAt)) blockCorrection();
        } catch (error) {
          ensureCurrent();
          if (error?.name === 'AbortError' && !recoveryTimedOut) throw error;
          blockCorrection();
        } finally {
          // Clear the deadline without aborting successful background subtitles.
          clearTimeout(deadline);
          cancelSignal?.removeEventListener('abort', cancelRecovery);
        }
      }
    } finally {
      timeoutToken.abort();
      if (revision === sourceRevision && operation === automaticSeekRevision
        && userRevision === getUserSeekRevision()) commit('SET_SYNC_SEEK_TARGET', null);
    }
  },

  SPEED_OR_NORMAL_SEEK: async ({ dispatch, getters, rootGetters }, { cancelSignal, seekToMs }) => {
    // Don't seek while buffering — seeking during buffer recovery triggers more buffering
    if (getters.GET_PLAYER_STATE === 'buffering') {
      console.debug('SPEED_OR_NORMAL_SEEK: skipping, player is buffering');
      return 'Skipped seek: player is buffering';
    }

    const currentTimeMs = await dispatch('FETCH_PLAYER_CURRENT_TIME_MS_OR_FALLBACK');
    const difference = seekToMs - currentTimeMs;
    const maxSpeedCorrection = rootGetters.GET_CONFIG.slplayer_speed_sync_max_correction ?? 500;
    if (Math.abs(difference) <= maxSpeedCorrection
        && getters.GET_PLAYER_STATE === 'playing') {
      return dispatch('SPEED_SEEK', { cancelSignal, seekToMs });
    }

    return dispatch('NORMAL_SEEK', { cancelSignal, seekToMs });
  },

  START_PERIODIC_PLEX_TIMELINE_UPDATE: async ({
    getters, commit, dispatch, rootGetters,
  }) => {
    getters.GET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN?.abort();
    // eslint-disable-next-line new-cap
    const cancelToken = new CAF.cancelToken();
    commit('SET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN', cancelToken);

    const updateTimeline = (signal) => {
      if (pendingPlexTimelineUpdate) return;
      pendingPlexTimelineUpdate = Promise.resolve().then(() => {
        throwIfAborted(signal);
        return dispatch('SEND_PLEX_TIMELINE_UPDATE', { signal });
      }).catch((error) => {
        if (!signal.aborted) console.error(error);
      }).finally(() => { pendingPlexTimelineUpdate = null; });
    };

    const main = CAF(function* plexTimelineUpdater(signal) {
      while (true) {
        yield CAF.delay(signal, rootGetters.GET_CONFIG.slplayer_plex_timeline_update_interval);
        if (signal.aborted) return;
        // Plex availability must not suppress health reports on the independent room socket.
        try {
          yield dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'playback-health' });
        } catch (e) {
          console.error(e);
        }
        if (signal.aborted) return;
        updateTimeline(signal);
      }
    });

    try {
      await main(cancelToken.signal);
    } catch (e) {
      console.debug('PLEX_TIMELINE_UPDATER canceled');
    }
  },

  START_UPDATE_PLAYER_CONTROLS_SHOWN_INTERVAL: ({ commit, rootGetters }) => {
    commit('SET_PLAYER_CONTROLS_SHOWN_INTERVAL', setInterval(() => {
      commit('UPDATE_PLAYER_CONTROLS_SHOWN', areControlsShown());
    }, rootGetters.GET_CONFIG.slplayer_controls_visible_checker_interval));
  },

  CHANGE_PLAYER_STATE: async ({ commit, dispatch }, state) => {
    console.debug('CHANGE_PLAYER_STATE', state);
    commit('SET_PLAYER_STATE', state);
    const plexTimelineUpdatePromise = dispatch('SEND_PLEX_TIMELINE_UPDATE');
    if (state !== 'stopped') {
      await dispatch('synclounge/PROCESS_PLAYER_STATE_UPDATE', null, { root: true });
    }

    await plexTimelineUpdatePromise;
  },

  LOAD_PLAYER_SRC: async ({ getters, commit, dispatch }, {
    signal, ensureCurrent = () => {}, restorePaused, getRestoreTime, getRestorePaused, onLoadStart = () => {},
  } = {}) => {
    const url = getters.GET_SRC_URL;
    const offset = getters.GET_OFFSET_MS;
    // TODO: potentailly unload if already loaded to avoid load interrupted errors
    // However, while its loading, potentially   reporting the old time...
    bufferingStartedAt = null;
    commit('CLEAR_QUALITY_RECOVERY');
    console.debug('LOAD_PLAYER_SRC: loading');
    const mediaElement = getMediaElement();
    if (mediaElement) mediaElement.autoplay = restorePaused !== true;
    onLoadStart();
    await unload();
    throwIfAborted(signal);
    ensureCurrent();
    // Let Shaka fetch the segment at the resume point. Starting at zero and seeking
    // immediately after load can be overwritten by its initial playhead positioning.
    const loadStartedAt = Date.now();
    await abortable(offset > 0 ? load(url, offset / 1000) : load(url), signal);
    throwIfAborted(signal);
    ensureCurrent();
    console.debug('LOAD_PLAYER_SRC: loaded, offset:', getters.GET_OFFSET_MS);
    dispatch('REPORT_PLAYBACK_DIAGNOSTIC', { event: 'playback-loaded' });

    if (restorePaused !== undefined && !isCasting()) {
      await waitForVideoReady(mediaElement, signal);
      ensureCurrent();
      throwIfAborted(signal);
      const landed = () => isSeekLandingValid({
        actual: getCurrentTimeMs(),
        target: offset,
        elapsedMs: Date.now() - loadStartedAt,
        paused: restorePaused,
        rate: getPlaybackRate() || 1,
      });
      if (offset > 0 && !getRestoreTime && !landed()) {
        // A receiver may ignore the start position. Try once, then let the bounded
        // recovery policy handle a decoder that still displays the wrong frame.
        commit('SET_SYNC_SEEK_TARGET', offset);
        setCurrentTimeMs(offset);
        await waitForVideoReady(mediaElement, signal);
        ensureCurrent();
        throwIfAborted(signal);
        if (!landed()) throw new Error('Replacement stream missed the resume position');
      }
    } else if (offset > 0 && !getRestoreTime) {
      commit('SET_SYNC_SEEK_TARGET', offset);
      setCurrentTimeMs(offset);
    }
    throwIfAborted(signal);
    ensureCurrent();
    if (getRestoreTime) setCurrentTimeMs(getRestoreTime());
    const finalPaused = getRestorePaused ? getRestorePaused() : restorePaused;
    if (finalPaused === true) pause();
    else if (finalPaused === false) await dispatch('PRESS_PLAY');
    throwIfAborted(signal);
    ensureCurrent();
  },

  NAVIGATE_AND_INITIALIZE_PLAYER: ({ getters, commit, dispatch }, {
    signal, isCurrent = () => true,
  } = {}) => {
    throwIfAborted(signal);
    let deferred = getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE;
    if (deferred) deferred.removeAbortListener?.();
    else deferred = markRaw({ ...Deferred() });
    deferred.isCurrent = isCurrent;
    // A replacement play request can reuse attachment, but only its owner may cancel it.
    const cancel = () => {
      if (getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE === deferred && isCurrent()) {
        dispatch('CANCEL_PLAYER_INITIALIZATION');
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    deferred.removeAbortListener = () => signal?.removeEventListener('abort', cancel);
    if (getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE) return deferred.promise;
    console.debug('NAVIGATE_AND_INITIALIZE_PLAYER');
    // I don't really like this. I'd rather have the player be part of the main app rather than a
    // vue route
    // TODO: above

    // TODO: this is bad practice, so if you know a better way...
    commit('SET_PLAYER_INITIALIZED_DEFERRED_PROMISE', deferred);
    commit('SET_NAVIGATE_TO_PLAYER', true, { root: true });

    return deferred.promise;
  },

  CANCEL_PLAYER_INITIALIZATION: (context, { isCurrent } = {}) => {
    const deferred = context.getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE;
    if (!deferred) return false;
    if (isCurrent) deferred.isCurrent = isCurrent;
    deferred.controller?.abort();
    rejectPendingInitialization(context, new DOMException('Playback cancelled', 'AbortError'));
    // Clearing a request must not turn cancelled media into a direct-route auto-load.
    context.commit('plexclients/SET_ACTIVE_MEDIA_METADATA', null, { root: true });
    context.commit('plexclients/SET_ACTIVE_SERVER_ID', null, { root: true });
    context.commit('SET_SHOULD_PLAY_ON_LOAD', null);
    context.commit('SET_PLAYER_STATE', 'stopped');
    context.dispatch('synclounge/PUBLISH_CANCELLED_PLAYBACK', null, { root: true });
    deferred.cleanupPromise = deferred.controller
      ? context.dispatch('ROLLBACK_PLAYER_INITIALIZATION') : Promise.resolve();
    // Request cancellation is immediate; the route serializes retries behind this cleanup.
    return true;
  },

  INIT_PLAYER_STATE: async ({
    getters, rootGetters, commit, dispatch,
  }, { signal } = {}) => {
    console.debug('INIT_PLAYER_STATE');

    // eslint-disable-next-line new-cap
    commit('SET_PLAYER_DESTROY_CANCEL_TOKEN', new CAF.cancelToken());
    try {
      throwIfAborted(signal);
      await dispatch('REGISTER_PLAYER_EVENTS');
      throwIfAborted(signal);
      await dispatch('START_UPDATE_PLAYER_CONTROLS_SHOWN_INTERVAL');
      throwIfAborted(signal);
      setVolume(rootGetters['settings/GET_SLPLAYERVOLUME']);

      // PLAY_MEDIA owns source loading when navigation has a waiting caller.
      if (!getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE
        && rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA']
        && rootGetters['plexclients/GET_ACTIVE_SERVER_ID']) {
        await dispatch('CHANGE_PLAYER_SRC', { signal });
        throwIfAborted(signal);
        const shouldPlayOnLoad = getters.GET_SHOULD_PLAY_ON_LOAD
          ?? (rootGetters['synclounge/GET_HOST_USER']?.state !== 'paused');
        if (shouldPlayOnLoad) {
          await dispatch('PRESS_PLAY');
          throwIfAborted(signal);
        }
        commit('SET_SHOULD_PLAY_ON_LOAD', null);

        // Purposefully not awaited
        dispatch('START_PERIODIC_PLEX_TIMELINE_UPDATE');
      }

      if (getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE) {
        getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE.removeAbortListener?.();
        getters.GET_PLAYER_INITIALIZED_DEFERRED_PROMISE.resolve();
        commit('SET_PLAYER_INITIALIZED_DEFERRED_PROMISE', null);
      }

      commit('SET_IS_PLAYER_INITIALIZED', true);
    } catch (e) {
      // Route teardown owns cancellation cleanup; an old continuation must not clear a new attempt.
      if (!signal?.aborted) await dispatch('FAIL_PLAYER_INITIALIZATION', e);
      throw e;
    }
  },

  FAIL_PLAYER_INITIALIZATION: async (context, error) => {
    rejectPendingInitialization(context, error);
    await context.dispatch('ROLLBACK_PLAYER_INITIALIZATION');
  },

  ROLLBACK_PLAYER_INITIALIZATION: async ({ getters, commit, dispatch }) => {
    getters.GET_PLAYER_DESTROY_CANCEL_TOKEN?.abort();
    commit('SET_PLAYER_DESTROY_CANCEL_TOKEN', null);
    commit('STOP_UPDATE_PLAYER_CONTROLS_SHOWN_INTERVAL');
    commit('SET_IS_PLAYER_INITIALIZED', false);
    commit('SET_AUTOPLAY_BLOCKED', false);

    await Promise.allSettled([
      Promise.resolve().then(() => dispatch('UNREGISTER_PLAYER_EVENTS')),
      Promise.resolve().then(() => dispatch('CANCEL_PERIODIC_PLEX_TIMELINE_UPDATE')),
      Promise.resolve().then(() => dispatch('DESTROY_SUBTITLES')),
      Promise.resolve().then(() => destroy()),
    ]);
  },

  CANCEL_PERIODIC_PLEX_TIMELINE_UPDATE: ({ getters, commit }) => {
    if (getters.GET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN) {
      getters.GET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN.abort();
      commit('SET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN', null);
    }
  },

  DESTROY_PLAYER_STATE: async ({ getters, commit, dispatch }) => {
    isPlayerStopping = true;
    streamRecovery.cancel();
    sourceRevision += 1;
    console.debug('DESTROY_PLAYER_STATE');
    rejectPendingInitialization({ getters, commit }, new DOMException('Player closed', 'AbortError'));
    if (getters.IS_PLAYER_INITIALIZED === false) {
      // No usable player exists to publish a timeline, but leaving still clears media state.
      commit('CLEAR_CAST_SYNC_INTERVAL');
      commit('SET_FORCE_TRANSCODE_RETRY', false);
      commit('UPDATE_PLAYER_CONTROLS_SHOWN', false);
      commit('plexclients/SET_ACTIVE_MEDIA_METADATA', null, { root: true });
      commit('plexclients/SET_ACTIVE_SERVER_ID', null, { root: true });
      commit('SET_IS_IN_PICTURE_IN_PICTURE', false);
      commit('SET_IS_CASTING', false);
      commit('SET_SUBTITLE_OFFSET', 0);
      commit('SET_OFFSET_MS', 0);
      commit('SET_SYNC_SEEK_TARGET', null);
      await dispatch('ROLLBACK_PLAYER_INITIALIZATION');
      return;
    }
    recordSeekIntent();
    bufferingStartedAt = null;
    bufferingEpisode = 0;
    lastHealthDiagnosticAt = 0;
    commit('CLEAR_CAST_SYNC_INTERVAL');
    getters.GET_PLAYER_DESTROY_CANCEL_TOKEN?.abort();
    commit('SET_PLAYER_DESTROY_CANCEL_TOKEN', null);
    commit('SET_FORCE_TRANSCODE_RETRY', false);

    commit('STOP_UPDATE_PLAYER_CONTROLS_SHOWN_INTERVAL');
    commit('UPDATE_PLAYER_CONTROLS_SHOWN', false);
    await dispatch('UNREGISTER_PLAYER_EVENTS');
    await dispatch('CANCEL_PERIODIC_PLEX_TIMELINE_UPDATE');

    // Send stop media update BEFORE clearing metadata, so PROCESS_MEDIA_UPDATE
    // can still read the active metadata without crashing
    await dispatch('synclounge/PROCESS_MEDIA_UPDATE', null, { root: true });

    commit('plexclients/SET_ACTIVE_MEDIA_METADATA', null, { root: true });
    commit('plexclients/SET_ACTIVE_SERVER_ID', null, { root: true });
    // Leaving play queue around for possible upnext
    commit('SET_IS_PLAYER_INITIALIZED', false);
    commit('SET_IS_IN_PICTURE_IN_PICTURE', false);
    commit('SET_IS_CASTING', false);
    await dispatch('DESTROY_SUBTITLES');
    commit('SET_SUBTITLE_OFFSET', 0);
    await destroy();
    commit('SET_OFFSET_MS', 0);
    commit('SET_SYNC_SEEK_TARGET', null);
  },

  REGISTER_PLAYER_EVENTS: ({ commit, dispatch }) => {
    const bufferingListener = (e) => dispatch('HANDLE_PLAYER_BUFFERING', e);
    addEventListener('buffering', bufferingListener);
    commit('SET_BUFFERING_EVENT_LISTENER', bufferingListener);

    const clickListener = (e) => dispatch('HANDLE_PLAYER_CLICK', e);
    getSmallPlayButton().addEventListener('click', clickListener);
    getBigPlayButton()?.addEventListener('click', clickListener);
    commit('SET_CLICK_EVENT_LISTENER', clickListener);

    const errorListener = (e) => dispatch('HANDLE_ERROR', e);
    addEventListener('error', errorListener);
    commit('SET_ERROR_EVENT_LISTENER', errorListener);

    const castStatusListener = () => dispatch('HANDLE_CAST_STATUS_CHANGE');
    addCastStatusListener(castStatusListener);
    commit('SET_CAST_STATUS_LISTENER', castStatusListener);
  },

  UNREGISTER_PLAYER_EVENTS: ({ state, getters, commit }) => {
    if (getters.GET_BUFFERING_EVENT_LISTENER) {
      removeEventListener('buffering', getters.GET_BUFFERING_EVENT_LISTENER);
    }
    commit('SET_BUFFERING_EVENT_LISTENER', null);

    if (getters.GET_CLICK_EVENT_LISTENER) {
      getSmallPlayButton().removeEventListener('click', getters.GET_CLICK_EVENT_LISTENER);
      getBigPlayButton()?.removeEventListener('click', getters.GET_CLICK_EVENT_LISTENER);
    }
    commit('SET_CLICK_EVENT_LISTENER', null);

    if (getters.GET_ERROR_EVENT_LISTENER) {
      removeEventListener('error', getters.GET_ERROR_EVENT_LISTENER);
    }
    commit('SET_ERROR_EVENT_LISTENER', null);

    if (state.castStatusListener) {
      removeCastStatusListener(state.castStatusListener);
    }
    commit('SET_CAST_STATUS_LISTENER', null);
  },

  PLAY_PAUSE_VIDEO: async ({ dispatch }) => {
    // TODO: probably move into player file
    if (!getDurationMs()) {
      // Can't play yet.  Ignore.
      return;
    }

    cancelTrickPlay();

    if (isPresentationPaused()) {
      await dispatch('PRESS_PLAY');
    } else {
      await dispatch('PRESS_PAUSE');
    }
  },

  SEND_PARTY_PLAY_PAUSE: async ({ dispatch }) => {
    // If the player was actually paused (and not just paused for seeking)
    await dispatch('synclounge/sendPartyPause', isPresentationPaused(), { root: true });
  },

  PLAY_NEXT: async ({ dispatch, commit }) => {
    if (isPlayQueueTransitioning) {
      console.debug('slplayer/PLAY_NEXT: ignored, already transitioning');
      return;
    }
    console.debug('slplayer/PLAY_NEXT');
    isPlayQueueTransitioning = true;
    commit('SET_IS_PLAY_QUEUE_TRANSITIONING', true);
    try {
      commit('plexclients/INCREMENT_ACTIVE_PLAY_QUEUE_SELECTED_ITEM_OFFSET', null, { root: true });
      await dispatch('PLAY_ACTIVE_PLAY_QUEUE_SELECTED_ITEM');
    } finally {
      isPlayQueueTransitioning = false;
      commit('SET_IS_PLAY_QUEUE_TRANSITIONING', false);
    }
  },

  PLAY_PREVIOUS: async ({ dispatch, commit }) => {
    if (isPlayQueueTransitioning) {
      console.debug('slplayer/PLAY_PREVIOUS: ignored, already transitioning');
      return;
    }
    isPlayQueueTransitioning = true;
    commit('SET_IS_PLAY_QUEUE_TRANSITIONING', true);
    try {
      commit('plexclients/DECREMENT_ACTIVE_PLAY_QUEUE_SELECTED_ITEM_OFFSET', null, { root: true });
      await dispatch('PLAY_ACTIVE_PLAY_QUEUE_SELECTED_ITEM');
    } finally {
      isPlayQueueTransitioning = false;
      commit('SET_IS_PLAY_QUEUE_TRANSITIONING', false);
    }
  },

  PLAY_ACTIVE_PLAY_QUEUE_SELECTED_ITEM: async ({ dispatch, commit, rootGetters }) => {
    await dispatch('CANCEL_PERIODIC_PLEX_TIMELINE_UPDATE');
    await dispatch('SEND_PLEX_TIMELINE_UPDATE', {
      state: 'stopped',
      continuing: 1,
    });

    await dispatch(
      'plexclients/UPDATE_STATE_FROM_ACTIVE_PLAY_QUEUE_SELECTED_ITEM',
      null,
      { root: true },
    );
    // TODO: maybe plex indicates ongoing media index?
    commit('SET_MEDIA_INDEX', 0);
    commit(
      'SET_OFFSET_MS',
      rootGetters['plexclients/GET_ACTIVE_PLAY_QUEUE_SELECTED_ITEM'].viewOffset || 0,
    );
    commit('SET_PLAYER_STATE', 'buffering');
    commit('SET_MASK_PLAYER_STATE', true);
    await dispatch('synclounge/PROCESS_MEDIA_UPDATE', true, { root: true });

    await dispatch('CHANGE_PLAYER_SRC');
    await dispatch('PRESS_PLAY');
    await dispatch('synclounge/PROCESS_MEDIA_UPDATE', true, { root: true });

    // Purposefully not awaited
    dispatch('START_PERIODIC_PLEX_TIMELINE_UPDATE');

    await dispatch('plexclients/UPDATE_ACTIVE_PLAY_QUEUE', null, { root: true });
  },

  SKIP_INTRO: async ({ dispatch, commit, rootGetters }, { userInitiated = true } = {}) => {
    const introMarker = rootGetters['plexclients/GET_ACTIVE_MEDIA_METADATA_INTRO_MARKER'];
    if (!introMarker) {
      return;
    }
    const introEnd = introMarker.endTimeOffset;
    console.debug('SKIP_INTRO', introEnd);
    await dispatch('DISPLAY_NOTIFICATION', {
      text: 'Skipping intro',
      color: 'info',
    }, { root: true });

    commit('SET_OFFSET_MS', introEnd);
    setCurrentTimeMs(introEnd, { userInitiated });
  },

  ...subtitleActions,
};
