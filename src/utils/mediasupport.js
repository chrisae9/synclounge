const h264Profiles = {
  unknown: 0,
  simple: 66,
  base: 66,
  main: 77,
  high: 100,
  422: 122,
  high10: 110,
  444: 144,
  extended: 88,
  scalablebase: 83,
  scalablehigh: 86,
  multiviewhigh: 118,
  stereohigh: 128,
  constrainedbase: 256,
  ucconstrainedhigh: 257,
  ucscalableconstrainedbase: 258,
  ucscalableconstrainedhigh: 259,
};

const isMediaTypeSupported = (mime) => {
  const mediaSource = window.ManagedMediaSource || window.MediaSource;
  return mediaSource ? mediaSource.isTypeSupported(mime) : false;
};

const getH264Mime = ({ profile, level }) => {
  // https://blog.pearce.org.nz/2013/11/what-does-h264avc1-codecs-parameters.html
  // Making avc1.PPCCLL
  const videoProfile = h264Profiles[profile.toLowerCase()] || 0;
  const ppcc = videoProfile.toString(16).padStart(2, '0').padEnd(4, '0');
  // Note: I'm ignoring the constraint_set flags because I appear I don't really need to set them
  // and it looks like the microsoft profiles may set them too

  const ee = Number(level).toString(16).padStart(2, '0');

  return `video/mp4; codecs="avc1.${ppcc}${ee}"`;
};

const getH265Mime = ({ profile, level }) => {
  function getProfileSpace(p) {
    // TODO: add more HEVC profile space
    switch (p) {
      case 'high':
      case 'main':
        return 1;
      case 'main 10':
        return 2;
      default:
        return 1000;
    }
  }

  function getProfileIndicator(p) {
    // TODO: same as profile space?
    switch (p) {
      case 'high':
      case 'main':
        return 1;
      case 'main 10':
        return 2;
      default:
        return 1000;
    }
  }

  function getTier(p) {
    // TODO: make sure this is correct
    switch (p) {
      case 'high':
        return 'H';
      default:
        return 'L';
    }
  }

  const ps = getProfileSpace(profile.toLowerCase());
  const pi = getProfileIndicator(profile.toLowerCase());
  const t = getTier(profile.toLowerCase());

  return `video/mp4; codecs="hev1.${ps}.${pi}.${t}${level}.B0"`;
};

export const getVideoSupportDetails = (videoStream) => {
  const { codec, profile, level } = videoStream || {};
  // An unanalyzed Plex file may omit stream, profile or level. Request a
  // transcode instead of throwing before we can send the Plex decision request.
  if (!codec || (['h264', 'hevc', 'h265', 'hev1'].includes(codec)
    && (typeof profile !== 'string' || !profile.trim()
      || !Number.isInteger(Number(level)) || Number(level) <= 0))) {
    return { codec, mime: null, supported: false };
  }
  let mime;
  switch (codec) {
    case 'h264': {
      mime = getH264Mime(videoStream);
      break;
    }

    case 'h265':
    case 'hev1':
    case 'hevc': {
      mime = getH265Mime(videoStream);
      break;
    }

    case 'av1': {
      // TODO: replace with proper AV1 mime type forming
      mime = 'video/mp4; codecs="av01.0.00M.08"';
      break;
    }

    default: {
      mime = `video/mp4; codecs="${codec}"`;
      break;
    }
  }
  const supported = isMediaTypeSupported(mime);
  console.debug(`isVideoSupported: ${codec} → ${mime} → ${supported}`);
  return { codec, mime, supported };
};

export const isVideoSupported = (videoStream) => getVideoSupportDetails(videoStream).supported;

const aacProfiles = {
  main: 1,
  lc: 2,
  ssr: 3,
  ltp: 4,
  sbr: 5,
  scalable: 6,
  // TODO: fill out the rest based on how plex reports the profiles
  ps: 29,
};

const getAACMime = (profile) => {
  const aacProfileNum = aacProfiles[profile] || 0;
  return `audio/mp4; codecs="mp4a.40.${aacProfileNum}"`;
};

export const isAudioSupported = ({ codec, profile }) => {
  let mime;
  switch (codec) {
    case 'aac': {
      mime = getAACMime(profile);
      break;
    }

    default: {
      mime = `audio/mp4; codecs="${codec}"`;
      break;
    }
  }
  const supported = isMediaTypeSupported(mime);
  console.debug(`isAudioSupported: ${codec} → ${mime} → ${supported}`);
  return supported;
};

const supportedContainers = [
  'mp4',
  'mkv',
  'webm',
  'ogg',
  'wav',
];

export const isContainerSupported = ({ container }) => {
  const supported = supportedContainers.includes(container);
  if (!supported) {
    console.debug(`isContainerSupported: '${container}' not in [${supportedContainers}]`);
  }
  return supported;
};
