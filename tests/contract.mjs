// SPDX-License-Identifier: MPL-2.0
// The provider against a scripted Emby, in Qt's own JS engine
// (sdk/provider-contract-runner). Covers what Spool relies on: the /emby
// prefix and its headers, paging, per-account state, exact editions, stream
// safety, chapter markers, sign-in results, item actions and websocket
// translation.

import { createSource, normalizeServer } from '../logic/provider.mjs';
import { connect, remoteCommands, translate } from '../logic/events.mjs';
import { canCopySource, deviceProfile, maxBitrate, maxHeight } from '../logic/profile.mjs';
import { item } from '../logic/items.mjs';

import { catalogueContracts, relatedMediaContracts } from './catalogue.mjs';
import { settingsContracts } from './settings.mjs';
import { remoteContracts } from './remote.mjs';
import { connectContracts } from './connect.mjs';
import { downloadContracts } from './downloads.mjs';
import { hardeningContracts } from './hardening.mjs';
import { liveTvContracts } from './livetv.mjs';
let step = 'start';
function check(value, message) {
    if (!value)
        throw new Error('contract: ' + step + ': ' + message);
}
function respond(value, status) {
    return Promise.resolve({ status: status || 200, body: value === undefined ? '' : JSON.stringify(value) });
}
// Operations may throw at once or reject later; Spool treats both alike.
function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => check(false, 'expected ' + code), error => check(error.message === code,
        'expected ' + code + ', got ' + error.message));
}

const device = { id: 'device-1', name: 'Living "Room"', app: 'Spool', version: '1.0', platform: 'test', locale: 'en' };

// A server keyed by "METHOD path" (below /emby), recording every request.
function server(routes) {
    const calls = [];
    return {
        calls: calls,
        host: {
            device: device, delay: () => new Promise(() => {}),
            isLogEnabled: () => false, log: () => {},
            http: (url, options) => {
                const method = (options && options.method) || 'GET';
                const prefixed = /^https?:\/\/[^/]+\/emby\//.test(url);
                const path = url.replace(/^https?:\/\/[^/]+\/emby/, '').split('?')[0];
                calls.push({ method: method, url: url, path: path, options: options,
                    body: options && options.body ? JSON.parse(options.body) : undefined });
                const route = prefixed ? routes[method + ' ' + path] : undefined;
                if (route === undefined)
                    return respond({}, 404);
                return typeof route === 'function' ? route(calls[calls.length - 1]) : respond(route);
            }
        }
    };
}

function account(user, token, capabilities) {
    const host = { device: device };
    if (capabilities !== undefined)
        host.capabilities = capabilities;
    return createSource({ server: 'https://media.example', userId: user, token: token }, host);
}

function capabilityAvailability() {
    step = 'optional capabilities and legacy artwork';
    const legacy = account('ua', 'token');
    const declared = { 'artworkOwners': true, 'speedTest': true, 'lanProbe': true,
        'suggestions': true, 'itemActions': true, 'collectionEditing': true,
        'playbackQueueReporting': true, 'playbackPreferences': true, 'settingsStorage': true,
        'remoteTargets': true };
    const current = account('ua', 'token', declared);
    const wrong = account('ua', 'token', { 'artworkOwners': 2, 'speedTest': '1', 'future.feature': 1 });
    check(Object.keys(legacy.describe().capabilities).length === 0, 'absent declarations disable optional operations');
    check(Object.keys(wrong.describe().capabilities).length === 0, 'non-boolean declarations do not enable features');
    check(current.describe().capabilities.artworkOwners === true
        && current.describe().capabilities.speedTest === true, 'boolean declarations become account offers');
    const raw = { Id: 'episode', Type: 'Episode', SeriesId: 'series', SeriesPrimaryImageTag: 'series-poster',
        AlbumId: 'album', AlbumPrimaryImageTag: 'album-poster', ImageTags: { Primary: 'own-poster' },
        ParentThumbItemId: 'season', ParentThumbImageTag: 'parent-thumb',
        ParentBackdropItemId: 'series', ParentBackdropImageTags: ['parent-backdrop'] };
    const fixture = server({ 'GET /Users/ua/Items': { Items: [raw], TotalRecordCount: 1 },
        'GET /Users/ua/Items/episode': raw });
    let probes = 0;
    fixture.host.speedTest = options => {
        ++probes;
        check(options.url === 'https://media.example/emby/Playback/BitrateTest?Size={bytes}&_={nonce}'
            && options.headers['X-Emby-Token'] === 'token', 'negotiated probes preserve authenticated Emby endpoint');
        return Promise.resolve({ bitrate: 36000000, parallelRequests: 2 });
    };
    return fails(() => legacy.speedTest({}, fixture.host), 'unsupported_capability')
        .then(() => fails(() => wrong.speedTest({}, fixture.host), 'unsupported_capability')).then(() => {
            check(fixture.calls.length === 0 && probes === 0, 'unsupported speed tests fail before HTTP or native probes');
            return current.speedTest({}, fixture.host);
        }).then(() => Promise.all([legacy.browse({ limit: 5 }, fixture.host), current.browse({ limit: 5 }, fixture.host),
            legacy.details({ itemId: 'episode' }, fixture.host), current.details({ itemId: 'episode' }, fixture.host)]))
        .then(results => {
            for (const row of [results[0].items[0], results[2].item]) {
                check(!row.thumbTag && !row.backdropTag && !row.thumbItemId && !row.backdropItemId,
                    'legacy pages and details never attach inherited images to the child');
                check(row.posterTag === 'own-poster' && row.seriesPosterTag === 'series-poster'
                    && row.albumPosterTag === 'album-poster', 'own images and baseline poster fallbacks remain');
            }
            for (const row of [results[1].items[0], results[3].item])
                check(row.thumbItemId === 'season' && row.thumbTag === 'parent-thumb'
                    && row.backdropItemId === 'series' && row.backdropTag === 'parent-backdrop',
                    'each source applies its own negotiated artwork options');
        });
}

function lanDiscovery() {
    step = 'consented local discovery';
    const source = createSource({}, { device: device, capabilities: { 'lanProbe': true } });
    const response = (id, overrides) => ({ origin: 'http://127.0.0.1:8096', status: 200,
        body: JSON.stringify(Object.assign({ Id: id, ServerName: 'Local server', Version: '4.8.0',
            ProductName: 'Emby Server', LocalAddress: 'http://untrusted.example' }, overrides || {})) });
    const pages = [
        { responses: [response('one'), response('one'), response('foreign', { ProductName: 'Jellyfin' }),
            response('invalid', { ServerName: 42 }), response('', {}),
            { origin: 'http://127.0.0.1:8096', status: 200, body: 'not json' },
            Object.assign(response('redirect'), { status: 302 })], cursor: 'opaque:next', exhausted: false },
        { responses: [response('one'), response('two')], cursor: null, exhausted: true },
        { responses: [response('one')], cursor: null, exhausted: true }
    ];
    let calls = 0;
    const host = { probeLocalHttp: options => {
        check(options.port === 8096 && options.path === '/emby/System/Info/Public' && options.limit === 32,
            'bounded public-info discovery uses the unauthenticated native probe');
        check(calls === 1 ? options.cursor === 'opaque:next' : options.cursor === undefined,
            'opaque continuation is forwarded; fresh searches do not carry a cursor');
        return Promise.resolve(pages[calls++]);
    } };
    return fails(() => createSource({}, { device: device }).discoverMore({}, host), 'unsupported_capability')
        .then(() => fails(() => createSource({}, { capabilities: { 'lanProbe': 2 } }).discoverMore({}, host),
            'unsupported_capability'))
        .then(() => fails(() => source.discoverMore({}, {}), 'unsupported_capability'))
        .then(() => {
            check(calls === 0, 'old hosts cannot start local probing');
            return source.discoverMore({}, host);
        }).then(first => {
            check(first.servers.length === 1 && first.servers[0].id === 'one'
                && first.servers[0].address === 'http://127.0.0.1:8096'
                && first.cursor === 'opaque:next' && first.exhausted === false,
                'only validated Emby public info is offered, using the probed origin rather than advertised URLs');
            return source.discoverMore({ cursor: first.cursor }, host);
        }).then(second => {
            check(second.servers.length === 1 && second.servers[0].id === 'two'
                && second.cursor === null && second.exhausted === true,
                'duplicate server IDs across pages are omitted without losing terminal state');
            return source.discoverMore({}, host);
        }).then(restarted => {
            check(restarted.servers.length === 1 && restarted.servers[0].id === 'one', 'fresh scans reset seen IDs');
            return source.discoverMore({}, { probeLocalHttp: () =>
                Promise.resolve({ responses: [], cursor: null, exhausted: true }) });
        })
        .then(empty => check(empty.servers.length === 0 && empty.exhausted === true,
            'no local interfaces leaves an empty completed search'));
}

