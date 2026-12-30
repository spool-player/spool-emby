// SPDX-License-Identifier: MPL-2.0
// Shared between the pinned Qt contract runner and Node's per-case runner.
import { createSource, normalizeServer } from '../logic/provider.mjs';
import { createConnectFlow } from '../logic/connect-flow.mjs';

const device = { id: 'living-room', name: 'Living Room', version: '1.0' };
const token = 'fixture-private-token';
const password = 'fixture-private-password';
const metadataPath = '/Users/u/Items/film';
const playbackPath = '/Items/film/PlaybackInfo';
const response = (body, status = 200) => ({ status: status, body: JSON.stringify(body) });
const direct = { Id: 'film', SupportsDirectPlay: true, Container: 'mkv', Bitrate: 8000000,
    MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080 }] };

function check(condition, message) {
    if (!condition)
        throw new Error('hardening contract: ' + message);
}

function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => { throw new Error('expected ' + code); },
        error => check(error.message === code, 'expected ' + code + ', got ' + error.message));
}

// Each step gets the result of the one before. No generators here: Qt's QJSEngine has no async functions, and up to
// Qt 6.12.0 its collector frees what a suspended generator holds, which crashes the runner (QTBUG-151273).
function sequence(steps) {
    return steps.reduce((pending, step) => pending.then(step), Promise.resolve());
}

function fixture(routes, options = {}) {
    const base = options.base || 'https://media.example';
    const calls = [], logs = [], events = [];
    const host = { device: device, capabilities: options.capabilities || {},
        isLogEnabled: () => true, log: (...args) => logs.push(args), emit: (...args) => events.push(args),
        http: (url, args) => {
            const path = url.startsWith(base + '/emby/') ? url.slice((base + '/emby').length).split('?')[0] : url;
            const call = { url: url, args: args, path: path, method: args.method };
            calls.push(call);
            const route = routes[args.method + ' ' + path];
            if (typeof route === 'function')
                return route(call);
            return route === undefined ? response({}, 404) : response(route);
        } };
    Object.assign(host, options.host);
    const source = createSource({ server: base, userId: 'u', token: token }, host);
    return { host: host, source: source, calls: calls, logs: logs, events: events };
}

function resolve(f, args) {
    return f.source.resolve(Object.assign({ itemId: 'film', videoPreviews: false }, args), f.host);
}

