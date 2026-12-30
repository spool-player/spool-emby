// SPDX-License-Identifier: MPL-2.0
// The DeviceProfile Emby negotiates playback against, built from what
// Spool reports this device decodes and the ceiling the viewer chose.
import { records, text } from './dto.mjs';
import { videoStreams } from './items.mjs';

// What .ts carries; Emby converts AV1 and VP9.
const hlsPreference = ['hevc', 'h264'];
const textSubtitles = ['srt', 'ass', 'ssa', 'vtt'];
const subtitleFormats = textSubtitles.concat('pgssub', 'dvdsub', 'dvbsub');

export function maxBitrate(context, inLocalNetwork) {
    return context.maxBitrate || (context.unlimitedLocalNetwork && inLocalNetwork ? 1000000000 : 0)
        || context.preferredMaxBitrate || context.measuredBitrate || 120000000;
}

export function maxHeight(context) {
    return context.maxHeight || context.preferredMaxHeight || 0;
}

export function deviceProfile(context, inLocalNetwork) {
    // Never raise an explicit ceiling, even below the speed probe's 1 Mbps floor.
    const bitrate = Math.min(maxBitrate(context, inLocalNetwork), 1000000000);
    const height = maxHeight(context);
    const codecs = (context.videoCodecs || []).map(c => String(c).trim().toLowerCase()).filter(Boolean);
    const restrict = Boolean(context.restrictVideoCodecs);
    // mpv decodes every audio format itself, so audio never forces a transcode.
    const directPlay = [{ Type: 'Audio' }];
    if (!restrict)
        directPlay.unshift({ Type: 'Video' });
    else if (codecs.length > 0)
        directPlay.unshift({ Type: 'Video', VideoCodec: codecs.join(',') });
    const output = restrict ? hlsPreference.filter(c => codecs.indexOf(c) >= 0) : hlsPreference;
    return {
        Name: 'Spool',
        MaxStreamingBitrate: bitrate,
        MaxStaticBitrate: bitrate,
        MusicStreamingTranscodingBitrate: Math.min(bitrate, 320000),
        DirectPlayProfiles: directPlay,
        // Not .mp4: after a jump Emby's pieces start at zero again and only a new start
        // piece says where they belong, so playback never went on there.
        TranscodingProfiles: (output.length ? [{
            Type: 'Video', Container: 'ts', Protocol: 'hls', Context: 'Streaming',
            AudioCodec: 'aac,ac3,eac3,mp3', VideoCodec: output.join(','),
            MaxAudioChannels: '6', MinSegments: 2, BreakOnNonKeyFrames: false
        }] : []).concat([
            { Type: 'Audio', Container: 'ts', Protocol: 'hls', Context: 'Streaming', AudioCodec: 'aac' },
            { Type: 'Audio', Container: 'mp3', Protocol: 'http', Context: 'Streaming', AudioCodec: 'mp3' }
        ]),
        ContainerProfiles: [],
        // Missing dimensions must not silently defeat an explicit height ceiling.
        CodecProfiles: height > 0 ? [{ Type: 'Video', Conditions: [{
            Condition: 'LessThanEqual', Property: 'Height', Value: String(height), IsRequired: true
        }] }] : [],
        // The host can play embedded tracks and fetch same-origin sidecars.
        SubtitleProfiles: [].concat(...subtitleFormats.map(f => [{ Format: f, Method: 'Embed' }]
            .concat(textSubtitles.includes(f) ? [{ Format: f, Method: 'External' }] : [], { Format: f, Method: 'Encode' }))),
        ResponseProfiles: []
    };
}

// A remux preference is not permission to serve the unbounded original file.
export function canCopySource(source, context, inLocalNetwork, audio) {
    if (source.Bitrate > maxBitrate(context, inLocalNetwork))
        return false;
    const ceiling = context.maxBitrate || (!(context.unlimitedLocalNetwork && inLocalNetwork) && context.preferredMaxBitrate);
    if (ceiling && (typeof source.Bitrate !== 'number' || !Number.isFinite(source.Bitrate) || source.Bitrate <= 0))
        return false;
    const height = maxHeight(context);
    const codecs = (context.videoCodecs || []).map(c => String(c).trim().toLowerCase());
    const videos = videoStreams(source.MediaStreams);
    if (!videos.length && (height || context.restrictVideoCodecs))
        return audio === true || (audio === undefined && records(source.MediaStreams).some(s => s.Type === 'Audio'));
    return videos.every(video =>
        (!height || (Number.isSafeInteger(video.Height) && video.Height > 0 && video.Height <= height))
        && (!context.restrictVideoCodecs || codecs.includes(text(video.Codec).toLowerCase())));
}