function metadataContracts() {
    step = 'selected playback demand metadata';
    const selected = { Id: 'selected', SupportsDirectPlay: true, Bitrate: 8000000,
        Size: '9007199254740993', RunTimeTicks: '72000000000',
        MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] };
    const fixture = server({
        'POST /Items/film/PlaybackInfo': () => respond({ MediaSources: [
            { Id: 'other', SupportsDirectPlay: true, Size: 123, RunTimeTicks: 456 }, selected] }),
        'GET /Users/ua/Items/film': { Id: 'film', Size: 999, RunTimeTicks: 888 }
    });
    const source = account('ua', 'token');
    const resolve = () => source.resolve({ itemId: 'film', variantId: 'selected', positionTicks: '0',
        videoPreviews: false, unlimitedLocalNetwork: true }, fixture.host);
    return resolve().then(result => {
        check(result.source.bitrate === 8000000 && result.source.width === 1920 && result.source.height === 1080
            && result.source.sizeBytes === '9007199254740993' && result.source.runtimeTicks === '72000000000',
            'original metadata comes from the selected PlaybackInfo edition without losing precision');
        check(result.delivery.bitrate === 8000000 && result.delivery.sizeBytes === '9007199254740993'
            && result.delivery.runtimeTicks === '72000000000', 'direct playback describes the selected original');
        selected.SupportsDirectPlay = false;
        selected.SupportsDirectStream = true;
        selected.DirectStreamUrl = '/Videos/film/stream?VideoCodec=copy';
        return resolve();
    }).then(result => {
        check(result.playMethod === 'DirectStream' && result.delivery === undefined
            && result.source.sizeBytes === '9007199254740993', 'remux retains source demand but not original delivery bytes');
        selected.SupportsDirectStream = false;
        selected.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264';
        return resolve();
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.delivery === undefined
            && result.source.bitrate === 8000000, 'transcoding does not claim original bitrate as actual output');
        selected.SupportsDirectPlay = true;
        delete selected.Bitrate;
        delete selected.Size;
        delete selected.RunTimeTicks;
        delete selected.MediaStreams;
        return resolve();
    }).then(result => {
        check(result.source === undefined && result.delivery === undefined, 'missing metadata does not borrow catalogue or another edition');
        let sequence = Promise.resolve();
        for (const invalid of [null, true, 0, -1, 1.5, 9007199254740992, '', '+1', '-1', '1.5', '9223372036854775808']) {
            sequence = sequence.then(() => {
                selected.Size = invalid;
                selected.RunTimeTicks = invalid;
                selected.Bitrate = -1;
                selected.MediaStreams = [{ Type: 'Video', Width: 1.5, Height: -1 }];
                return resolve();
            }).then(result => check(result.source === undefined && result.delivery === undefined,
                'invalid optional metadata is omitted without breaking playback'));
        }
        return sequence.then(() => {
            selected.Bitrate = 8000000;
            selected.Size = '000000000000000000009007199254740993';
            selected.RunTimeTicks = '0000000000000000000072000000000';
            return [
                [2147483647, 2147483647, 2147483647, 2147483647],
                [2147483648, Number.MAX_VALUE, 0, 0]
            ].reduce((pending, [width, height, expectedWidth, expectedHeight]) => pending.then(() => {
                selected.MediaStreams = [{ Type: 'Video', Width: width, Height: height }];
                return resolve().then(result => {
                    check(result.source.sizeBytes === '9007199254740993' && result.source.runtimeTicks === '72000000000'
                        && result.delivery.sizeBytes === '9007199254740993' && result.delivery.runtimeTicks === '72000000000',
                        'padded decimal counts are canonicalized before host admission');
                    check(result.playMethod === 'DirectPlay' && result.source.width === expectedWidth
                        && result.source.height === expectedHeight, 'dimension overflow stays unknown without failing playback');
                });
            }), Promise.resolve());
        });
    });
}

function previewContracts() {
    step = 'item-scoped Emby BIF descriptors';
    let thumbnails = { AspectRatio: 16 / 9, Thumbnails: [{ PositionTicks: 0, ImageTag: 'first' }] };
    let metadata = { Id: 'film', MediaSources: [{ Id: 'film' }, { Id: 'alternate' }] };
    const fixture = server({
        'POST /Items/film/PlaybackInfo': { MediaSources: ['film', 'alternate'].map(Id => ({ Id: Id, SupportsDirectPlay: true })) },
        'GET /Users/ua/Items/film': () => respond(metadata),
        'GET /Items/film/ThumbnailSet': call => {
            check(call.url.indexOf('Width=320') > 0, 'thumbnail discovery specifies the requested width');
            check(call.options.headers['X-Emby-Token'] === 'preview-token',
                'thumbnail availability discovery is account-authenticated');
            return thumbnails ? respond(thumbnails) : respond({}, 404);
        }
    });
    const source = account('ua', 'preview-token');
    const resolve = (variantId, videoPreviews = true) => source.resolve({
        itemId: 'film', variantId: variantId, positionTicks: '0', videoPreviews: videoPreviews
    }, fixture.host);
    return resolve('film').then(result => {
        check(result.trickplay.format === 'bif'
            && result.trickplay.url === 'https://media.example/emby/Videos/film/index.bif?Width=320',
            'available item thumbnails resolve the documented whole BIF endpoint');
        check(result.trickplay.headers['X-Emby-Token'] === 'preview-token'
            && result.trickplay.url.indexOf('preview-token') < 0, 'BIF authorization never enters the URL');
        return resolve('alternate');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'an alternate version cannot use a different item-scoped index');
        metadata = { Id: 'another-item', MediaSources: [{ Id: 'film' }] };
        return resolve('film');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'mismatched item metadata cannot redirect the selected item index');
        metadata = { Id: 'film', MediaSources: [{ Id: 'film' }] };
        thumbnails = { Thumbnails: [] };
        return resolve('film');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay', 'empty indexes do not fail playback');
        thumbnails = null;
        return resolve('film');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'unsupported thumbnail discovery does not fail playback');
        thumbnails = { Thumbnails: [{ PositionTicks: 0 }] };
        metadata = { Id: 'film', MediaSources: [{ Id: 'film' }] };
        const before = fixture.calls.filter(call => call.path.endsWith('/ThumbnailSet')).length;
        return resolve('film', false).then(result => {
            check(!result.trickplay && result.playMethod === 'DirectPlay', 'disabled previews do not alter playback');
            check(fixture.calls.filter(call => call.path.endsWith('/ThumbnailSet')).length === before,
                'disabled local previews make no thumbnail discovery request');
            return source.details({ itemId: 'film', videoPreviews: false }, fixture.host);
        }).then(result => check(result.item.id === 'film',
            'disabled previews retain ordinary details without thumbnail discovery'));
    });
}

function containerWatchedContracts() {
    step = 'container watched state and unplayed counts';
    const partial = item({ Id: 's1', Type: 'Series', ChildCount: 3, RecursiveItemCount: 40,
        UserData: { Played: false, UnplayedItemCount: 12 } });
    check(!partial.played && partial.unplayedCount === 12 && partial.childCount === 3,
        'series exposes remaining episode count without altering childCount');
    const done = item({ Id: 's2', Type: 'Series', ChildCount: 3, RecursiveItemCount: 40,
        UserData: { Played: true, UnplayedItemCount: 0 } });
    check(done.played && done.unplayedCount === 0, 'fully watched series keeps tick and zero unplayedCount');
    for (const type of ['Season', 'BoxSet']) {
        const box = item({ Id: 'b-' + type, Type: type, RecursiveItemCount: 8,
            UserData: { Played: false, UnplayedItemCount: 3 } });
        check(!box.played && box.unplayedCount === 3, type + ' reports unplayedCount when countable');
    }
    for (const type of ['Series', 'Season', 'BoxSet', 'Playlist']) {
        const empty = item({ Id: 'e-' + type, Type: type, ChildCount: 1, RecursiveItemCount: 0,
            UserData: { Played: true, UnplayedItemCount: 0 } });
        check(!empty.played && empty.unplayedCount === undefined,
            'empty ' + type + ' clears false played mark and omits unplayedCount');
        const missing = item({ Id: 'm-' + type, Type: type, UserData: { Played: true, UnplayedItemCount: 0 } });
        check(!missing.played && missing.unplayedCount === undefined,
            type + ' without RecursiveItemCount clears false played mark and omits unplayedCount');
    }
    for (const bad of [undefined, null, -1, 1.5, '3', true]) {
        const unknown = item({ Id: 'u1', Type: 'Series', RecursiveItemCount: 10,
            UserData: { Played: true, UnplayedItemCount: bad } });
        check(unknown.played && unknown.unplayedCount === undefined,
            'malformed or missing UnplayedItemCount is omitted while valid played survives');
    }
    for (const type of ['Movie', 'Episode']) {
        const leaf = item({ Id: 'l-' + type, Type: type, UserData: { Played: true, UnplayedItemCount: 0,
            LastPlayedDate: '2026-01-01T12:00:00.1234567Z' } });
        check(leaf.played && leaf.unplayedCount === undefined && leaf.datePlayed === '2026-01-01T12:00:00.1234567Z',
            type + ' keeps played flag, datePlayed and never emits unplayedCount');
    }
    check(item({ Id: 'd1', Type: 'Movie', UserData: { LastPlayedDate: 42 } }).datePlayed === ''
        && item({ Id: 'd2', Type: 'Movie' }).datePlayed === '',
        'missing or non-string LastPlayedDate maps to empty datePlayed');
}

// Emby dates a title's last play in a list only when the request names the field.
// Spool compares that date before it sends an older mark or place.
function listedPlayDates() {
    step = 'dates of listed plays';
    const date = '2026-01-01T12:00:00.0000000Z';
    const reply = list => call => {
        const row = { Id: 'film', Type: 'Movie', UserData: { PlaybackPositionTicks: 450000000 } };
        if (/[?&]Fields=[^&]*\bUserDataLastPlayedDate\b/.test(decodeURIComponent(call.url)))
            row.UserData.LastPlayedDate = date;
        return respond(list ? [row] : { TotalRecordCount: 1, Items: [row] });
    };
    const emby = server({ 'GET /Users/ua/Items': reply(false), 'GET /Users/ua/Items/Resume': reply(false),
        'GET /Users/ua/Items/Latest': reply(true), 'GET /Shows/NextUp': reply(false),
        'GET /Shows/show/Seasons': reply(false), 'GET /Shows/show/Episodes': reply(false) });
    const source = createSource({ server: 'https://media.example', token: 'token', userId: 'ua' }, { device: device });
    return Object.entries({ items: { ids: ['film'] }, browse: { parentId: 'library' }, resume: {}, nextUp: {}, latest: {},
        seasons: { seriesId: 'show' }, episodes: { seriesId: 'show', seasonId: 'season' }
    }).reduce((done, [name, args]) => done.then(() => source[name](args, emby.host)).then(result =>
        check(result.items.length === 1 && result.items[0].datePlayed === date, name + ' reads when a title was last played')),
    Promise.resolve());
}