function malformedPages() {
    let listing;
    const f = fixture({ 'GET /Users/u/Items': () => response(listing), 'GET /Users/u/Views': { Items: 'garbage' },
        ['GET ' + metadataPath]: { Id: 'film', MediaSources: [null, false, {}, { Id: 0, Container: 1, MediaStreams: {} },
            { Id: 'remote', Path: 'https://other.example/file?api_key=' + token }], Studios: [null, { Name: 'Studio' }],
            People: {}, ExternalUrls: [null, { Url: 'javascript:bad' }], Genres: ['Drama', 7],
            UserData: { Played: 'false', PlaybackPositionTicks: '000000000000009007199254740993' } } });
    const browse = (value, args) => { listing = value; return f.source.browse(args, f.host); };
    let before;
    return sequence([
        ...[null, {}, { Items: null }, { Items: {} }, { Items: 'not a list' }].map(value => () => browse(value, { limit: 1 })
            .then(page => check(page.exhausted && page.cursor === null && !page.seekable && page.items.length === 0,
                'empty DTO ends browse'))),
        ...[-1, '9', 1.25, 9007199254740992, 0, 1].map(count => () =>
            browse({ Items: [null, { Id: 0 }], TotalRecordCount: count }, { limit: 2 }).then(page => {
                check(!page.exhausted && page.cursor === '2' && page.total === null && !page.seekable,
                    'unreliable totals must not truncate full pages');
                check(page.items.length === 1 && page.items[0].id === '0', 'numeric zero remains an ID');
            })),
        () => browse({ Items: [{ Id: 'film' }], TotalRecordCount: 5 }, { limit: 3 }),
        short => {
            check(!short.seekable && short.cursor === '1' && short.total === 5, 'short nonterminal page needs continuation');
            return f.source.browse({ limit: 1, offset: 2 }, f.host);
        },
        healthy => {
            check(healthy.seekable && healthy.cursor === '3' && healthy.total === 5, 'credible dense page remains seekable');
            return browse({ Items: [], TotalRecordCount: 5 }, { offset: 2, limit: 1 });
        },
        stale => {
            check(!stale.seekable && stale.exhausted && stale.cursor === null, 'stale total cannot create ghost rows');
            return fails(() => f.source.browse({ cursor: '9007199254740992' }, f.host), 'invalid_cursor');
        },
        () => browse({ Items: [{ Id: 'film' }] }, { offset: Number.MAX_SAFE_INTEGER, limit: 1 }),
        overflow => {
            check(overflow.exhausted && overflow.cursor === null, 'offset addition cannot produce an unsafe cursor');
            before = f.calls.length;
            return f.source.items({ ids: [], limit: 5 }, f.host);
        },
        page => check(page.items.length === 0, 'empty ID request is empty'),
        ...['', '..', '%2e%2e', '/', '\\', 'film\n', '\ud800'].map(key => () =>
            fails(() => f.source.details({ itemId: key }, f.host), 'missing_id')),
        () => fails(() => f.source.items({ ids: ['two,ids'] }, f.host), 'missing_id'),
        () => {
            check(f.calls.length === before, 'invalid IDs and empty lookups never reach HTTP');
            return f.source.libraries({}, f.host);
        },
        libraries => {
            check(libraries.items.length === 0, 'malformed library list is tolerated');
            return f.source.details({ itemId: 'film' }, f.host);
        },
        ({ item }) => {
            check(item.variants.length === 2 && item.variants[0].id === '0' && item.variants[0].streams.length === 0,
                'malformed media sources and stream lists cannot invent editions or tracks');
            check(item.variants[1].filename === '' && item.links.length === 0 && item.people.length === 0
                && item.studios[0] === 'Studio' && item.genres.length === 1 && !item.played
                && item.resumeTicks === '9007199254740993', 'safe, typed catalogue projection');
        }
    ]);
}

function sanitizedErrors() {
    const diagnostic = 'GET https://media.example/?api_key=' + token + ' X-Emby-Token:' + token + ' Pw:' + password;
    let reply = () => ({ status: 200, body: diagnostic });
    const f = fixture({ 'GET /Users/u/Views': () => reply(), 'POST /Users/AuthenticateByName': () => reply() });
    const libraries = (answer, code) => () => {
        reply = answer;
        return fails(() => f.source.libraries({}, f.host), code);
    };
    let state;
    return sequence([
        libraries(reply, 'invalid_response'),
        ...[401, 403, 500, 503].map(status => libraries(() => ({ status: status, body: diagnostic }), 'http_' + status)),
        () => {
            reply = () => Promise.reject(new Error(diagnostic));
            return fails(() => f.source.authenticate({ server: 'https://media.example', username: 'u', password: password }, f.host),
                'network_error');
        },
        libraries(() => { throw new Error(diagnostic); }, 'network_error'),
        libraries(() => Promise.reject(new Error('operation_timeout')), 'operation_timeout'),
        libraries(() => ({ status: diagnostic, body: diagnostic }), 'network_error'),
        libraries(() => response('token:' + token), 'invalid_response'),
        () => {
            const login = f.calls.find(call => call.method === 'POST');
            check(!login.args.headers['X-Emby-Token'] && JSON.parse(login.args.body).Pw === password
                && !login.url.includes(password), 'login password is in the body and does not carry the signed-in account token');
            const logs = JSON.stringify(f.logs);
            check(!logs.includes(token) && !logs.includes(password) && !logs.includes('api_key') && !logs.includes('https://'),
                'failure diagnostics contain neither credentials nor request text');
            return createConnectFlow({ request: () => Promise.reject(new Error(diagnostic)), closed: () => false,
                stopTimer: () => {}, changed: value => { state = value; } }).start();
        },
        () => check(state.error === 'connect_unavailable' && !JSON.stringify(state).includes(token),
            'QML gets a stable Connect error, not native text')
    ]);
}

