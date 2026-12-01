import stateFactory from './state';

export default {
  CLEAR_QUALITY_RECOVERY: (state) => {
    state.bufferingHistory = [];
    state.qualityRecommendation = null;
  },
  SET_QUALITY_RECOMMENDATION: (state, value) => { state.qualityRecommendation = value; },
  RECORD_BUFFERING_EPISODE: (state, episode) => {
    state.bufferingHistory = [...state.bufferingHistory
      .filter(({ at }) => episode.at - at < 120000).slice(-119), episode];
  },
  RESET: (state) => {
    Object.assign(state, stateFactory());
  },

  SET_PLAYER_STATE: (state, playerState) => {
    state.playerState = playerState;
  },

  SET_SESSION: (state, session) => {
    state.session = session;
  },

  SET_OFFSET_MS: (state, offset) => {
    state.offsetMs = offset;
  },

  SET_SYNC_SEEK_TARGET: (state, target) => {
    state.syncSeekTarget = target;
  },

  SET_MEDIA_INDEX: (state, index) => {
    state.mediaIndex = index;
    state.videoQuotaFallback = false;
  },

  SET_VIDEO_QUOTA_FALLBACK: (state, enabled) => {
    state.videoQuotaFallback = enabled;
  },

  SET_PLEX_DECISION: (state, decision) => {
    state.plexDecision = decision;
  },

  // DOM attributes aren't reactive so you have to update this periodically
  UPDATE_PLAYER_CONTROLS_SHOWN: (state, shown) => {
    state.playerControlsShown = shown;
  },

  SET_PLAYER_CONTROLS_SHOWN_INTERVAL: (state, interval) => {
    state.playerControlsShownInterval = interval;
  },

  STOP_UPDATE_PLAYER_CONTROLS_SHOWN_INTERVAL: (state) => {
    clearInterval(state.playerControlsShownInterval);
    state.playerControlsShownInterval = null;
  },

  SET_BUFFERING_EVENT_LISTENER: (state, listener) => {
    state.bufferingEventListener = listener;
  },

  SET_CLICK_EVENT_LISTENER: (state, listener) => {
    state.clickEventListener = listener;
  },

  SET_ERROR_EVENT_LISTENER: (state, listener) => {
    state.errorEventListener = listener;
  },

  SET_PLEX_TIMELINE_UPDATER_CANCEL_TOKEN: (state, token) => {
    state.plexTimelineUpdaterCancelToken = token;
  },

  SET_PLAYER_DESTROY_CANCEL_TOKEN: (state, token) => {
    state.playerDestroyCancelToken = token;
  },

  SET_IS_PLAYER_INITIALIZED: (state, isInitialized) => {
    state.isPlayerInitialized = isInitialized;
  },

  SET_PLAYER_INITIALIZED_DEFERRED_PROMISE: (state, deferred) => {
    state.playerInitializedDeferredPromise = deferred;
  },

  SET_SHOULD_PLAY_ON_LOAD: (state, shouldPlay) => {
    state.shouldPlayOnLoad = shouldPlay;
  },

  SET_MASK_PLAYER_STATE: (state, mask) => {
    state.maskPlayerState = mask;
  },

  SET_IS_IN_PICTURE_IN_PICTURE: (state, isIn) => {
    state.isInPictureInPicture = isIn;
  },

  SET_ORIGINAL_SUBTITLE_RESOLUTION_X_CACHE: (state, resolution) => {
    state.originalSubtitleResolutionXCache = resolution;
  },

  SET_ORIGINAL_SUBTITLE_RESOLUTION_Y_CACHE: (state, resolution) => {
    state.originalSubtitleResolutionYCache = resolution;
  },

  SET_SUBTITLE_SIZE: (state, size) => {
    state.subtitleSize = size;
  },

  SET_SUBTITLE_POSITION: (state, position) => {
    state.subtitlePosition = position;
  },

  SET_SUBTITLE_COLOR: (state, color) => {
    state.subtitleColor = color;
  },

  SET_SUBTITLE_OFFSET: (state, offset) => {
    state.subtitleOffset = offset;
  },

  SET_STREAMING_PROTOCOL: (state, protocol) => {
    state.streamingProtocol = protocol;
  },

  SET_IS_CHANGING_SOURCE: (state, isChanging) => {
    state.isChangingSource = isChanging;
  },

  SET_IS_PLAY_QUEUE_TRANSITIONING: (state, isTransitioning) => {
    state.isPlayQueueTransitioning = isTransitioning;
  },

  SET_FORCE_TRANSCODE_RETRY: (state, force) => {
    state.forceTranscodeRetry = force;
  },

  SET_FORCE_BURN_SUBTITLES: (state, forceBurn) => {
    state.forceBurnSubtitles = forceBurn;
  },

  SET_IS_CASTING: (state, casting) => {
    state.isCasting = casting;
  },

  SET_CAST_STATUS_LISTENER: (state, listener) => {
    state.castStatusListener = listener;
  },

  SET_CAST_SYNC_INTERVAL: (state, interval) => {
    state.castSyncInterval = interval;
  },

  CLEAR_CAST_SYNC_INTERVAL: (state) => {
    clearInterval(state.castSyncInterval);
    state.castSyncInterval = null;
  },

  SET_ALLOW_DIRECT_PLAY: (state, allow) => {
    state.allowDirectPlay = allow;
  },

  SET_AUTOPLAY_BLOCKED: (state, value) => {
    state.autoplayBlocked = value;
  },
};