function watchStateContracts() {
    step = 'watch state legacy compatibility and restart transitions';
    const source = account('ua', 'token');
    const fixture = server({
        'POST /Sessions/Playing': {},
        'POST /Sessions/Playing/Progress': {},
        'POST /Sessions/Playing/Stopped': {},
        'DELETE /Videos/ActiveEncodings': {}
    });
    const base = { itemId: 'film', variantId: 'v1', playSessionId: 'old-session', playMethod: 'Transcode',
        positionTicks: '1000', paused: false, muted: false, volume: 80, rate: 1,
        audioStreamIndex: 1, subtitleStreamIndex: -1 };
    const legacyExpected = JSON.stringify({
        ItemId: 'film', MediaSourceId: 'v1', PlaySessionId: 'old-session', PositionTicks: 1000,
        IsPaused: false, IsMuted: false, VolumeLevel: 80, PlaybackRate: 1, PlayMethod: 'Transcode',
        AudioStreamIndex: 1, SubtitleStreamIndex: -1, CanSeek: true, Failed: false
    });
    return source.report(Object.assign({ event: 'start' }, base), fixture.host)
        .then(() => source.report(Object.assign({ event: 'progress' }, base), fixture.host))
        .then(() => source.report(Object.assign({ event: 'stop' }, base), fixture.host))
        .then(() => {
            check(fixture.calls.map(c => c.method + ' ' + c.path).join('|')
                === 'POST /Sessions/Playing|POST /Sessions/Playing/Progress|POST /Sessions/Playing/Stopped|DELETE /Videos/ActiveEncodings',
                'older host without optional report fields uses baseline endpoints');
            for (const call of fixture.calls.slice(0, 3))
                check(call.options.body === legacyExpected, 'older host report body stays byte-for-byte identical');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'restart' }, base), fixture.host);
        }).then(() => source.report(Object.assign({ event: 'start', transition: 'restart' }, base,
            { playSessionId: 'new-session', playMethod: 'DirectPlay' }), fixture.host))
        .then(() => {
            const over = fixture.calls.find(c => c.path === '/Sessions/Playing/Stopped');
            check(over && over.body.PlaySessionId === 'old-session' && over.body.PositionTicks === 1000,
                'quality restart ends the old session, or Emby writes its old place a minute later');
            check(!fixture.calls.some(c => c.path === '/Sessions/Playing'), 'quality restart counts no second play');
            const kill = fixture.calls.find(c => c.method === 'DELETE' && c.path === '/Videos/ActiveEncodings');
            check(kill && kill.url.includes('PlaySessionId=old-session') && kill.url.includes('DeviceId=device-1'),
                'quality restart still ends the old transcode on the server');
            const resumed = fixture.calls.find(c => c.method === 'POST' && c.path === '/Sessions/Playing/Progress');
            check(resumed && resumed.body.PlaySessionId === 'new-session' && resumed.body.PlayMethod === 'DirectPlay',
                'quality restart updates the active session via progress');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'restart' }, base,
                { playMethod: 'DirectPlay' }), fixture.host);
        }).then(() => {
            check(fixture.calls.length === 1 && fixture.calls[0].path === '/Sessions/Playing/Stopped',
                'direct-play restart ends the old session without ActiveEncodings');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'unknown' }, base), fixture.host);
        }).then(() => {
            check(fixture.calls[0].path === '/Sessions/Playing/Stopped',
                'unknown transition words behave as absent');
            // Point 2: EventName from reason (omitted when reason is absent) and NextMediaType on advance.
            fixture.calls.length = 0;
            return source.report(Object.assign({}, base, { event: 'start', transition: 'restart', playSessionId: 's2' }), fixture.host)
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'pause', paused: true,
                    playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'unpause', paused: false,
                    playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'seek',
                    playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'volume', volume: 50,
                    playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'rate', rate: 1.5,
                    playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'track',
                    subtitleStreamIndex: 2, playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'track',
                    audioStreamIndex: 2, subtitleStreamIndex: 2, playSessionId: 's2' }), fixture.host))
                .then(() => source.report(Object.assign({}, base, { event: 'progress', reason: 'future_word',
                    playSessionId: 's2' }), fixture.host))
                .then(() => {
                    check(fixture.calls.map(c => c.body.EventName).join(',')
                        === 'QualityChange,Pause,Unpause,TimeUpdate,VolumeChange,PlaybackRateChange,SubtitleTrackChange,AudioTrackChange,TimeUpdate',
                        'Emby maps restart and report reasons to valid ProgressEvent names');
                    fixture.calls.length = 0;
                    const queued = account('ua', 'token', { playbackQueueReporting: true });
                    const queue = { revision: 'r1', items: [
                        { itemId: 'film', mediaType: 'video', entryId: 'e0' },
                        { itemId: 'song', mediaType: 'audio', entryId: 'e1' }
                    ] };
                    return queued.report(Object.assign({ event: 'start', queue: queue, queueIndex: 0 }, base), fixture.host)
                        .then(() => queued.report(Object.assign({ event: 'stop', transition: 'advance' }, base), fixture.host))
                        .then(() => check(fixture.calls[1].path === '/Sessions/Playing/Stopped'
                            && fixture.calls[1].body.NextMediaType === 'Audio',
                            'Emby advance stop derives NextMediaType from the next queue item'));
                });
        });
}

// A late second try would write the old place over that of the new stream.
function unheardRestart() {
    const source = account('ua', 't');
    const fixture = server({ 'POST /Sessions/Playing/Stopped': () => respond({}, 500), 'DELETE /Videos/ActiveEncodings': {} });
    const stop = transition => source.report({ event: 'stop', transition: transition, itemId: 'film', variantId: 'v1',
        playSessionId: 'old', playMethod: 'Transcode', positionTicks: '1000' }, fixture.host);
    return stop('restart').then(() => {
        check(fixture.calls.map(call => call.method).join() === 'POST,DELETE', 'an unheard restart still ends the conversion and is not sent again');
        return fails(() => stop('stop'), 'http_500');
    });
}

// Emby cancels an unrelated query when a player drops its stream, and answers that one 500.
function interruptedRead() {
    const source = account('ua', 't');
    let failures = 1;
    const fixture = server({
        'GET /Users/ua/Items/film': () => failures-- > 0 ? respond('not an error', 500) : respond({ Id: 'film', Name: 'Film', Type: 'Movie' }),
        'POST /Users/ua/PlayedItems/film': () => respond({}, 500)
    });
    const reads = () => fixture.calls.filter(call => call.path === '/Users/ua/Items/film').length;
    return source.details({ itemId: 'film' }, fixture.host).then(result => {
        check(result.item.title === 'Film' && reads() === 2, 'an interrupted read is asked again');
        failures = 2;
        return fails(() => source.details({ itemId: 'film' }, fixture.host), 'http_500');
    }).then(() => {
        check(reads() === 4, 'and only once');
        return fails(() => source.played({ itemId: 'film', value: true }, fixture.host), 'http_500');
    }).then(() => check(fixture.calls.filter(call => call.method === 'POST').length === 1, 'a write is never repeated'));
}

function recoveredPlay() {
    const source = account('ua', 't');
    const end = Date.UTC(2025, 0, 1, 12);
    // A fresh source cannot remember a start after a restart or a lost reply.
    function finish(type, ticks, secondsAgo, dated) {
        const raw = { Type: type, RunTimeTicks: ticks,
            UserData: { LastPlayedDate: new Date(end - secondsAgo * 1000).toISOString() } };
        const fixture = server({
            'GET /Users/ua/Items/song': () => Promise.resolve({ status: 200, headers: { date: new Date(end).toUTCString() },
                receivedAt: end, body: JSON.stringify(raw) }),
            'POST /Users/ua/PlayedItems/song': {}
        });
        return source.played({ itemId: 'song', value: true, deviceAt: end }, fixture.host).then(() => {
            const marks = fixture.calls.filter(call => call.method === 'POST');
            check(marks.length === 1 && marks[0].url.includes('DatePlayed=') === dated,
                'count only starts outside the playback window for ' + type + ' at ' + secondsAgo + ' seconds');
        });
    }
    return finish('Audio', 1000000000, 110, false)
        .then(() => finish('Audio', 1000000000, 111, true))
        .then(() => finish('Audio', 0, 660, false))
        .then(() => finish('Audio', undefined, 661, true))
        .then(() => finish('Movie', undefined, 15840, false))
        .then(() => finish('Movie', undefined, 15841, true));
}

function datedPlay() {
    const started = account('ua', 't');
    let offline = false;
    const online = server({
        'POST /Sessions/Playing': () => respond({}, offline ? 503 : 200),
        'POST /Sessions/Playing/Stopped': () => respond({}, 503),
        'POST /Users/ua/PlayedItems/song': {},
        'POST /Users/ua/PlayedItems/film': {},
        'POST /Users/ua/PlayedItems/episode': {}
    });
    const report = (itemId, event) => started.report({ itemId, event, positionTicks: '0' }, online.host);
    const complete = itemId => started.played({ itemId, value: true, deviceAt: Date.now() }, online.host);
    return report('film', 'start').then(() => complete('film'))
        .then(() => report('episode', 'start'))
        .then(() => fails(() => report('episode', 'stop'), 'http_503'))
        .then(() => complete('episode'))
        .then(() => check(online.calls.filter(c => c.path.includes('PlayedItems') && !c.url.includes('DatePlayed')).length === 2,
            'accepted starts count once even if the connection breaks before stop'))
        // A later download can finish without any start report.
        .then(() => report('song', 'start'))
        .then(() => complete('song'))
        .then(() => offlinePlay(started))
        // An unfinished start must also expire if the next start fails.
        .then(() => report('song', 'start'))
        .then(() => { offline = true; })
        .then(() => fails(() => report('song', 'start'), 'http_503'))
        .then(() => offlinePlay(started));
}