function malformedPlayback() {
    let payload;
    const f = fixture({ ['POST ' + playbackPath]: () => response(payload), ['GET ' + metadataPath]: { Id: 'film', MediaType: 'Video' } });
    const sparse = { Id: 'film', SupportsDirectPlay: true, MediaStreams: [null, { Type: 'Audio', Index: 0 }],
        TranscodingUrl: '/Videos/film/master.m3u8?VideoCodec=h264', TranscodingContainer: 'mp4' };
    return sequence([
        ...[null, { MediaSources: null }, { MediaSources: {} }, { MediaSources: [null, {}, { Id: {} }] }].map(dto => () => {
            payload = dto;
            return fails(() => resolve(f), 'selected_variant_unavailable');
        }),
        () => {
            payload = { ErrorCode: 'secret=' + token, MediaSources: [direct] };
            return fails(() => resolve(f), 'playback_unavailable');
        },
        () => {
            payload = { MediaSources: [null, { Id: 'first', SupportsDirectPlay: 'false', MediaStreams: {} }, direct] };
            return resolve(f);
        },
        result => check(result.variantId === 'film', 'automatic selection can fall back to the first playable edition'),
        () => fails(() => resolve(f, { variantId: 'first' }), 'selected_variant_unplayable'),
        () => fails(() => resolve(f, { variantId: 'unknown' }), 'selected_variant_unavailable'),
        () => {
            payload = { MediaSources: [sparse] };
            return resolve(f, { maxHeight: 1080, maxBitrate: 5000000 });
        },
        result => {
            check(result.playMethod === 'Transcode' && result.container === 'mp4' && !result.delivery,
                'a source with unknown dimensions and bitrate cannot circumvent explicit video quality');
            return resolve(f, { maxHeight: 1080 });
        },
        heightOnly => {
            check(heightOnly.playMethod === 'Transcode', 'known video with an audio-only stream list is not treated as audio');
            return resolve(f);
        },
        incomplete => {
            check(incomplete.playMethod === 'DirectPlay' && incomplete.url.includes('/Videos/') && incomplete.streams.length === 1,
                'missing optional properties do not break unrestricted authorized direct playback');
            sparse.MediaStreams = { invalid: true };
            return resolve(f);
        },
        result => check(result.streams.length === 0, 'a nonarray MediaStreams projects no tracks')
    ]);
}

