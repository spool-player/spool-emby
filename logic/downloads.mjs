// SPDX-License-Identifier: MPL-2.0
// Offline files use their own HTTP profile and device/session, never playback HLS.
import { id, itemId, text } from './dto.mjs';
import { mediaSources, ticks, videoStreams } from './items.mjs';

export function createDownloads({ request, userPath, segment, query, streamUrl, server, token, device, userId }) {
    let sequence = 0;
    const active = new Map();
    const devicePrefix = (device.id || 'spool') + '-download-';
    function finite(raw, source) {
        return raw && raw.IsFolder !== true && raw.Type !== 'LiveTvChannel' && raw.Type !== 'TvChannel'
            && !(raw.PartCount > 1) && !(raw.AdditionalPartCount > 0) && !(source.PartCount > 1)
            && !source.IsInfiniteStream && !source.RequiresOpening && !source.RequiresClosing
            && !source.LiveStreamId && !source.RequiresLooping && !source.IsRemote && source.Protocol === 'File'
            && (!source.VideoType || source.VideoType === 'VideoFile');
    }
    function profile(args) {
        const bitrate = args.maxBitrate || 8000000;
        return { Name: 'Spool offline', MaxStreamingBitrate: bitrate, MaxStaticBitrate: bitrate,
            DirectPlayProfiles: [], ContainerProfiles: [], CodecProfiles: [], ResponseProfiles: [],
            SubtitleProfiles: [], TranscodingProfiles: [{ Type: 'Video', Container: 'mp4', Protocol: 'http',
                Context: 'Streaming', VideoCodec: 'h264', AudioCodec: 'aac', MaxAudioChannels: '2',
                MaxHeight: args.maxHeight || undefined, EstimateContentLength: false }] };
    }
    function progressive(source, playback, args, downloadDevice) {
        if (source.SupportsTranscoding !== true || source.TranscodingContainer !== 'mp4'
            || source.TranscodingSubProtocol !== 'http' || !id(playback.PlaySessionId) || !source.TranscodingUrl)
            throw new Error('download_transcode_unavailable');
        const media = streamUrl(source.TranscodingUrl);
        const path = media.endpoint.slice(server.length);
        const expected = /^\/emby\/Videos\/([^/]+)\/stream\.mp4$/i.exec(path);
        if (!expected || decodeURIComponent(expected[1]) !== args.itemId)
            throw new Error('download_transcode_unavailable');
        const parameters = Object.create(null);
        for (const [name, value] of media.parameters)
            parameters[name] = value;
        // Remove case-insensitive copies before writing the promised full-file settings.
        const overrides = { Static: false, StartTimeTicks: 0, DeviceId: downloadDevice,
            PlaySessionId: playback.PlaySessionId, MediaSourceId: source.Id, VideoCodec: 'h264', AudioCodec: 'aac',
            EnableAutoStreamCopy: false, AllowVideoStreamCopy: false, AllowAudioStreamCopy: false,
            SubtitleStreamIndex: -1 };
        const negotiated = name => {
            const key = Object.keys(parameters).find(key => key.toLowerCase() === name.toLowerCase());
            const value = Number(key && parameters[key]);
            return value > 0 && Number.isSafeInteger(value) ? value : undefined;
        };
        if (args.maxHeight)
            overrides.MaxHeight = Math.min(args.maxHeight, negotiated('MaxHeight') || args.maxHeight);
        const bitrate = args.maxBitrate || 8000000;
        const audio = Math.min(negotiated('AudioBitrate') || 128000, Math.floor(bitrate / 4));
        overrides.AudioBitRate = audio;
        overrides.VideoBitRate = Math.min(negotiated('VideoBitrate') || bitrate - audio, bitrate - audio);
        for (const name of Object.keys(parameters)) {
            if (Object.keys(overrides).some(key => key.toLowerCase() === name.toLowerCase()))
                delete parameters[name];
        }
        return media.endpoint + '?' + query(Object.assign(parameters, overrides));
    }
    const release = (host, deviceId, playSessionId) => request(host, 'DELETE', '/Videos/ActiveEncodings', {
        DeviceId: deviceId, PlaySessionId: playSessionId });
    return {
        download: (args, host, browser) => {
            if (args.mode !== 'original' && args.mode !== 'transcoded')
                throw new Error('invalid_download_mode');
            if (args.mode === 'transcoded' && ((args.maxBitrate !== undefined && (!Number.isSafeInteger(args.maxBitrate)
                || args.maxBitrate < 0 || (args.maxBitrate > 0 && args.maxBitrate < 4) || args.maxBitrate > 1000000000))
                || (args.maxHeight !== undefined && (!Number.isSafeInteger(args.maxHeight) || args.maxHeight < 0))))
                throw new Error('invalid_download_quality');
            if (args.variantId !== undefined && (typeof args.variantId !== 'string' || !id(args.variantId)))
                throw new Error('selected_variant_unavailable');
            return Promise.all([request(host, 'GET', userPath('')),
                request(host, 'GET', userPath('/Items/' + segment(args.itemId)), { Fields: 'MediaSources' })])
                .then(([user, raw]) => {
                    if (itemId(raw.Id) !== args.itemId)
                        throw new Error('download_finite_file_unavailable');
                    if (itemId(user.Id) !== userId)
                        throw new Error('download_not_permitted');
                    const policy = user.Policy || {};
                    // Spool takes the first as said of everything the account asks for.
                    const refusal = policy.EnableContentDownloading !== true ? 'download_forbidden'
                        : raw.CanDownload === false ? 'download_unavailable' : '';
                    if (refusal) {
                        host.log('warn', 'Emby download denied by server permissions', { mode: args.mode });
                        throw new Error(refusal);
                    }
                    const sources = mediaSources(raw.MediaSources);
                    const eligible = sources.filter(source => finite(raw, source));
                    if (browser) {
                        if (!eligible.length || !['Video', 'Audio'].includes(raw.MediaType))
                            throw new Error('download_finite_file_unavailable');
                        return { url: server + '/emby/Items/' + segment(args.itemId) + '/Download?'
                            + query({ api_key: token }), signedIn: true };
                    }
                    if (args.variantId && !sources.some(source => String(source.Id) === args.variantId))
                        throw new Error('selected_variant_unavailable');
                    const source = args.variantId ? eligible.find(source => String(source.Id) === args.variantId)
                        : eligible.length === 1 && eligible[0];
                    if (!source) {
                        if (!args.variantId && eligible.length > 1)
                            return { pick: { kind: 'download', title: 'Choose version', itemId: args.itemId,
                                variants: eligible.map(source => ({ id: String(source.Id),
                                    label: text(source.Name) || 'Version ' + (sources.indexOf(source) + 1),
                                    detail: videoStreams(source.MediaStreams)
                                        .map(stream => [stream.Height ? stream.Height + 'p' : '', stream.Codec || '']
                                            .filter(Boolean).join(' · ')).join(', ') })) } };
                        throw new Error('download_finite_file_unavailable');
                    }
                    const container = text(source.Container).split(',')[0].toLowerCase();
                    if (!/^[a-z0-9]+$/.test(container) || /^(m3u8|mpd|hls|iso|img|dvd|bluray|bdmv)$/.test(container))
                        throw new Error('download_finite_file_unavailable');
                    const audio = raw.MediaType === 'Audio' || raw.Type === 'Audio' || raw.Type === 'AudioBook';
                    if (args.mode === 'original') {
                        host.log('debug', 'Emby original download selected');
                        return { url: server + '/emby/' + (audio ? 'Audio/' : 'Videos/')
                            + segment(args.itemId) + '/stream?' + query({ Static: true, MediaSourceId: source.Id }),
                        headers: { 'X-Emby-Token': token }, container: container, runtimeTicks: ticks(source.RunTimeTicks),
                        size: Number.isSafeInteger(source.Size) && source.Size > 0 ? source.Size : undefined };
                    }
                    if (audio)
                        throw new Error('download_transcode_unavailable');
                    if (policy.EnableVideoPlaybackTranscoding !== true
                        || policy.EnableAudioPlaybackTranscoding !== true || policy.EnableSyncTranscoding === false)
                        throw new Error('download_transcode_forbidden');
                    const downloadDevice = devicePrefix + Date.now().toString(36) + '-' + (++sequence);
                    host.log('trace', 'Negotiating Emby finite HTTP download', { mode: args.mode,
                        maxBitrate: args.maxBitrate || 8000000, maxHeight: args.maxHeight || 0 });
                    return request(host, 'POST', '/Items/' + segment(args.itemId) + '/PlaybackInfo',
                        { UserId: userId, DeviceId: downloadDevice }, {
                            UserId: userId, MediaSourceId: id(source.Id), StartTimeTicks: 0,
                            MaxStreamingBitrate: args.maxBitrate || 8000000, DeviceProfile: profile(args),
                            EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
                            IsPlayback: false, AutoOpenLiveStream: false, AllowVideoStreamCopy: false,
                            AllowAudioStreamCopy: false, SubtitleStreamIndex: -1
                        }).then(playback => {
                        const sessionId = id(playback.PlaySessionId);
                        const selected = mediaSources(playback.MediaSources).find(value => id(value.Id) === id(source.Id));
                        let url;
                        try {
                            if (playback.ErrorCode || !selected || !finite(raw, selected))
                                throw new Error('download_transcode_unavailable');
                            url = progressive(selected, playback, args, downloadDevice);
                        } catch (error) {
                            if (!sessionId)
                                throw error;
                            return release(host, downloadDevice, sessionId).then(() => { throw error; }, () => { throw error; });
                        }
                        active.set(downloadDevice, sessionId);
                        host.log('debug', 'Emby progressive download ready', { container: 'mp4', protocol: 'http' });
                        return { url: url, container: 'mp4', headers: { 'X-Emby-Token': token },
                            runtimeTicks: ticks(source.RunTimeTicks), cleanup: { deviceId: downloadDevice, playSessionId: sessionId } };
                    });
                });
        },
        downloadRelease: (args, host) => {
            const cleanup = args.cleanup || {};
            if (!id(cleanup.playSessionId) || active.get(cleanup.deviceId) !== cleanup.playSessionId)
                throw new Error('invalid_download_cleanup');
            return release(host, cleanup.deviceId, cleanup.playSessionId).then(() => {
                active.delete(cleanup.deviceId);
                host.log('debug', 'Emby download encoder released');
                return {};
            });
        }
    };
}