function offlinePlay(source) {
    let last;
    const fixture = server({
        'GET /Users/ua/Items/song': () => Promise.resolve({ status: 200, headers: { date: 'Wed, 01 Jan 2025 12:00:00 GMT' },
            receivedAt: Date.UTC(2025, 0, 1, 13), body: JSON.stringify({ Id: 'song', UserData: { LastPlayedDate: last } }) }),
        'POST /Users/ua/PlayedItems/song': () => {
            last = '2025-01-01T11:30:00.0000000Z';
            return respond({});
        }
    });
    const finish = () => source.played({ itemId: 'song', value: true, deviceAt: Date.UTC(2025, 0, 1, 12, 30) }, fixture.host);
    return finish().then(finish).then(() => {
        const marks = fixture.calls.filter(call => call.method === 'POST');
        check(marks.length === 1, 'retrying an acknowledged finish does not increment twice');
        check(marks[0].url.includes('DatePlayed=20250101113000'), 'use server clock and original offline finish time');
    });
}

function audioConversion() {
    const source = account('ua', 't');
    const resolve = path => {
        const fixture = server({ 'POST /Items/song/PlaybackInfo': call => {
            const profile = call.body.DeviceProfile;
            const audio = profile.TranscodingProfiles.filter(row => row.Type === 'Audio');
            check(audio[0].Protocol === 'hls' && audio[0].Container === 'ts' && audio[0].AudioCodec === 'aac'
                && audio[1].Protocol === 'http' && audio[1].AudioCodec === 'mp3'
                && profile.MusicStreamingTranscodingBitrate <= 128000, 'prefer capped audio HLS with MP3 fallback');
            return respond({ MediaSources: [{ Id: 'song', Bitrate: 900000, SupportsDirectPlay: true,
                RunTimeTicks: '2400000000', MediaStreams: [{ Type: 'Audio', Index: 0 }],
                TranscodingUrl: '/Audio/song/' + path + '&StartTimeTicks=1200000000' }] });
        } });
        return source.resolve({ itemId: 'song', itemType: 'Audio', positionTicks: '1200000000', maxBitrate: 128000 }, fixture.host);
    };
    return resolve('master.m3u8?AudioCodec=aac').then(result => {
        check(result.playMethod === 'Transcode' && result.url.includes('/Audio/song/master.m3u8')
            && !result.url.includes('1200000000') && !Number(result.timelineOriginTicks)
            && Number(result.source.runtimeTicks) === 2400000000, 'seek within the full HLS timeline');
        return resolve('stream.mp3?AudioCodec=mp3');
    }).then(result => check(result.playMethod === 'Transcode' && result.url.includes('/Audio/song/stream.mp3')
        && result.url.includes('StartTimeTicks=1200000000') && result.timelineOriginTicks === '1200000000',
        'progressive audio starts at the negotiated position'));
}

function folderBrowse() {
    const source = account('ua', 't');
    let sorted;
    const fixture = server({ 'GET /Users/ua/Items': call => {
        sorted = /[?&]SortBy=([^&]*)/.exec(decodeURIComponent(call.url));
        sorted = sorted ? sorted[1] : '';
        return respond({ Items: [], TotalRecordCount: 0 });
    } });
    // Emby's SortName of a song is its bare title.
    return source.browse({ parentId: 'album', recursive: false, limit: 1 }, fixture.host).then(() => {
        check(sorted === 'ParentIndexNumber,IndexNumber,SortName', 'an album opens in disc and track order');
    });
}

function artistBrowse() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Users/ua/Items': call => {
        check(!/ParentId=/.test(call.url) && /Recursive=true/.test(call.url), 'search across library folders');
        if (/ArtistIds=guest/.test(call.url) && /IncludeItemTypes=MusicAlbum/.test(call.url))
            return respond({ Items: [], TotalRecordCount: 0 });
        check(/ArtistIds=guest/.test(call.url) && /IncludeItemTypes=Audio/.test(call.url)
            && decodeURIComponent(call.url).includes('SortBy=Album,ParentIndexNumber,IndexNumber,SortName'),
            'songs in album, disc and track order');
        return respond({ Items: [{ Id: /StartIndex=0/.test(call.url) ? 'one' : 'two' }], TotalRecordCount: 2 });
    } });
    const browse = cursor => source.browse({ parentId: 'guest', parentType: 'MusicArtist', limit: 1, cursor: cursor }, fixture.host);
    return browse().then(first => {
        check(first.items[0].id === 'one' && !first.exhausted, 'a guest without albums still has songs');
        return browse(first.cursor);
    }).then(last => {
        check(last.items[0].id === 'two' && last.exhausted, 'continue inside songs');
        const mixed = server({ 'GET /Users/ua/Items': call => respond({ TotalRecordCount: 1,
            Items: [{ Id: /IncludeItemTypes=MusicAlbum/.test(call.url) ? 'album' : 'song' }] }) });
        const args = { parentId: 'artist', parentType: 'MusicArtist', limit: 1 };
        return source.browse(args, mixed.host).then(page => {
            check(page.items[0].id === 'album' && !page.exhausted, 'albums come first');
            return source.browse(Object.assign({ cursor: page.cursor }, args), mixed.host);
        }).then(page => check(page.items[0].id === 'song' && page.exhausted, 'songs follow the last album'));
    });
}


function playlistBrowse() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Playlists/list/Items': { TotalRecordCount: 5, Items: [
        { Id: 'z', PlaylistItemId: 'first' }, { Id: 'a', PlaylistItemId: 'middle' }, { Id: 'z', PlaylistItemId: 'last' }
    ] } });
    return source.browse({ parentId: 'list', parentType: 'Playlist', offset: 1, limit: 3 }, fixture.host).then(page => {
        const url = fixture.calls[fixture.calls.length - 1].url;
        check(page.items.map(row => row.id).join() === 'z,a,z' && page.items.map(row => row.entryId).join() === 'first,middle,last'
            && page.seekable && page.cursor === '4' && /StartIndex=1/.test(url) && /Limit=3/.test(url)
            && !/SortBy|SortOrder|ParentId/.test(url), 'playlist order, duplicates and paging');
    });
}

// A collection comes in the order its server keeps it in.
function collectionOrder() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Users/ua/Items': { TotalRecordCount: 1, Items: [{ Id: 'z' }] } });
    const asked = args => source.browse(Object.assign({ parentId: 'box', recursive: false, limit: 3 }, args), fixture.host)
        .then(() => fixture.calls[fixture.calls.length - 1].url);
    return asked({ parentType: 'BoxSet' }).then(url => {
        check(url.includes('ParentId=box') && !/SortBy|SortOrder/.test(url), 'a collection keeps the order of the server');
        return asked({ parentType: 'BoxSet', sortBy: 'PremiereDate', sortOrder: 'Descending' });
    }).then(url => {
        check(url.includes('SortBy=PremiereDate') && url.includes('SortOrder=Descending'), 'an order asked for wins');
        return asked({ collectionType: 'movies' });
    }).then(url => check(url.includes('SortBy=SortName'), 'a library is sorted by name'));
}

// Random: the server draws anew for every request, the listing must not.
function randomOrder() {
    const library = Array.from({ length: 2350 }, (value, index) => ({ Id: 'film-' + index, Name: 'Film ' + index }));
    const fixture = server({ 'GET /Users/ua/Items': call => {
        const values = {};
        for (const pair of call.url.split('?')[1].split('&'))
            values[pair.split('=')[0]] = decodeURIComponent(pair.split('=')[1]);
        const found = values.Ids ? library.filter(row => values.Ids.split(',').includes(row.Id)) : library.slice();
        if (values.SortBy === 'Random')
            found.sort(() => Math.random() - 0.5);
        const at = Number(values.StartIndex);
        return respond({ TotalRecordCount: found.length, Items: found.slice(at, at + Number(values.Limit)) });
    } });
    const source = createSource({ server: 'https://media.example', userId: 'ua', token: 't' }, fixture.host);
    const browse = args => source.browse(Object.assign({ parentId: 'movies', collectionType: 'movies', sortBy: 'Random',
        limit: 100 }, args), fixture.host);
    const ids = page => page.items.map(row => row.id);
    const all = (seed, cursor, found = []) => browse({ seed: seed, cursor: cursor }).then(page => {
        check(page.seed === seed && page.seekable === Boolean(seed) && page.total === 2350,
            'rows can be asked for by number only in an order that was named');
        const next = found.concat(ids(page));
        return page.exhausted ? next : all(seed, page.cursor, next);
    });
    let one;
    return all('one').then(found => {
        one = found;
        check(found.length === 2350 && new Set(found).size === 2350, 'every title comes once');
        check(found.slice(0, 100).some(key => Number(key.slice(5)) > 1000), 'in an order of the whole library');
        const before = fixture.calls.length;
        return browse({ seed: 'one', offset: 1200 }).then(page => {
            check(ids(page).join() === one.slice(1200, 1300).join() && fixture.calls.length === before + 1,
                'a jump lands in the same order and asks for nothing but its rows');
        });
    }).then(() => all('two')).then(found => {
        check(new Set(found).size === 2350 && found.join() !== one.join(), 'the next visit has an order of its own');
        return all(undefined);
    }).then(found => {
        check(new Set(found).size === 2350, 'a Spool that names no order sees every title once, too');
        return fails(() => browse({ cursor: '100' }), 'invalid_cursor');
    });
}