function streamOriginsAndFallback() {
    const variant = { Id: 'film', SupportsDirectStream: true, Bitrate: 5000000, MediaStreams: direct.MediaStreams };
    const f = fixture({ ['POST ' + playbackPath]: { MediaSources: [variant] } }, { base: 'https://MEDIA.example/proxy' });
    return sequence([
        ...['https://%65xample.invalid', 'https://proxy.example/%2e%2e', 'https://[:::1]',
            'https://999.0.0.1', 'https://proxy.example:0', 'https://proxy.example:99999'].map(address => () =>
            fails(() => normalizeServer(address), 'invalid_server')),
        () => {
            variant.DirectStreamUrl = 'https://evil.example/proxy/stream?api_key=' + token;
            variant.TranscodingUrl = 'https://media.example:443/proxy/emby/Videos/film/master.m3u8?%61pi_key=' + token
                + '&X-Emby-Token=' + token + '&accessToken=' + token + '&Pw=' + password + '&VideoCodec=h264&x=one%20two';
            return resolve(f, { preferRemux: true });
        },
        result => {
            check(result.playMethod === 'Transcode' && result.url === 'https://MEDIA.example/proxy/emby/Videos/film/master.m3u8?VideoCodec=h264&x=one%20two'
                && result.headers['X-Emby-Token'] === token && !result.delivery, 'unsafe preferred remux falls back to sanitized transcode');
            variant.DirectStreamUrl = '/proxy/emby/Videos/film/stream.ts?VideoCodec=copy';
            variant.TranscodingUrl = 'https://media.example/outside/film.m3u8';
            return resolve(f);
        },
        result => check(result.playMethod === 'DirectStream' && result.url.includes('/proxy/emby/Videos/film/stream.ts'),
            'an unsafe or off-mount endpoint does not hide a safe remux'),
        ...['//evil.example/x', '/%2e%2e/stream', '/%252e%252e/stream', '/Videos%2fstealth/stream', '/video#fragment',
            '/video?X=%XX', '/video?api%255fkey=' + token, 'https://name:password@media.example/proxy/stream',
            '/video?keep=1;api_key=' + token].map(candidate => () => {
            variant.TranscodingUrl = candidate;
            return fails(() => resolve(f, { forceTranscode: true }), 'cross_origin_stream');
        }),
        () => {
            variant.TranscodingUrl = '/videos/film/master.m3u8?%56ideoCodec=%63opy';
            return fails(() => resolve(f, { forceTranscode: true }), 'selected_variant_unplayable');
        },
        () => resolve(f),
        result => {
            check(result.playMethod === 'DirectStream', 'encoding copy on the wire cannot conceal a remux');
            check(!JSON.stringify(f.logs).includes(token) && !JSON.stringify(f.logs).includes('/stream'),
                'playback logs never contain URLs');
        }
    ]);
}

