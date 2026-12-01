import {
  describe, it, expect, vi,
} from 'vitest';
import slplayerGetters from '@/store/modules/slplayer/getters';
import mutations from '@/store/modules/slplayer/mutations';

vi.mock('@/utils/mediasupport', () => ({
  isVideoSupported: vi.fn(({ codec }) => codec !== 'vp9'),
  isAudioSupported: vi.fn(({ codec }) => ['aac', 'mp3'].includes(codec)),
  isContainerSupported: vi.fn(({ container }) => container === 'mp4'),
}));

describe('slplayer Plex profile extras', () => {
  it.each([
    [20000, '1920x1080'], [12000, '1920x1080'], [10000, '1920x1080'],
    [8000, '1920x1080'], [4000, '1280x720'], [3000, '1280x720'],
    [2000, '1280x720'], [1500, '720x480'], [720, undefined], [null, undefined],
  ])('limits quality %s to its advertised resolution', (bitrate, resolution) => {
    const params = slplayerGetters.GET_DECISION_AND_START_PARAMS({}, {}, {}, {
      'settings/GET_SLPLAYERQUALITY': bitrate,
      'plex/GET_PLEX_BASE_PARAMS': () => ({}),
    });
    expect(params.videoResolution).toBe(resolution);
    expect(params.maxVideoBitrate).toBe(bitrate ?? undefined);
    if (bitrate === null) expect(params).not.toHaveProperty('videoResolution');
  });

  it.each([[null, 8000], [20000, 8000], [4000, 4000]])(
    'limits video-quota recovery with a %s personal limit and drops it on the next item',
    (selected, expectedLimit) => {
      const state = { videoQuotaFallback: true };
      const root = { 'settings/GET_SLPLAYERQUALITY': selected, 'plex/GET_PLEX_BASE_PARAMS': () => ({}) };
      const getters = {
        GET_STREAMING_PROTOCOL: 'dash',
        GET_HEVC_VIDEO_STREAM: { codec: 'hevc' },
        GET_CAN_DIRECT_STREAM_HEVC_VIDEO: true,
      };
      getters.GET_FORCE_TRANSCODE = slplayerGetters.GET_FORCE_TRANSCODE(state, getters, {}, root);
      getters.GET_SHOULD_FORCE_VIDEO_TRANSCODE = slplayerGetters.GET_SHOULD_FORCE_VIDEO_TRANSCODE(state, getters);
      expect(slplayerGetters.GET_DECISION_AND_START_PARAMS(state, getters, {}, root)).toMatchObject({
        directStream: 0, directPlay: 0, videoCodec: 'h264', audioCodec: 'aac', maxVideoBitrate: expectedLimit,
      });
      const profile = slplayerGetters.GET_PLEX_PROFILE_EXTRAS(state, getters, {}, root);
      expect(profile).toContain(`value=${expectedLimit}&replace=true`);
      expect(profile).not.toContain('videoCodec=hevc');
      mutations.SET_MEDIA_INDEX(state, 0);
      expect(state.videoQuotaFallback).toBe(false);
      expect(root['settings/GET_SLPLAYERQUALITY']).toBe(selected);
    },
  );

  it('uses Plex Web-style DASH profile extras for browser-supported HEVC playback', () => {
    const getters = {
      GET_STREAMING_PROTOCOL: 'dash',
      GET_FORCE_TRANSCODE: false,
      GET_STREAMS: [
        { streamType: 1, codec: 'hevc', bitDepth: 10 },
      ],
      GET_HEVC_VIDEO_STREAM: { streamType: 1, codec: 'hevc', bitDepth: 10 },
      GET_CAN_DIRECT_STREAM_HEVC_VIDEO: true,
    };
    const rootGetters = {
      'settings/GET_SLPLAYERQUALITY': null,
    };

    const extras = slplayerGetters.GET_PLEX_PROFILE_EXTRAS({}, getters, {}, rootGetters);

    expect(extras).toContain('protocol=dash');
    expect(extras).toContain('videoCodec=hevc');
    expect(extras).toContain('videoCodec=h264%2Chevc');
    expect(extras).toContain('audioCodec=aac');
    expect(extras).toContain('scope=videoCodec&scopeName=hevc');
    expect(extras).toContain('name=video.bitDepth&value=10');
    expect(extras).toContain('scope=videoTranscodeTarget&scopeName=hevc');
    expect(extras).toContain('name=video.colorTrc');
  });

  it('uses DASH direct-stream video with AAC audio transcode for supported HEVC browsers', () => {
    const state = { session: 'test-session' };
    const getters = {
      GET_MEDIA_INDEX: 0,
      GET_STREAMING_PROTOCOL: 'dash',
      CAN_DIRECT_PLAY: false,
      GET_FORCE_TRANSCODE: false,
      GET_SHOULD_FORCE_VIDEO_TRANSCODE: false,
      GET_HEVC_VIDEO_STREAM: { streamType: 1, codec: 'hevc', bitDepth: 10 },
      GET_CAN_DIRECT_STREAM_HEVC_VIDEO: true,
      GET_PLEX_SERVER_LOCATION: 'wan',
      GET_SUBTITLE_PARAMS: { subtitles: 'auto', advancedSubtitles: 'text' },
      GET_X_PLEX_SESSION_ID: 'plex-session',
      GET_PLEX_PROFILE_EXTRAS: 'profile-extra',
      GET_PLEX_SERVER_ACCESS_TOKEN: 'token',
    };
    const rootGetters = {
      'plexclients/GET_ACTIVE_MEDIA_METADATA': { key: '/library/metadata/20957' },
      'settings/GET_SLPLAYERQUALITY': null,
      'plex/GET_PLEX_BASE_PARAMS': () => ({ 'X-Plex-Token': 'token' }),
    };

    const params = slplayerGetters.GET_DECISION_AND_START_PARAMS(state, getters, {}, rootGetters);

    expect(params.protocol).toBe('dash');
    expect(params.directPlay).toBe(0);
    expect(params.directStream).toBe(1);
    expect(params.directStreamAudio).toBe(0);
    expect(params.autoAdjustSubtitle).toBe(1);
    expect(params.videoCodec).toBeUndefined();
    expect(params.audioCodec).toBeUndefined();
  });

  it('forces H.264/AAC transcode when HEVC video cannot be direct-streamed', () => {
    const state = { session: 'test-session' };
    const getters = {
      GET_MEDIA_INDEX: 0,
      GET_STREAMING_PROTOCOL: 'dash',
      CAN_DIRECT_PLAY: false,
      GET_FORCE_TRANSCODE: false,
      GET_SHOULD_FORCE_VIDEO_TRANSCODE: true,
      GET_HEVC_VIDEO_STREAM: { streamType: 1, codec: 'hevc', bitDepth: 10 },
      GET_CAN_DIRECT_STREAM_HEVC_VIDEO: false,
      GET_PLEX_SERVER_LOCATION: 'wan',
      GET_SUBTITLE_PARAMS: { subtitles: 'auto', advancedSubtitles: 'text' },
      GET_X_PLEX_SESSION_ID: 'plex-session',
      GET_PLEX_PROFILE_EXTRAS: 'profile-extra',
      GET_PLEX_SERVER_ACCESS_TOKEN: 'token',
    };
    const rootGetters = {
      'plexclients/GET_ACTIVE_MEDIA_METADATA': { key: '/library/metadata/20957' },
      'settings/GET_SLPLAYERQUALITY': null,
      'plex/GET_PLEX_BASE_PARAMS': () => ({ 'X-Plex-Token': 'token' }),
    };

    const params = slplayerGetters.GET_DECISION_AND_START_PARAMS(state, getters, {}, rootGetters);

    expect(params.directPlay).toBe(0);
    expect(params.directStream).toBe(0);
    expect(params.directStreamAudio).toBe(0);
    expect(params.videoCodec).toBe('h264');
    expect(params.audioCodec).toBe('aac');
  });

  it('keeps high-bitrate supported HEVC browser playback on DASH instead of falling back to HLS', () => {
    const getters = {
      IS_IN_BUGGY_CHROME_STATE: true,
      GET_HEVC_VIDEO_STREAM: { streamType: 1, codec: 'hevc', bitDepth: 10 },
      GET_CAN_DIRECT_STREAM_HEVC_VIDEO: true,
    };
    const rootGetters = {
      GET_BROWSER: { os: 'macOS' },
    };
    const state = { streamingProtocol: 'dash' };

    const protocol = slplayerGetters.GET_STREAMING_PROTOCOL(state, getters, {}, rootGetters);

    expect(protocol).toBe('dash');
  });

  it.each(['iOS', 'iPadOS'])('uses HLS on %s even when HEVC browser logic would prefer DASH', (os) => {
    const getters = {
      IS_IN_BUGGY_CHROME_STATE: false,
      GET_HEVC_VIDEO_STREAM: { streamType: 1, codec: 'hevc', bitDepth: 10 },
      GET_CAN_DIRECT_STREAM_HEVC_VIDEO: true,
    };
    const rootGetters = {
      GET_BROWSER: { os },
    };
    const state = { streamingProtocol: 'dash' };

    const protocol = slplayerGetters.GET_STREAMING_PROTOCOL(state, getters, {}, rootGetters);

    expect(protocol).toBe('hls');
  });
});