export function run() {
    step = 'inherited artwork owners';
    const inherited = { Id: 'episode', Type: 'Episode', SeriesId: 'series',
        ParentBackdropItemId: 'series', ParentBackdropImageTags: ['series-backdrop'],
        ParentThumbItemId: 'season', ParentThumbImageTag: 'season-thumb' };
    const inheritedImages = item(inherited, { artworkOwners: true });
    check(inheritedImages.backdropItemId === 'series' && inheritedImages.backdropTag === 'series-backdrop'
        && inheritedImages.thumbItemId === 'season' && inheritedImages.thumbTag === 'season-thumb',
        'inherited thumbnail and backdrop keep their distinct owners');
    const ownImages = item(Object.assign({}, inherited, { ImageTags: { Thumb: 'own-thumb' },
        BackdropImageTags: ['own-backdrop'] }), { artworkOwners: true });
    check(!ownImages.thumbItemId && !ownImages.backdropItemId && ownImages.thumbTag === 'own-thumb'
        && ownImages.backdropTag === 'own-backdrop', 'own images never inherit a parent owner');
    const ownerless = item({ Id: 'episode', ParentThumbImageTag: 'unknown',
        ParentBackdropImageTags: ['unknown'] }, { artworkOwners: true });
    check(!ownerless.thumbTag && !ownerless.backdropTag, 'unknown parent ownership cannot create a child image URL');
    step = 'server address';
    check(normalizeServer('emby.example') === 'https://emby.example', 'a bare DNS host tries HTTPS first');
    check(normalizeServer('https://emby.example/emby/') === 'https://emby.example', 'the /emby suffix goes');
    check(normalizeServer('http://emby.local:9000') === 'http://emby.local:9000', 'an explicit port stays');
    check(normalizeServer('https://server?api_key=secret') === 'https://server', 'query credentials never reach the server');
    check(normalizeServer('[::1]') === 'http://[::1]:8096', 'IPv6 gets the default port');
    check(normalizeServer('http://proxy.example/media/emby') === 'http://proxy.example/media', 'proxy base path stays');
    for (const address of ['', 'ftp://server', 'https://name:password@server',
        'https://server:99999', 'https://server\\@elsewhere']) {
        let rejected = false;
        try {
            normalizeServer(address);
        } catch (error) {
            rejected = error.message === 'invalid_server';
        }
        check(rejected, 'unsafe server address is rejected: ' + address);
    }

    const a = account('ua', 'token-a');
    const b = account('ub', 'token-b');
    check(a.describe().artwork.indexOf('https://media.example/emby/Items/{itemId}/Images/{type}?tag={tag}') === 0,
        'artwork template');

    const film = { Id: 'film', Name: 'Film', Type: 'Movie', ProductionYear: 2020, RunTimeTicks: 72000000000,
        ProviderIds: { Imdb: 'tt1' }, UserData: { IsFavorite: true, PlaybackPositionTicks: 500 },
        Chapters: [{ StartPositionTicks: 0 }, { StartPositionTicks: 100, MarkerType: 'IntroStart' },
            { StartPositionTicks: 900, MarkerType: 'IntroEnd' }, { StartPositionTicks: 70000000000, MarkerType: 'CreditsStart' }],
        MediaSources: [
            { Id: 'extended', Name: 'Extended', Path: '/srv/private/Film (Extended).mkv', Size: 9007199254740993,
                Container: 'mkv', MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Height: 2160,
                    VideoRange: 'HDR', ExtendedVideoType: 'DolbyVision' }] },
            { Id: 'theatrical', Name: 'Theatrical', Path: 'D:\\media\\Film.mp4', Container: 'mp4' }] };
    const emby = server({
        'GET /Users/ua/Items': call => respond(/[?&]StartIndex=2(?:&|$)/.test(call.url)
            ? { TotalRecordCount: 4, Items: [{}] }
            : { TotalRecordCount: 3, Items: /[?&]StartIndex=1(?:&|$)/.test(call.url) ? [] : [film] }),
        'GET /Users/ub/Items': () => respond({ TotalRecordCount: 3, Items: [film] }),
        'GET /Users/ua': { Policy: { EnableContentDeletion: true } },
        'GET /Users/ua/Items/list-1': { Id: 'list-1', Type: 'Playlist', CanEditItems: true },
        'GET /Users/ua/Items/Latest': [film, { Id: 42, Name: 'Show', Type: 'Series' }],
        'GET /Users/ua/Items/film': film,
        'GET /Users/ua/Views': { Items: [{ Id: 'movies', Name: 'Movies', CollectionType: 'movies',
            ImageTags: { Primary: 'p' } }] },
        'GET /Genres': { Items: [{ Name: 'Drama' }] },
        'GET /Years': { Items: [{ Name: '2020' }] },
        'POST /Items/film/PlaybackInfo': call => respond({ PlaySessionId: 'session', MediaSources: [
            { Id: 'theatrical', SupportsDirectPlay: true, Container: 'mp4', Chapters: film.Chapters,
                RunTimeTicks: film.RunTimeTicks, MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'h264' }] },
            { Id: 'extended', SupportsDirectPlay: call.body.MediaSourceId !== 'extended',
                SupportsDirectStream: false, Container: 'mkv',
                TranscodingUrl: call.body.EnableDirectPlay ? '/videos/film/master.m3u8?x=1'
                                                         : 'https://elsewhere.example/steal.m3u8' }] }),
        'POST /Playlists': {},
        'POST /Playlists/list-1/Items': {},
        'POST /Items/film/Delete': {},
        'POST /Sessions/Playing': {}, 'POST /Sessions/Playing/Progress': {}, 'POST /Sessions/Playing/Stopped': {},
        'DELETE /Videos/ActiveEncodings': {}
    });

    step = 'browse';
    const probe = createSource({}, { device: device });
    let probes = 0;
    const redirectHost = {
        log: () => {}, isLogEnabled: () => false,
        http: () => {
            ++probes;
            return Promise.resolve({ status: 302, location: 'https://other.example/' });
        }
    };
    return fails(() => probe.probe({ server: 'https://media.example' }, redirectHost), 'http_302').then(() =>
        probe.probe({ server: 'https://media.example', reportRedirect: true }, redirectHost)
    ).then(result => check(result.redirect === 'https://other.example/' && probes === 2,
        'report the redirect without following it')).then(playlistBrowse).then(collectionOrder).then(randomOrder).then(folderBrowse).then(artistBrowse).then(datedPlay).then(recoveredPlay).then(interruptedRead).then(unheardRestart).then(audioConversion)
        .then(() => Promise.all([a.browse({ limit: 1 }, emby.host), b.browse({ limit: 1 }, emby.host)]))
        .then(pages => {
            const page = pages[0];
            check(page.total === 3 && !page.exhausted && page.cursor === '1', 'paging from TotalRecordCount');
            const found = page.items[0];
            check(found.externalIds.Imdb === 'tt1' && found.resumeTicks === '500' && found.favorite, 'user data');
            const first = emby.calls[0].options.headers;
            check(first['X-Emby-Token'] === 'token-a' && emby.calls[1].options.headers['X-Emby-Token'] === 'token-b',
                'each account sends its own token');
            check(first['X-Emby-Authorization'].indexOf('Device="Living Room"') >= 0,
                'header values cannot break out of quotes');
            return a.browse({ limit: 1, cursor: page.cursor }, emby.host);
        }).then(page => {
            check(page.total === 3 && page.items.length === 0 && page.exhausted && page.cursor === null,
                'empty backend pages terminate even when the reported total is stale');
            check(emby.calls[emby.calls.length - 1].url.indexOf('StartIndex=1') > 0, 'the cursor is the next offset');
            return a.browse({ limit: 1, cursor: '2' }, emby.host);
        }).then(page => {
            check(page.items.length === 0 && !page.exhausted && page.cursor === '3',
                'filtered nonempty backend pages advance by their raw row count');
            return a.browse({ limit: 1, offset: 2 }, emby.host);
        }).then(page => {
            check(page.seekable === false && emby.calls[emby.calls.length - 1].url.indexOf('StartIndex=2') > 0,
                'a listing starts at a requested row but malformed rows disable seekable mode');
            return fails(() => a.browse({ limit: 1, offset: 1.5 }, emby.host), 'invalid_cursor');
        }).then(() => {
            return fails(() => a.browse({ cursor: '../1' }, emby.host), 'invalid_cursor');
        }).then(() => {
            step = 'lists';
            return a.latest({ limit: 5 }, emby.host);
        }).then(page => {
            check(page.items.length === 2 && page.exhausted, 'latest is a plain array');
            check(page.items[1].id === '42', 'numeric ids become strings');
            return a.libraries({}, emby.host);
        }).then(result => {
            check(result.items[0].collectionType === 'movies' && result.items[0].posterTag === 'p', 'libraries');
            return a.filterOptions({ parentId: 'movies', collectionType: 'movies' }, emby.host);
        }).then(options => {
            check(options.genres[0] === 'Drama' && options.years[0] === 2020 && options.tags.length === 0,
                'filter options, with the missing ones empty');
            step = 'details';
            return a.details({ itemId: 'film' }, emby.host);
        }).then(result => {
            const variants = result.item.variants;
            check(variants[0].filename === 'Film (Extended).mkv' && variants[1].filename === 'Film.mp4',
                'only file names leave the server');
            check(JSON.stringify(result).indexOf('private') < 0, 'no server paths');
            check(variants[0].sizeBytes === undefined, 'unsafe sizes are dropped, not rounded');
            check(variants[0].streams[0].rangeType === 'DOVI', 'HDR formats in Spool\'s names');
            return fails(() => a.details({ itemId: '' }, emby.host), 'missing_id');
        }).then(() => {
            step = 'resolve';
            return a.resolve({ itemId: 'film', variantId: 'theatrical', positionTicks: '0', maxBitrate: 0,
                videoCodecs: ['h264'], restrictVideoCodecs: true }, emby.host);
        }).then(result => {
            check(result.variantId === 'theatrical' && result.playMethod === 'DirectPlay', 'direct play');
            check(result.url.indexOf('https://media.example/emby/Videos/film/stream?') === 0
                && result.url.indexOf('MediaSourceId=theatrical') > 0, 'stream URL');
            check(result.headers['X-Emby-Token'] === 'token-a', 'stream credentials');
            check(result.segments.length === 2 && result.segments[0].type === 'Intro'
                && result.segments[0].startTicks === '100' && result.segments[0].endTicks === '900'
                && result.segments[1].type === 'Outro' && result.segments[1].endTicks === '72000000000',
                'intro and credits from chapter markers');
            check(result.segmentsVariantId === 'theatrical', 'they name the version they belong to');
            return a.resolve({ itemId: 'film', variantId: 'extended', positionTicks: '0' }, emby.host);
        }).then(result => {
            check(result.playMethod === 'Transcode'
                && result.url === 'https://media.example/emby/videos/film/master.m3u8?x=1', 'relative transcode');
            return fails(() => a.resolve({ itemId: 'film', variantId: 'extended', positionTicks: '0', forceTranscode: true },
                emby.host), 'cross_origin_stream');
        }).then(() => fails(() => a.resolve({ itemId: 'film', variantId: 'missing', positionTicks: '0' }, emby.host),
            'selected_variant_unavailable'))
        .then(() => {
            step = 'report';
            return a.report({ event: 'start', itemId: 'film', variantId: 'theatrical', playSessionId: 'session',
                playMethod: 'DirectPlay', positionTicks: '10', rate: 1, audioStreamIndex: -1,
                subtitleStreamIndex: 2 }, emby.host);
        }).then(() => {
            const body = emby.calls[emby.calls.length - 1].body;
            check(body.PositionTicks === 10 && body.AudioStreamIndex === undefined && body.SubtitleStreamIndex === 2,
                'report body');
            check(!('RepeatMode' in body) && !('Shuffle' in body), 'no repeat policy, none reported');
            const reported = (event, extra) => a.report(Object.assign({ event: event, itemId: 'film',
                variantId: 'theatrical', playSessionId: 'session', playMethod: 'DirectPlay', positionTicks: '10', rate: 1,
                audioStreamIndex: -1, subtitleStreamIndex: -1 }, extra), emby.host)
                .then(() => emby.calls.filter(call => call.path.indexOf('/Sessions/Playing') === 0).pop().body);
            return reported('progress', { repeatMode: 'RepeatOne', shuffled: true }).then(progress => {
                check(progress.RepeatMode === 'RepeatOne' && progress.Shuffle === true, 'repeat and shuffle are reported');
                return reported('progress', { repeatMode: 'RepeatEverything', shuffled: true });
            }).then(progress => {
                check(!('RepeatMode' in progress) && !('Shuffle' in progress), 'an unknown repeat mode is not sent');
                return reported('stop', { repeatMode: 'RepeatAll', shuffled: false });
            }).then(stopped => {
                check(!('RepeatMode' in stopped), 'a stop report carries no queue policy');
                return fails(() => a.report({ event: 'bogus' }, emby.host), 'invalid_report');
            });
        }).then(() => {
            step = 'item actions';
            return a.runItemAction({ action: 'playlist', itemId: 'film', itemType: 'Movie' }, emby.host);
        }).then(result => {
            check(result.pick && result.pick.kind === 'playlist', 'adding asks where first');
            return a.runItemAction({ action: 'playlist', itemId: 'film', newName: 'Weekend' }, emby.host);
        }).then(result => {
            check(emby.calls[emby.calls.length - 1].url.indexOf('Ids=film') > 0, 'with the item in it');
            return a.runItemAction({ action: 'playlist', itemId: 'film', targetId: 'list-1', targetName: 'Mine' },
                emby.host);
        }).then(result => {
            return a.runItemAction({ action: 'delete', itemId: 'film' }, emby.host);
        }).then(result => {
            check(result.pick && result.pick.kind === 'confirm', 'deleting asks first');
            check(!emby.calls.some(c => c.path === '/Items/film/Delete'), 'and deletes nothing until confirmed');
            return a.runItemAction({ action: 'delete', itemId: 'film', confirmed: true }, emby.host);
        }).then(result => {
            check(result.changed, 'a confirmed delete reports a change');
            return fails(() => a.runItemAction({ action: 'explode', itemId: 'film' }, emby.host), 'unsupported_action');
        }).then(() => {
            step = 'browse filters';
            return a.browse({ parentId: 'movies', collectionType: 'movies', limit: 10, sortBy: 'DateCreated',
                filters: { filters: ['IsUnplayed'], genres: ['Drama', 'Sci-Fi'], years: ['2020', '2021'], isHd: true,
                    is3D: false, alphabet: '#' } }, emby.host);
        }).then(() => {
            const url = emby.calls[emby.calls.length - 1].url;
            check(url.indexOf('filters=IsUnplayed') > 0 && url.indexOf('genres=Drama%7CSci-Fi') > 0
                && url.indexOf('years=2020%2C2021') > 0 && url.indexOf('isHd=true') > 0, 'filters reach the server');
            check(url.indexOf('is3D') < 0 && url.indexOf('NameLessThan=A') > 0 && url.indexOf('SortBy=DateCreated') > 0,
                'unset filters stay off, # is before A');
            step = 'errors';
            return fails(() => a.libraries({}, { device: device, log: () => {}, http: () => respond({}, 401) }), 'http_401');
        }).then(() => {
            step = 'sign in';
            const login = createSource({}, { device: device });
            const setup = server({
                'GET /System/Info/Public': { Id: 'server-id', ServerName: 'Home', Version: '4.8.0' },
                'GET /Users/Public': [{ Id: 'u1', Name: 'Ann', HasPassword: false }],
                'POST /Users/AuthenticateByName': call => call.body.Pw === 'right'
                    ? respond({ AccessToken: 'new-token', ServerId: 'server-id', User: { Id: 'u1', Name: 'Ann' } })
                    : respond({}, 401)
            });
            return login.probe({ server: 'emby.local' }, setup.host).then(found => {
                check(found.server === 'http://emby.local:8096' && found.name === 'Home', 'probe finds the server');
                check(found.users[0].hasPassword === false, 'public users');
                check(!setup.calls[0].options.headers['X-Emby-Token'], 'no token before sign-in');
                return fails(() => login.authenticate({ server: 'emby.local', username: 'Ann', password: 'wrong' },
                    setup.host), 'http_401');
            }).then(() => login.authenticate({ server: 'emby.local', username: 'Ann', password: 'right' }, setup.host))
                .then(result => {
                    check(result.account === 'u1@server-id' && result.group === 'server-id', 'account identity');
                    check(result.label === 'Ann' && result.detail === 'Home', 'account label');
                    check(result.configuration.token === 'new-token'
                        && result.configuration.server === 'http://emby.local:8096', 'configuration');
                    const jellyfin = server({ 'GET /System/Info/Public': { Id: 'j', ProductName: 'Jellyfin Server' } });
                    return fails(() => login.probe({ server: 'jf.local' }, jellyfin.host), 'not_emby');
                });
        }).then(() => {
            step = 'events';
            const events = [];
            const emit = (type, payload) => events.push([type, payload]);
            translate({ MessageType: 'Playstate', Data: { Command: 'Seek', SeekPositionTicks: 7 } }, emit);
            translate({ MessageType: 'GeneralCommand', Data: { Name: 'SetVolume', Arguments: { Volume: '40' } } }, emit);
            translate({ MessageType: 'GeneralCommand', Data: { Name: 'Unknown' } }, emit);
            translate({ MessageType: 'Play', Data: { ItemIds: [7], PlayCommand: 'PlayNext' } }, emit);
            translate({ MessageType: 'UserDataChanged', Data: { UserDataList: [{ ItemId: 'film' }] } }, emit);
            translate({ MessageType: 'UserDataChanged', Data: { UserId: 'other-user',
                UserDataList: [{ ItemId: 'ignored' }] } }, emit, 'ua');
            translate({ MessageType: 'UserDataChanged', Data: { UserId: 'UA',
                UserDataList: [{ ItemId: 'mine' }] } }, emit, 'ua');
            check(events.length === 5 && events[3][1].itemId === 'film' && events[4][1].itemId === 'mine',
                'UserDataChanged filters by the signed-in user when UserId is present');
            events.pop();
            translate({ MessageType: 'LibraryChanged', Data: {} }, emit);
            check(events.length === 5, 'unknown commands are dropped');
            check(events[0][1].command === 'seek' && events[0][1].positionTicks === '7', 'remote seek');
            check(events[1][1].command === 'volume' && events[1][1].value === 40, 'remote volume');
            check(events[2][1].itemIds[0] === '7' && events[2][1].mode === 'next', 'remote play');
            check(events[3][0] === 'changed' && events[3][1].itemId === 'film', 'user data changes');
            check(events[4][0] === 'changed', 'library changes');
            const general = (name, args) => {
                const emitted = [];
                translate({ MessageType: 'GeneralCommand', Data: { Name: name, Arguments: args || {} } },
                    (type, payload) => emitted.push([type, payload]));
                return emitted.length === 1 && emitted[0][0] === 'remote' ? JSON.stringify(emitted[0][1]) : null;
            };
            for (const [name, args, expected] of [
                ['ChannelUp', {}, { command: 'channelUp' }], ['ChannelDown', {}, { command: 'channelDown' }],
                ['Guide', {}, { command: 'navigate', to: 'guide' }],
                ['SetShuffleQueue', { ShuffleMode: 'Shuffle' }, { command: 'shuffle', value: true }],
                ['SetShuffleQueue', { ShuffleMode: 'Sorted' }, { command: 'shuffle', value: false }],
                ['SetPlaybackOrder', { PlaybackOrder: 'Default' }, { command: 'shuffle', value: false }],
                ['SetMaxStreamingBitrate', { Bitrate: '8000000', Height: '720' }, { command: 'quality', bitrate: 8000000, height: 720 }],
                ['SetMaxStreamingBitrate', { Bitrate: 0 }, { command: 'quality', bitrate: 0, height: 0 }],
                ['Pause', {}, { command: 'pause' }], ['Play', {}, { command: 'unpause' }], ['Stop', {}, { command: 'stop' }],
                ['PlayNext', {}, { command: 'next' }],
                ['SetShuffleQueue', { ShuffleMode: 'Random' }, null], ['SetPlaybackOrder', {}, null],
                ['SetMaxStreamingBitrate', { Bitrate: '-1' }, null], ['SetMaxStreamingBitrate', { Bitrate: '8e6' }, null]])
                check(general(name, args) === (expected && JSON.stringify(expected)), 'general command ' + name + ' '
                    + JSON.stringify(args));
            for (const name of ['ChannelUp', 'ChannelDown', 'Guide', 'SetShuffleQueue', 'SetPlaybackOrder', 'SetMaxStreamingBitrate'])
                check(remoteCommands.includes(name), 'the server is told this client takes ' + name);
            check(!['Pause', 'Stop', 'PlayNext'].some(name => remoteCommands.includes(name)),
                'transport stays with Playstate, where Emby sends it');
            // Reconnecting the event socket after a break raises userStateStale.
            const sockets = [];
            const socketEvents = [];
            let wake = [];
            const socketHost = {
                emit: (type, payload) => socketEvents.push([type, payload]),
                delay: () => new Promise(resolve => wake.push(resolve)),
                socket: () => {
                    const s = { send: () => {}, close: () => {} };
                    sockets.push(s);
                    return s;
                }
            };
            const stopSocket = connect(socketHost, 'wss://media.example/embywebsocket?api_key=t', {});
            sockets[0].onopen();
            check(!socketEvents.some(e => e[0] === 'userStateStale'), 'initial open does not emit userStateStale');
            sockets[0].onclose();
            const pending = wake;
            wake = [];
            pending.forEach(resolve => resolve());
            return Promise.resolve().then(() => null).then(() => {
                check(sockets.length === 2, 'dropped Emby socket reconnects');
                sockets[1].onopen();
                sockets[1].onopen(); // A repeated callback is still the same connection.
                const stale = socketEvents.filter(e => e[0] === 'userStateStale');
                check(stale.length === 1 && JSON.stringify(stale[0][1]) === '{}',
                    'reconnecting after a break emits userStateStale');
                stopSocket();
            });
        }).then(qualityContract).then(baselineRepairs).then(containerWatchedContracts).then(watchStateContracts).then(listedPlayDates).then(capabilityAvailability).then(lanDiscovery)
        .then(metadataContracts).then(previewContracts).then(downloadContracts)
        .then(() => settingsContracts(true)).then(() => remoteContracts(true)).then(connectContracts).then(hardeningContracts)
        .then(liveTvContracts).then(relatedMediaContracts).then(catalogueContracts);
}