function tracksChaptersAndPreviews() {
    const chapters = [null, { MarkerType: 'IntroStart', StartPositionTicks: -1 },
        { MarkerType: 'IntroStart', StartPositionTicks: '9007199254740992' },
        { MarkerType: 'IntroEnd', StartPositionTicks: '9007199254740993' },
        { MarkerType: 'CreditsStart', StartPositionTicks: '9223372036854775806' }];
    const raw = { Id: 'film', RunTimeTicks: '9223372036854775807', Chapters: chapters, MediaSources: [{ Id: 'film' }] };
    let thumbnails = { Thumbnails: [null, {}, { PositionTicks: -1 }] };
    const edition = Object.assign({}, direct, { Chapters: chapters, RunTimeTicks: raw.RunTimeTicks,
        MediaStreams: [null, ...direct.MediaStreams, { Type: 'Audio', Index: 1, Language: 'pt-BR', IsDefault: true, Channels: 6 },
            { Type: 'Subtitle', Index: 2, IsExternal: true, IsForced: true, Language: 'eng', Codec: 'srt',
                DeliveryUrl: '/Videos/film/film/Subtitles/2/Stream.srt?api_key=' + token },
            { Type: 'Subtitle', Index: 3, IsExternal: true, DeliveryUrl: '//other.invalid/sidecar?api_key=' + token },
            { Type: 'Subtitle', Index: 4, Language: 'jpn', IsDefault: 'false' },
            { Type: 'Subtitle', Index: 5, IsTextSubtitleStream: true, DeliveryMethod: 'External' },
            { Type: 'Attachment', Index: 6 }, { Type: 'Subtitle', Index: -1 }] });
    const f = fixture({ ['GET ' + metadataPath]: raw, ['POST ' + playbackPath]: { MediaSources: [edition] },
        'GET /Items/film/ThumbnailSet': () => response(thumbnails) });
    let before;
    return sequence([
        () => resolve(f, { videoPreviews: true, subtitleStreamIndex: -1, audioStreamIndex: 1 }),
        result => {
            check(result.segments[0].startTicks === chapters[2].StartPositionTicks
                && result.segments[0].endTicks === chapters[3].StartPositionTicks && result.segments[1].endTicks === raw.RunTimeTicks,
                'one-tick differences above safe JS integers are retained in chapters');
            const call = JSON.parse(f.calls.find(c => c.method === 'POST').args.body);
            check(call.SubtitleStreamIndex === -1 && call.AudioStreamIndex === 1
                && call.DeviceProfile.SubtitleProfiles.some(p => p.Format === 'srt' && p.Method === 'External')
                && call.DeviceProfile.SubtitleProfiles.some(p => p.Format === 'dvbsub' && p.Method === 'Embed')
                && !call.DeviceProfile.SubtitleProfiles.some(p => p.Format === 'pgssub' && p.Method === 'External'),
                'explicit track choices and usable external subtitle profile are negotiated');
            const [video, audio, sidecar, unsafe, embedded, fallback] = result.streams;
            check(video.index === 0 && audio.default && audio.language === 'pt-BR' && audio.channels === 6 && result.streams.length === 6,
                'tracks retain indices, channel count, BCP-47 language and defaults');
            check(sidecar.forced && sidecar.external && sidecar.url.endsWith('/Subtitles/2/Stream.srt') && !sidecar.url.includes(token)
                && !unsafe.url && !embedded.default && !embedded.external && embedded.language === 'jpn', 'only safe sidecars receive URLs');
            check(fallback.external && fallback.url.endsWith('/Videos/film/film/Subtitles/5/Stream.srt'),
                'a text subtitle without DeliveryUrl uses the documented selected-source endpoint');
            check(!result.trickplay, 'invalid thumbnail entries do not advertise a BIF index');
            thumbnails = { Thumbnails: [{ PositionTicks: '0' }] };
            return resolve(f, { videoPreviews: true });
        },
        result => {
            check(result.trickplay.url.endsWith('/Videos/film/index.bif?Width=320') && result.trickplay.headers['X-Emby-Token'] === token,
                'same-edition previews use authenticated token-free URLs');
            edition.Id = 'alternate';
            delete edition.Chapters;
            return resolve(f, { videoPreviews: true });
        },
        result => {
            check(!result.trickplay && result.segments.length === 0, 'an alternate edition cannot borrow timeline metadata');
            before = f.calls.filter(c => c.path.endsWith('ThumbnailSet')).length;
            return resolve(f);
        },
        result => {
            check(!result.trickplay && before === f.calls.filter(c => c.path.endsWith('ThumbnailSet')).length,
                'disabling seek previews suppresses the request');
            edition.SupportsDirectPlay = false;
            edition.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264&SubtitleStreamIndex=2&SubtitleMethod=Encode';
            edition.MediaStreams[3].DeliveryMethod = 'Encode';
            edition.MediaStreams[4].DeliveryMethod = 'Embed';
            return resolve(f);
        },
        result => {
            const burned = result.streams.find(track => track.index === 2);
            check(burned && !burned.external && !burned.url && result.subtitleStreamIndex === 2
                && !result.streams.find(track => track.index === 3).external, 'a burned subtitle retains its source index for Off');
            // Emby says at every row how it would send that track, also when it sends another one or none.
            edition.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264&AudioStreamIndex=7';
            return resolve(f, { audioStreamIndex: 1, subtitleStreamIndex: 3 });
        },
        result => {
            const requested = JSON.parse(f.calls.filter(c => c.method === 'POST').pop().args.body);
            check(requested.AudioStreamIndex === 1 && requested.SubtitleStreamIndex === 3
                && result.audioStreamIndex === 7 && result.subtitleStreamIndex === -1,
                'a picture subtitle nobody asked for is not drawn');
            edition.MediaStreams[4].DeliveryMethod = 'Encode';
            return resolve(f, { subtitleStreamIndex: 3 });
        },
        result => {
            check(result.subtitleStreamIndex === -1,
                'the request is not evidence of delivery');
            edition.MediaStreams[3].DeliveryMethod = 'Embed';
            edition.MediaStreams[4].DeliveryMethod = 'Embed';
            return resolve(f, { subtitleStreamIndex: 2 });
        },
        result => {
            check(result.subtitleStreamIndex === -1,
                'audio alone confirms Off when no subtitle is drawn');
            edition.TranscodingUrl += '&SubtitleStreamIndex=3&SubtitleMethod=Embed';
            return resolve(f, { subtitleStreamIndex: -1 });
        },
        result => {
            check(result.subtitleStreamIndex === 3,
                'a negotiated embedded subtitle also has a delivered index');
            edition.MediaStreams[3].DeliveryMethod = 'Encode';
            edition.MediaStreams[4].DeliveryMethod = 'Encode';
            edition.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264&SubtitleStreamIndex=2&SubtitleMethod=Encode';
            return resolve(f, { subtitleStreamIndex: 3 });
        },
        result => {
            check(result.subtitleStreamIndex === 2, 'negotiated burn wins over the requested track');
            edition.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264&SubtitleStreamIndex=-1';
            return resolve(f, { subtitleStreamIndex: -1 });
        },
        result => {
            check(result.subtitleStreamIndex === -1, 'explicit server Off wins');
        }
    ]);
}

