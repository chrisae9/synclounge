import { getRandomPlexId } from '@/utils/random';
import { subtitlePositions, subtitleSizes, subtitleColors } from '@/utils/subtitleutils';

const state = () => ({
  session: null,
  bufferingHistory: [],
  qualityRecommendation: null,
  xplexsessionId: getRandomPlexId(),
  plexDecision: null,
  mediaIndex: 0,
  offsetMs: 0,
  syncSeekTarget: null,
  playerState: 'stopped',
  playerControlsShown: false,
  playerControlsShownInterval: null,
  bufferingEventListener: null,
  clickEventListener: null,
  errorEventListener: null,
  plexTimelineUpdaterCancelToken: null,
  playerDestroyCancelToken: null,
  isPlayerInitialized: false,
  playerInitializedDeferredPromise: null,
  shouldPlayOnLoad: null,

  // This is used to signal whether to mask the player state (time, etc) when sending updates
  // before the media is loaded
  maskPlayerState: false,
  isInPictureInPicture: false,
  isCasting: false,
  castStatusListener: null,
  castSyncInterval: null,

  // Subtitle state
  originalSubtitleResolutionXCache: null,
  originalSubtitleResolutionYCache: null,

  subtitleSize: subtitleSizes.Normal,
  subtitlePosition: subtitlePositions.Bottom,
  subtitleColor: subtitleColors.White,
  subtitleOffset: 0,
  streamingProtocol: 'dash',
  isChangingSource: false,
  isPlayQueueTransitioning: false,
  forceTranscodeRetry: false,
  videoQuotaFallback: false,
  forceBurnSubtitles: false,
  allowDirectPlay: true,
  autoplayBlocked: false,
});

export default state;