function qualityContract() {
    step = 'quality precedence';
    const measured = { measuredBitrate: 7000000 };
    check(maxBitrate(measured) === 7000000, 'automatic quality uses measured throughput');
    check(maxBitrate(Object.assign({}, measured, { preferredMaxBitrate: 12000000 })) === 12000000,
        'a standing preference wins over measurement');
    const local = Object.assign({}, measured, { unlimitedLocalNetwork: true, preferredMaxBitrate: 12000000 });
    check(maxBitrate(local, true) === 1000000000 && maxBitrate(local, false) === 12000000,
        'the LAN bypass needs positive server classification');
    check(maxBitrate(Object.assign({}, local, { maxBitrate: 3000000 }), true) === 3000000,
        'an explicit quality wins even on an unlimited LAN');
    check(maxHeight({ maxHeight: 720, preferredMaxHeight: 1080 }) === 720, 'explicit height wins');
    check(maxHeight({ preferredMaxHeight: 1080 }) === 1080, 'standing height remains in automatic mode');
    const profile = deviceProfile({ maxBitrate: 500000, maxHeight: 720,
        videoCodecs: ['vp8'], restrictVideoCodecs: true });
    check(profile.MaxStaticBitrate === 500000 && profile.MaxStreamingBitrate === 500000,
        'a sub-megabit explicit ceiling is never rounded up');
    check(!profile.TranscodingProfiles.some(p => p.Type === 'Video'), 'no forbidden h264 fallback for a vp8-only device');
    // Emby keeps the place of .mp4 pieces in their start piece alone and writes that
    // anew after every jump, so a player that has the old one waits for good.
    const converted = args => deviceProfile(args, false).TranscodingProfiles.filter(p => p.Type === 'Video');
    [{}, { restrictVideoCodecs: true, videoCodecs: ['h264', 'hevc', 'av1', 'vp9'] }].forEach(args => {
        const offers = converted(args);
        check(offers.length === 1 && offers[0].Protocol === 'hls' && offers[0].Container === 'ts',
            'converted video can be resumed and sought in');
        check(offers[0].VideoCodec === 'hevc,h264', 'AV1 and VP9, which .ts cannot carry, are converted');
        check(offers[0].AudioCodec === 'aac,ac3,eac3,mp3', 'only sound that Emby copies into .ts is asked for');
    });
    check(converted({ restrictVideoCodecs: true, videoCodecs: ['h264', 'vp9'] })[0].VideoCodec === 'h264',
        'a device without HEVC is not sent it');
    check(profile.CodecProfiles[0].Conditions[0].IsRequired, 'unknown height cannot defeat a ceiling');
    const video = { Id: 'edition', Bitrate: 8000000, SupportsDirectPlay: true, SupportsDirectStream: true,
        Container: 'mkv', MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Height: 2160 }] };
    check(!canCopySource(video, { maxBitrate: 4000000 }), 'original above bitrate ceiling cannot be copied');
    check(!canCopySource(video, { maxHeight: 1080 }), 'original above height ceiling cannot be copied');
    check(!canCopySource(video, { restrictVideoCodecs: true, videoCodecs: ['h264'] }), 'unsupported codec cannot be copied');
    check(canCopySource(video, { maxBitrate: 8000000, maxHeight: 2160 }), 'exact quality boundary can direct play');

    const source = account('ua', 'token-a');
    let media = Object.assign({}, video);
    let endpoint = { IsInNetwork: false };
    const requests = server({
        'GET /Users/ua/Items/film': { Id: 'film', Type: 'Movie' },
        'GET /System/Endpoint': () => endpoint === null ? respond({}, 404) : respond(endpoint),
        'POST /Items/film/PlaybackInfo': () => respond({ PlaySessionId: 'quality-session', MediaSources: [media] }),
        'POST /Sessions/Playing/Stopped': {},
        'DELETE /Videos/ActiveEncodings': {},
        'POST /LiveStreams/Close': {}
    });
    const resolve = args => source.resolve(Object.assign({ itemId: 'film', variantId: 'edition' }, args), requests.host);
    step = 'forced transcode';
    return fails(() => resolve({ forceTranscode: true, preferRemux: true }), 'selected_variant_unplayable').then(() => {
        const body = requests.calls.find(c => c.path.indexOf('PlaybackInfo') >= 0).body;
        check(!body.AllowVideoStreamCopy, 'a forced transcode must disable video copying');
        media.TranscodingUrl = '/videos/film/master.m3u8?VideoCodec=h264';
        media.TranscodingContainer = 'mp4';
        return resolve({ maxBitrate: 4000000, maxHeight: 1080, preferRemux: true });
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.url.indexOf('master.m3u8') > 0 && result.container === 'mp4',
            'remux preference cannot bypass bitrate or height with a static original');
        return fails(() => resolve({ variantId: 'missing' }), 'selected_variant_unavailable');
    }).then(() => {
        media.SupportsDirectPlay = false;
        media.DirectStreamUrl = '/videos/film/stream.ts?VideoCodec=copy';
        step = 'negotiated remux';
        return resolve({ preferRemux: true });
    }).then(result => {
        check(result.playMethod === 'DirectStream' && result.url.indexOf('stream.ts?VideoCodec=copy') > 0,
            'direct streaming uses the negotiated remux endpoint');
        delete media.DirectStreamUrl;
        media.TranscodingUrl = '/videos/film/master.m3u8?VideoCodec=copy';
        return resolve({});
    }).then(result => {
        check(result.playMethod === 'DirectStream', 'HLS video copy is reported as DirectStream');
        return fails(() => resolve({ maxBitrate: 4000000, preferRemux: true }), 'selected_variant_unplayable');
    }).then(() => {
        return fails(() => resolve({ forceTranscode: true }), 'selected_variant_unplayable');
    }).then(() => {
        step = 'stream origin safety';
        const urls = ['//elsewhere.example/stream', 'ftp://media.example/file', '\\\\elsewhere.example\\stream',
            'https://media.example.attacker/stream'];
        return urls.reduce((pending, url) => pending.then(() => {
            media.TranscodingUrl = url;
            return fails(() => resolve({ forceTranscode: true }), 'cross_origin_stream');
        }), Promise.resolve());
    }).then(() => {
        media = { Id: 'edition', SupportsDirectPlay: true, Container: 'flac',
            MediaStreams: [{ Index: 0, Type: 'Audio', Codec: 'flac' }] };
        step = 'audio playback';
        return resolve({});
    }).then(result => {
        check(result.url.indexOf('/emby/Audio/film/stream?') > 0 && result.playMethod === 'DirectPlay',
            'audio uses the audio endpoint, not Videos');
        media = Object.assign({}, video, { SupportsDirectPlay: false, RequiresClosing: true, LiveStreamId: 'live-1',
            TranscodingUrl: '/videos/film/master.m3u8?VideoCodec=h264' });
        endpoint = { IsInNetwork: true };
        step = 'local network ceiling';
        return resolve(local);
    }).then(() => {
        check(requests.calls[requests.calls.length - 1].body.MaxStreamingBitrate === 1000000000,
            'server-classified LAN receives the unlimited ceiling');
        endpoint = null;
        return resolve(local);
    }).then(() => {
        check(requests.calls[requests.calls.length - 1].body.MaxStreamingBitrate === 12000000,
            'unavailable classification preserves the standing ceiling');
        return source.report({ event: 'stop', itemId: 'film', variantId: 'edition', playSessionId: 'quality-session',
            positionTicks: '100', subtitleStreamIndex: -1 }, requests.host);
    }).then(() => {
        const stopped = requests.calls.find(c => c.path === '/Sessions/Playing/Stopped');
        check(stopped.body.SubtitleStreamIndex === -1, 'turning subtitles off stays off in reports');
        check(requests.calls.some(c => c.method === 'DELETE' && c.path === '/Videos/ActiveEncodings'
            && c.url.indexOf('PlaySessionId=quality-session') > 0), 'stopping frees the session encoder');
        check(requests.calls.some(c => c.path === '/LiveStreams/Close' && c.url.indexOf('LiveStreamId=live-1') > 0),
            'stopping closes a live source opened during negotiation');
    });
}