function progressAndCleanup() {
    const media = { Id: 'film', LiveStreamId: 'live', RequiresClosing: true, TranscodingUrl: '/Videos/film/master.m3u8' };
    const abandoned = { Id: 'other', LiveStreamId: 'rejected-live', RequiresClosing: true };
    const f = fixture({ ['POST ' + playbackPath]: { PlaySessionId: 'session', MediaSources: [abandoned, media] },
        'POST /Sessions/Playing/Stopped': () => response({ Error: token }, 503), 'DELETE /Videos/ActiveEncodings': {},
        'POST /LiveStreams/Close': {}, ['POST ' + metadataPath + '/UserData']: {} });
    return sequence([
        () => resolve(f),
        () => {
            check(f.calls.some(c => c.path === '/LiveStreams/Close' && c.url.includes('LiveStreamId=rejected-live'))
                && !f.calls.some(c => c.path === '/LiveStreams/Close' && c.url.includes('LiveStreamId=live&')),
                'playback closes a live source opened for an unplayable edition, not the one it uses');
            return fails(() => f.source.report({ event: 'stop', itemId: 'film', playSessionId: 'session', variantId: 'film',
                positionTicks: '9007199254740993', audioStreamIndex: 0, subtitleStreamIndex: -1 }, f.host), 'http_503');
        },
        () => {
            const stop = f.calls.find(c => c.path === '/Sessions/Playing/Stopped');
            check(stop.args.body.includes('"PositionTicks":9007199254740993') && stop.args.body.includes('"AudioStreamIndex":0')
                && stop.args.body.includes('"SubtitleStreamIndex":-1'), 'reporting retains large exact ticks, audio zero and subtitles Off');
            check(f.calls.some(c => c.method === 'DELETE' && c.url.endsWith('DeviceId=living-room&PlaySessionId=session'))
                && f.calls.some(c => c.path === '/LiveStreams/Close' && c.url.includes('LiveStreamId=live')), 'stop HTTP failure still releases the session');
            return f.source.progress({ itemId: 'film', positionTicks: '0' }, f.host);
        },
        () => {
            check(f.calls[f.calls.length - 1].args.body === '{"PlaybackPositionTicks":0}', 'clearing resume does not alter played state');
            return fails(() => f.source.report({ event: 'constructor' }, f.host), 'invalid_report');
        }
    ]);
}

