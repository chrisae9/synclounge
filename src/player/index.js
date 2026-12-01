import { buildPlaybackDiagnostics } from '@/utils/playbackdiagnostics';
import { hasPendingUserSeek, recordSeekIntent } from './seekIntent';
import {
  getPlayer, getRawPlayer, setPlayer, getOverlay, setOverlay, isCasting, setControlsCleanup,
} from './state';

let cachedDuration = 0;

export const areControlsShown = () => !getOverlay() || getOverlay().getControls().isOpaque();

export const getControlsOffset = (fallbackHeight) => (getRawPlayer()?.getMediaElement()?.offsetHeight
  || fallbackHeight) * 0.025 + 48 || 0;

export const getControlsOffsetWithVisibility = (fallbackHeight) => (areControlsShown()
  ? getControlsOffset(fallbackHeight) : 0);

export const isPaused = () => getPlayer()?.getMediaElement()?.paused;

export const isPresentationPaused = () => isPaused() && !getOverlay().getControls().isSeeking();

export const isBuffering = () => getPlayer()?.isBuffering();

export const isPlaying = () => !isPaused() && !isBuffering();

export const getCurrentTime = () => getPlayer()?.getMediaElement()?.currentTime;

export const getCurrentTimeMs = () => (getPlayer()?.getMediaElement()?.currentTime ?? 0) * 1000;

export const getDurationMs = () => {
  const media = getPlayer()?.getMediaElement();
  if (!media) return 0;
  const { duration } = media;
  if (Number.isFinite(duration)) {
    cachedDuration = duration * 1000;
  }
  return cachedDuration;
};

export const getVolume = () => getPlayer().getMediaElement().volume;

export const setVolume = (volume) => {
  getPlayer().getMediaElement().volume = volume;
};

export const play = async () => {
  try {
    const playPromise = getPlayer().getMediaElement().play();
    // Timeout after 10s to prevent play() from hanging indefinitely
    // (can happen when media is still loading or in some browser states)
    const result = await Promise.race([
      playPromise.then(() => true),
      new Promise((resolve) => {
        setTimeout(() => resolve(false), 10000);
      }),
    ]);
    if (!result) {
      console.warn('play(): timed out after 10s');
    }
    return result;
  } catch (e) {
    if (e.name === 'NotAllowedError') {
      console.warn('play(): autoplay blocked by browser policy');
      return false;
    }
    if (e.name !== 'AbortError') {
      console.error('play() failed:', e);
    }
    return false;
  }
};
export const pause = () => getPlayer().getMediaElement().pause();

export const isTimeInBufferedRange = (timeMs) => {
  const bufferedTimeRange = getPlayer().getMediaElement().buffered;

  // There can be multiple ranges
  for (let i = 0; i < bufferedTimeRange.length; i += 1) {
    if (timeMs >= bufferedTimeRange.start(i) * 1000 && timeMs <= bufferedTimeRange.end(i) * 1000) {
      return true;
    }
  }

  return false;
};

export const isMediaElementAttached = () => Boolean(getPlayer()?.getMediaElement?.());

export const addEventListener = (...args) => getRawPlayer().addEventListener(...args);

export const removeEventListener = (...args) => getRawPlayer().removeEventListener(...args);

const addMediaElementEventListener = (...args) => getRawPlayer()
  ?.getMediaElement()
  ?.addEventListener(...args);

const removeMediaElementEventListener = (...args) => getRawPlayer()
  ?.getMediaElement()
  ?.removeEventListener(...args);

// TODO: potentialy make cancellable
export const waitForMediaElementEvent = ({ signal, type }) => new Promise((resolve, reject) => {
  if (!signal || !signal.pr) {
    reject(new Error('waitForMediaElementEvent: invalid signal'));
    return;
  }

  signal.pr.catch((e) => {
    removeMediaElementEventListener(type, resolve);
    reject(e);
  });

  addMediaElementEventListener(type, resolve, { once: true });
});

export const cancelTrickPlay = () => getPlayer().cancelTrickPlay();

export const load = (...args) => {
  cachedDuration = 0;
  return getPlayer().load(...args);
};

export const unload = (...args) => {
  cachedDuration = 0;
  return getPlayer().unload(...args);
};

export const getPlaybackRate = () => getPlayer().getPlaybackRate();

export const setPlaybackRate = (rate) => {
  getPlayer().getMediaElement().playbackRate = rate;
};

export const setCurrentTimeMs = (timeMs, { userInitiated = false } = {}) => {
  // Let a deliberate request settle before the next periodic correction.
  if (!userInitiated && hasPendingUserSeek()) return;
  const video = getPlayer().getMediaElement();
  const target = timeMs / 1000;
  if (video.currentTime === target) return;
  recordSeekIntent(userInitiated);
  try {
    video.currentTime = target;
  } catch (error) {
    recordSeekIntent();
    throw error;
  }
};

export const getSmallPlayButton = () => getOverlay().getControls().getControlsContainer()
  .querySelector('.shaka-controls-button-panel .shaka-play-button');

export const getBigPlayButton = () => getOverlay().getControls().getControlsContainer()
  .querySelector('.shaka-big-buttons-container .shaka-play-button');

export const getDimensions = () => {
  const {
    videoWidth, videoHeight, offsetWidth, offsetHeight,
  } = getRawPlayer().getMediaElement();

  return {
    videoWidth,
    videoHeight,
    offsetWidth,
    offsetHeight,
  };
};

export const insertElementBeforeVideo = (element) => {
  const parent = getRawPlayer().getMediaElement().parentNode;

  parent.insertBefore(element, getRawPlayer().getMediaElement());
};

export const getMediaElement = () => getRawPlayer()?.getMediaElement?.() || null;

export const getPlaybackDiagnostics = () => ({
  ...buildPlaybackDiagnostics({
    mediaElement: getPlayer()?.getMediaElement?.() || null,
    stats: getPlayer()?.getStats?.(),
  }),
  isCasting: isCasting(),
  buffering: isBuffering() ?? null,
});

export { isCasting };

export const addCastStatusListener = (callback) => {
  const castProxy = getOverlay()?.getControls()?.getCastProxy();
  if (castProxy) {
    castProxy.addEventListener('caststatuschanged', callback);
    console.debug('Cast status listener registered');
  } else {
    console.debug('Cast proxy not available, cast status listener not registered');
  }
};

export const removeCastStatusListener = (callback) => {
  const castProxy = getOverlay()?.getControls()?.getCastProxy();
  if (castProxy) {
    castProxy.removeEventListener('caststatuschanged', callback);
  }
};

export const destroy = async () => {
  setControlsCleanup(null);
  const savedOverlay = getOverlay();
  const savedPlayer = getRawPlayer();
  setPlayer(null);
  setOverlay(null);
  cachedDuration = 0;
  if (savedOverlay) {
    try {
      await savedOverlay.destroy();
    } catch (error) {
      await savedPlayer?.destroy();
      throw error;
    }
  } else {
    await savedPlayer?.destroy();
  }
};