function baselineRepairs() {
    step = 'exact positions and playlist entries';
    const entries = [0, 'opaque/second:entry'].map(entry => item({ Id: 'film', PlaylistItemId: entry }));
    check(entries[0].id === entries[1].id && entries[0].entryId === '0'
        && entries[1].entryId === 'opaque/second:entry', 'duplicate media occurrences keep separate opaque entry IDs');
    check(item({ Id: 'film' }).entryId === undefined, 'ordinary media has no invented entry ID');
    const range = item({ Id: 'double', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2 });
    check(range.episode === 1 && range.episodeEnd === 2, 'a multi-episode file reports where its range ends');
    check(item({ Id: 'single', Type: 'Episode', IndexNumber: 3, IndexNumberEnd: 3 }).episodeEnd === undefined
        && item({ Id: 'odd', Type: 'Episode', IndexNumber: 3, IndexNumberEnd: 2 }).episodeEnd === undefined
        && item({ Id: 'bare', Type: 'Episode', IndexNumberEnd: 2 }).episodeEnd === undefined,
        'a single, inverted or unnumbered range has no end');
    const source = account('ua', 'token');
    const fixture = server({
        'GET /Users/ua/Items/film': { Id: 'film', Type: 'Movie' },
        'POST /Items/film/PlaybackInfo': { MediaSources: [{ Id: 'edition', SupportsDirectPlay: true,
            Container: 'mp4', Bitrate: 1000, MediaStreams: [{ Type: 'Video', Codec: 'h264', Height: 720 }] }] },
        'POST /Sessions/Playing': {},
        'POST /Sessions/Playing/Progress': {},
        'POST /Sessions/Playing/Stopped': {},
        'POST /Users/ua/Items/film/UserData': {}
    });
    const decimal = '9007199254740993';
    return source.resolve({ itemId: 'film', positionTicks: decimal, subtitleStreamIndex: -1 }, fixture.host).then(() => {
        const call = fixture.calls.find(c => c.path === '/Items/film/PlaybackInfo');
        check(call.options.body.indexOf('"StartTimeTicks":' + decimal + ',') >= 0,
            'resolve sends an exact unquoted decimal above the safe integer limit');
        check(call.body.SubtitleStreamIndex === -1, 'resolve preserves subtitle Off');
        return ['start', 'progress', 'stop'].reduce((pending, event) => pending.then(() =>
            source.report({ event: event, itemId: 'film"\\\n', positionTicks: decimal, subtitleStreamIndex: -1 },
                fixture.host).then(() => {
                const call = fixture.calls[fixture.calls.length - 1];
                check(call.options.body.indexOf('"PositionTicks":' + decimal + ',') >= 0,
                    event + ' sends exact decimal ticks');
                check(call.body.ItemId === 'film"\\\n' && call.body.SubtitleStreamIndex === -1,
                    'ordinary strings retain JSON escaping and subtitle Off remains -1');
            })), Promise.resolve());
    }).then(() => source.progress({ itemId: 'film', positionTicks: '9223372036854775807' }, fixture.host)).then(() => {
        check(fixture.calls[fixture.calls.length - 1].options.body === '{"PlaybackPositionTicks":9223372036854775807}',
            'progress preserves the int64 upper boundary');
        return source.progress({ itemId: 'film', positionTicks: '-9223372036854775808' }, fixture.host);
    }).then(() => {
        check(fixture.calls[fixture.calls.length - 1].options.body === '{"PlaybackPositionTicks":-9223372036854775808}',
            'signed int64 lower boundary is encoded exactly');
        const count = fixture.calls.length;
        return ['', '1.5', '1e3', ' 1', '+1', '01', '9223372036854775808', '-9223372036854775809',
            '0,"injected":true', null, 9007199254740992].reduce((pending, invalid) => pending.then(() =>
            fails(() => source.resolve({ itemId: 'film', positionTicks: invalid, unlimitedLocalNetwork: true }, fixture.host),
                'invalid_position')
                .then(() => fails(() => source.report({ event: 'start', itemId: 'film', positionTicks: invalid },
                    fixture.host), 'invalid_position'))
                .then(() => fails(() => source.progress({ itemId: 'film', positionTicks: invalid }, fixture.host),
                    'invalid_position'))), Promise.resolve()).then(() =>
            check(fixture.calls.length === count, 'invalid positions fail before any metadata, LAN, or playback HTTP'));
    }).then(() => {
        step = 'discovery addresses';
        const source = createSource({}, { device: device });
        const candidates = input => source.serverCandidates({ server: input }).servers.join('|');
        for (const name of ['nas', 'nas.local', 'nas.lan', 'nas.home', 'nas.internal', '100.64.0.5', '100.127.255.255'])
            check(normalizeServer(name) === 'http://' + name + ':8096', 'home names try the server port first');
        check(normalizeServer('100.128.0.1') === 'https://100.128.0.1', 'outside carrier NAT stays HTTPS first');
        for (const suffix of ['/web/index.html#!/home.html', '/web/#/home', '/web/', '/web/index.html', '?q=1', '#fragment'])
            check(normalizeServer('https://media.example/base' + suffix) === 'https://media.example/base',
                'browser addresses keep the server prefix');
        check(normalizeServer('fd00::5') === 'http://[fd00::5]:8096', 'bare IPv6 gets brackets');
        let rejected = false;
        try { candidates('https//media.example'); } catch (error) { rejected = error.message === 'invalid_server'; }
        check(rejected, 'a misspelled scheme is not a server');
        check(candidates('media.example/base/emby') === 'https://media.example/base|http://media.example:8096/base|http://media.example/base',
            'DNS fallback preserves the reverse-proxy path');
        check(candidates('media.example:9000/base') === 'https://media.example:9000/base|http://media.example:9000/base',
            'a supplied port is never substituted');
        check(candidates('192.168.1.2/base') === 'http://192.168.1.2:8096/base|https://192.168.1.2/base|http://192.168.1.2/base',
            'private literals try the native HTTP port first');
        check(candidates('localhost') === 'http://localhost:8096|https://localhost|http://localhost',
            'localhost follows the private-address order');
        check(candidates('https://media.example:9443/base') === 'https://media.example:9443/base',
            'explicit HTTPS cannot downgrade');
        check(candidates('http://media.example/base') === 'http://media.example/base',
            'explicit HTTP keeps its default port and path');
        return source.discover({}, { discover: () => Promise.resolve([
            { address: '192.168.1.3', text: JSON.stringify({ Id: 'ip', Address: 'https://10.0.0.2:9443/base/emby' }) },
            { address: '192.168.1.3', text: JSON.stringify({ Id: 'dns', Address: 'https://media.example:9443/base' }) },
            { address: 'fd00::3', text: JSON.stringify({ Id: 'ipv6', Address: 'http://[fd00::2]:8096/base' }) },
            { address: '192.168.1.3', text: JSON.stringify({ Id: 'unsafe', Address: 'https://name:password@server' }) }
        ]) }).then(result => {
            check(result.servers.find(s => s.id === 'ip').address === 'https://192.168.1.3:9443/base/emby',
                'UDP sender replaces a literal while preserving scheme, port and base path');
            check(result.servers.find(s => s.id === 'dns').address === 'https://media.example:9443/base',
                'UDP sender never replaces a DNS name');
            check(result.servers.find(s => s.id === 'ipv6').address === 'http://[fd00::3]:8096/base',
                'IPv6 UDP senders remain bracketed');
            check(!result.servers.some(s => s.id === 'unsafe'), 'unsafe announcements are not offered for origin approval');
        });
    });
}