function malformedDownload() {
    const fixed = { Id: 'film', Protocol: 'File', Container: 'mkv', MediaStreams: { broken: true } };
    let raw = { Id: 'film', MediaType: 'Audio', MediaSources: [null, {}, fixed] };
    let user = { Id: 'u', UserId: 'wrong-user', Policy: { EnableContentDownloading: true,
        EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true } };
    let transcode = null;
    const f = fixture({ 'GET /Users/u': () => response(user), ['GET ' + metadataPath]: () => response(raw),
        ['POST ' + playbackPath]: () => response(transcode), 'DELETE /Videos/ActiveEncodings': {} });
    const original = () => f.source.download({ itemId: 'film', mode: 'original' }, f.host);
    const encode = () => f.source.download({ itemId: 'film', mode: 'transcoded', maxBitrate: 2000000 }, f.host);
    let plan, before;
    return sequence([
        original,
        result => {
            check(result.url.includes('/Audio/'), 'finite audio originals still download');
            return fails(encode, 'download_transcode_unavailable');
        },
        () => {
            user = Object.assign({}, user, { Id: 'someone-else' });
            return fails(original, 'download_not_permitted');
        },
        () => {
            user.Id = 'u';
            raw = { Id: 'film', MediaSources: {} };
            return fails(original, 'download_finite_file_unavailable');
        },
        () => {
            raw.MediaSources = [Object.assign({}, fixed, { Container: 'iso' })];
            return fails(original, 'download_finite_file_unavailable');
        },
        () => {
            raw.MediaSources = [fixed];
            return fails(encode, 'download_transcode_unavailable');
        },
        () => {
            transcode = { PlaySessionId: 'offline', MediaSources: [null, Object.assign({}, fixed, { SupportsTranscoding: true,
                TranscodingContainer: 'mp4', TranscodingSubProtocol: 'http', TranscodingUrl: '/Videos/wrong/stream.mp4' })] };
            return fails(encode, 'download_transcode_unavailable');
        },
        () => {
            check(f.calls.some(c => c.method === 'DELETE' && c.url.endsWith('PlaySessionId=offline')), 'rejected negotiation releases its encoder');
            transcode.MediaSources[1].TranscodingUrl = '/videos/film/stream.mp4?%58-Emby-Token=' + token + '&AudioBitRate=160000&VideoBitRate=99999999';
            return encode();
        },
        result => {
            plan = result;
            const post = f.calls.filter(c => c.path === playbackPath).pop();
            check(post.url.includes('UserId=u') && JSON.parse(post.args.body).UserId === 'u' && !post.url.includes('wrong-user'),
                'download negotiation uses the account user, not a DTO alias');
            check(!plan.url.includes(token) && plan.url.includes('VideoBitRate=1840000') && plan.url.includes('StartTimeTicks=0'),
                'progressive transfer is token-free and honors total bitrate from zero');
            before = f.calls.length;
            return fails(() => f.source.downloadRelease({ cleanup: Object.assign({}, plan.cleanup, { playSessionId: 'different' }) }, f.host),
                'invalid_download_cleanup');
        },
        () => {
            check(f.calls.length === before, 'forged cleanup does not reach the server');
            return f.source.downloadRelease({ cleanup: plan.cleanup }, f.host);
        },
        () => fails(() => f.source.downloadRelease({ cleanup: plan.cleanup }, f.host), 'invalid_download_cleanup'),
        () => fails(() => f.source.download({ itemId: 'film', mode: 'transcoded', maxBitrate: -1 }, f.host), 'invalid_download_quality')
    ]);
}