describe('selected audio compatibility', () => {
  const streams = [
    { streamType: 1, codec: 'h264', bitrate: 8000 },
    { streamType: 2, codec: 'dca', selected: true },
    { streamType: 2, codec: 'aac', selected: false },
  ];
  it('rejects direct play when only an unselected audio track is supported', () => {
    expect(slplayerGetters.CAN_DIRECT_PLAY({ allowDirectPlay: true }, {
      GET_PART: { container: 'mp4' }, GET_STREAMS: streams,
    }, {}, {})).toBe(false);
  });
  it('requests audio conversion without forcing supported video to transcode', () => {
    const audioTranscode = slplayerGetters.GET_SHOULD_TRANSCODE_AUDIO({}, { GET_STREAMS: streams });
    expect(audioTranscode).toBe(true);
    const params = slplayerGetters.GET_DECISION_AND_START_PARAMS({}, {
      GET_SHOULD_TRANSCODE_AUDIO: audioTranscode, CAN_DIRECT_PLAY: false,
    }, {}, { 'plex/GET_PLEX_BASE_PARAMS': () => ({}) });
    expect(params.directPlay).toBe(0);
    expect(params.directStream).toBe(1);
    expect(params.directStreamAudio).toBe(0);
    expect(params.audioCodec).toBe('aac');
    expect(params.videoCodec).toBeUndefined();
  });
  it('keeps direct play for the supported selected track even with an unsupported alternative', () => {
    const selected = streams.map((s) => ({ ...s, selected: s.codec === 'aac' }));
    expect(slplayerGetters.CAN_DIRECT_PLAY({ allowDirectPlay: true }, {
      GET_PART: { container: 'mp4' }, GET_STREAMS: selected,
    }, {}, {})).toBe(true);
    expect(slplayerGetters.GET_SHOULD_TRANSCODE_AUDIO({}, { GET_STREAMS: selected })).toBe(false);
  });
  it('checks the first audio track when Plex does not mark a selected track', () => {
    const unmarked = streams.map((s) => ({ ...s, selected: false }));
    expect(slplayerGetters.GET_SHOULD_TRANSCODE_AUDIO({}, { GET_STREAMS: unmarked })).toBe(true);
    expect(slplayerGetters.GET_SHOULD_TRANSCODE_AUDIO({}, { GET_STREAMS: [] })).toBe(false);
  });
  it('rejects the incident DTS track despite three supported MP3 alternatives', () => {
    const incident = [streams[0], streams[1], ...Array.from({ length: 3 }, () => ({ streamType: 2, codec: 'mp3' }))];
    expect(slplayerGetters.CAN_DIRECT_PLAY({ allowDirectPlay: true }, {
      GET_PART: { container: 'mp4' }, GET_STREAMS: incident,
    }, {}, {})).toBe(false);
    expect(slplayerGetters.GET_SHOULD_TRANSCODE_AUDIO({}, { GET_STREAMS: incident })).toBe(true);
  });
});