function malformedSocketEvents() {
    let socket, socketUrl, socketHeaders, delays = 0;
    const f = fixture({}, { capabilities: { remoteTargets: true }, host: {
        socket: (url, options) => {
            socketUrl = url;
            socketHeaders = options.headers;
            socket = { send: () => {}, close: () => socket.onclose() };
            return socket;
        }, delay: () => { ++delays; return new Promise(() => {}); } } });
    // Emby 4.10 ignores socket headers: a socket without api_key in its URL is
    // never paired with a session ("Unable to determine session based on url").
    const socketQuery = socketUrl.split('?')[1].split('&');
    check(socketUrl.split('?')[0].endsWith('/embywebsocket') && socketQuery.includes('api_key=' + encodeURIComponent(token))
        && socketQuery.includes('deviceId=' + device.id) && socketHeaders['X-Emby-Token'] === token,
        'the socket names its token in the URL, where Emby looks for it');
    socket.onopen();
    const message = (type, data) => socket.onmessage(JSON.stringify({ MessageType: type, Data: data }));
    socket.onmessage('not JSON');
    socket.onmessage('null');
    message('Sessions', [null, {}, { Id: 'okay', DeviceId: 'other' }]);
    message('Play', { ItemIds: [null, 'film'] });
    message('Play', { ItemIds: 'film' });
    message('Play', { ItemIds: ['film'], StartIndex: 1 });
    message('Playstate', { Command: 'Seek', SeekPositionTicks: -5 });
    message('Playstate', { Command: 'constructor' });
    message('GeneralCommand', { Name: 'SetAudioStreamIndex', Arguments: { Index: null } });
    message('GeneralCommand', { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } });
    message('UserDataChanged', { UserId: 'other-user', UserDataList: [{ ItemId: 'ignored' }] });
    message('UserDataChanged', { UserDataList: [null, { ItemId: 0 }] });
    check(f.events.length === 3 && f.events[0][0] === 'remoteChanged' && f.events[1][1].index === -1
        && f.events[2][1].itemId === '0', 'malformed remote messages neither crash nor emit a command');
    return f.source.signOut({}, f.host).then(() => {
        message('LibraryChanged', {});
        check(f.events.length === 3 && delays === 1, 'sign-out suppresses queued messages and reconnection');
    });
}

function malformedRemoteTargets() {
    const session = { Id: 'session', DeviceId: 'elsewhere', DeviceName: 'TV', SupportsRemoteControl: true,
        NowPlayingItem: { Id: 'film', MediaSources: [null, { Id: 'selected', MediaStreams: [null,
            { Index: 1, Type: 'Audio', Language: 'deu' }, { Index: 2, Type: 'Subtitle', Language: 'eng' }] }] },
        PlayState: { MediaSourceId: 'selected', AudioStreamIndex: 1, SubtitleStreamIndex: -1 }, PlaylistLength: 1 };
    const f = fixture({ 'GET /Sessions': [null, {}, { Id: '..', SupportsRemoteControl: true }, session],
        ['GET ' + metadataPath]: { Id: 'film', MediaSources: {} }, 'GET /Sessions/PlayQueue': [null] },
    { capabilities: { remoteTargets: true } });
    return sequence([
        () => f.source.remoteTargets({}, f.host),
        targets => {
            check(targets.targets.length === 1 && targets.targets[0].id === 'session', 'malformed session entries are ignored');
            return f.source.remoteState({ targetId: 'session', videoPreviews: false }, f.host);
        },
        state => {
            check(state.state === 'playing' && state.audioTracks[0].selected && !state.subtitleTracks[0].selected,
                'remote state skips null media sources and preserves subtitle Off');
            return fails(() => f.source.remoteQueue({ targetId: 'session', limit: 1 }, f.host), 'remote_queue_unavailable');
        },
        () => fails(() => f.source.remoteState({ targetId: '..' }, f.host), 'invalid_target')
    ]);
}

export const hardeningCases = [
    ['malformed, sparse, empty and non-positional pages', malformedPages],
    ['credential-safe errors and status handling', sanitizedErrors],
    ['partial playback payloads and strict edition selection', malformedPlayback],
    ['media origin, token stripping and delivery fallback', streamOriginsAndFallback],
    ['sidecar/audio tracks, exact chapters and edition-scoped previews', tracksChaptersAndPreviews],
    ['exact position reporting and release after a failed stop', progressAndCleanup],
    ['malformed download negotiation and cleanup binding', malformedDownload],
    ['malformed websocket messages and sign-out races', malformedSocketEvents],
    ['malformed remote sessions, tracks and queues', malformedRemoteTargets]
];

export function hardeningContracts() {
    return hardeningCases.reduce((pending, [, run]) => pending.then(run), Promise.resolve());
}
