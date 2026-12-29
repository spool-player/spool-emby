// SPDX-License-Identifier: MPL-2.0
// Live TV against a scripted Emby: when it is offered, the lineup, guide
// windows, On Now, live playback and releasing the server's stream on stop.
import { createSource } from '../logic/provider.mjs';

let step = 'start';
const check = (value, message) => {
    if (!value)
        throw new Error('live tv contract: ' + step + ': ' + message);
};
const fails = (operation, code) => Promise.resolve().then(operation).then(() => check(false, 'expected ' + code),
    error => check(error.message === code, 'expected ' + code + ', got ' + error.message));
const respond = (value, status) => Promise.resolve({ status: status || 200,
    body: value === undefined ? '' : JSON.stringify(value) });
// The offer check chains two requests after createSource returns.
const settle = () => [1, 2, 3, 4, 5, 6, 7, 8].reduce(promise => promise.then(() => null), Promise.resolve());
// Qt's engine has no URLSearchParams.
function parameters(url) {
    const values = {};
    for (const pair of (url.split('?')[1] || '').split('&')) {
        const split = pair.indexOf('=');
        if (split > 0)
            values[decodeURIComponent(pair.slice(0, split))] = decodeURIComponent(pair.slice(split + 1));
    }
    return values;
}

const hour = 3600000;
const now = Date.now();
// Emby writes seven fractional digits.
const at = ms => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$10000Z');
const show = (id, channel, start, end, extra) => Object.assign({ Id: id, Type: 'Program', Name: id,
    ChannelId: channel, StartDate: at(start), EndDate: at(end) }, extra || {});

function emby(routes, capabilities) {
    const calls = [];
    const events = [];
    const host = {
        device: { id: 'device-1', name: 'TV' }, isLogEnabled: () => false, log: () => {},
        capabilities: capabilities || { reporting: true, liveTv: true },
        emit: (type, payload) => events.push([type, payload]),
        http: (url, options) => {
            const method = options.method || 'GET';
            const path = url.replace(/^https?:\/\/[^/]+\/emby/, '').split('?')[0];
            const call = { method: method, url: url, path: path, query: parameters(url),
                body: options.body ? JSON.parse(options.body) : undefined };
            calls.push(call);
            const route = routes[method + ' ' + path];
            if (route === undefined)
                return respond({}, 404);
            return typeof route === 'function' ? route(call) : respond(route);
        }
    };
    return { calls: calls, events: events, host: host };
}

const source = fixture => createSource({ server: 'https://media.example', userId: 'u', token: 't' }, fixture.host);
const offered = fixture => fixture.events.filter(([type]) => type === 'capabilitiesChanged');

function offering() {
    step = 'offer';
    const fixture = emby({ 'GET /Users/u': { Id: 'u', Policy: { EnableLiveTvAccess: true } },
        'GET /LiveTv/Channels': { Items: [], TotalRecordCount: 3 } });
    const tv = source(fixture);
    check(!tv.describe().capabilities.liveTv && tv.describe().capabilities.reporting,
        'Live TV is not offered before the server has been asked');
    // No tuner or no Emby Premiere (TotalRecordCount 0), no access, a failing
    // server, or an undeclared capability: nothing to show.
    const empty = emby({ 'GET /Users/u': { Id: 'u', Policy: {} },
        'GET /LiveTv/Channels': { Items: [], TotalRecordCount: 0 } });
    const denied = emby({ 'GET /Users/u': { Id: 'u', Policy: { EnableLiveTvAccess: false } },
        'GET /LiveTv/Channels': { Items: [{ Id: 'c' }], TotalRecordCount: 1 } });
    const failing = emby({ 'GET /Users/u': { Id: 'u', Policy: {} } });
    const undeclared = emby({ 'GET /Users/u': { Id: 'u', Policy: {} },
        'GET /LiveTv/Channels': { Items: [], TotalRecordCount: 4 } }, { reporting: true });
    [empty, denied, failing, undeclared].forEach(source);
    return settle().then(() => {
        const offer = offered(fixture);
        check(offer.length === 1 && offer[0][1].capabilities.liveTv === true
            && offer[0][1].capabilities.reporting === true,
            'a user with channels is offered Live TV alongside every other capability');
        check(tv.describe().capabilities.liveTv === true, 'describe agrees with the offer');
        for (const nothing of [empty, denied, failing, undeclared])
            check(offered(nothing).length === 0, 'no channels, no access, a failed check or no declaration offers nothing');
        check(failing.calls.some(call => call.path === '/LiveTv/Channels'), 'the failing server was actually asked');
        check(!denied.calls.some(call => call.path === '/LiveTv/Channels'),
            'a user without Live TV access never asks for channels');
        check(!undeclared.calls.some(call => call.path.indexOf('/LiveTv') === 0 || call.path === '/Users/u'),
            'an undeclared capability is never checked');
    });
}

function recovery(status) {
    let lineup = null, failure = 503;
    const fixture = emby({ 'GET /Users/u': { Id: 'u', Policy: {} },
        'GET /LiveTv/Channels': () => lineup ? respond(lineup) : respond({}, failure) });
    const waits = [];
    let wake;
    const socket = { send: () => {}, close: () => {} };
    fixture.host.socket = () => socket;
    fixture.host.delay = ms => new Promise(resolve => {
        if (ms < 30000) {
            waits.push(ms);
            wake = resolve;
        }
    });
    const tv = source(fixture);
    return settle().then(() => {
        check(waits.length === 1 && waits[0] > 0, 'first probe failure schedules a retry');
        wake();
        return settle();
    }).then(() => {
        check(waits.length === 2 && waits[1] > waits[0], 'successive failures back off');
        lineup = { Items: [{ Id: 'one' }] };
        wake();
        return settle();
    }).then(() => {
        check(tv.describe().capabilities.liveTv, 'initial failure recovers without a socket event');
        lineup = null;
        failure = status;
        socket.onopen();
        return settle();
    }).then(() => {
        if ([403, 404, 410].includes(status)) {
            check(!tv.describe().capabilities.liveTv && waits.length === 2, 'withdraw without retry on HTTP ' + status);
            return;
        }
        check(tv.describe().capabilities.liveTv && offered(fixture).length === 1, 'transient failure keeps the offer');
        lineup = { Items: [] };
        wake();
        return settle();
    }).then(() => check(!tv.describe().capabilities.liveTv && offered(fixture).length === 2,
        'unavailable channels withdraw the offer'));
}

function lineup() {
    step = 'lineup';
    const fixture = emby({
        'GET /LiveTv/Channels': call => respond({ TotalRecordCount: 2, Items: call.query.StartIndex === '0' ? [
            { Id: 'one', Type: 'TvChannel', Name: 'One', ChannelNumber: '7.1', ChannelType: 'TV',
                ImageTags: { Primary: 'logo' }, UserData: { IsFavorite: true },
                CurrentProgram: show('news', 'one', now - hour, now + hour, { IsLive: true, IsNews: true }) },
            { Id: 'radio', Type: 'TvChannel', Name: 'Radio', Number: '900', ChannelType: 'Radio' }] : [] })
    }, { liveTv: true });
    const tv = source(fixture);
    return tv.channels({ limit: 50, favoritesOnly: true, favoritesFirst: true, sort: 'name' }, fixture.host)
        .then(result => {
            const call = fixture.calls.find(c => c.path === '/LiveTv/Channels' && c.query.StartIndex === '0'
                && c.query.Limit === '50');
            check(call && call.query.UserId === 'u' && call.query.IsFavorite === 'true'
                && call.query.EnableFavoriteSorting === 'true' && call.query.SortBy === 'SortName'
                && call.query.AddCurrentProgram === 'true', 'filters, sorting and the airing programme are asked for');
            check(result.seekable === true && result.total === 2 && result.exhausted, 'the lineup is positional');
            const [one, radio] = result.items;
            check(one.type === 'TvChannel' && one.channelNumber === '7.1' && one.favorite && one.posterTag === 'logo',
                'channel number, favourite and logo map');
            check(one.airing && one.airing.id === 'news' && one.airing.channelId === 'one'
                && one.airing.startMs === now - hour && one.airing.endMs === now + hour
                && one.airing.flags.join(',') === 'live,news', 'the airing programme is a guide cell');
            check(radio.radio === true && radio.channelNumber === '900' && !radio.airing,
                'radio stations and the Number fallback map');
            return tv.channels({ limit: 10, offset: 1 }, fixture.host);
        }).then(() => {
            const call = fixture.calls.filter(c => c.path === '/LiveTv/Channels').pop();
            check(call.query.StartIndex === '1' && !('IsFavorite' in call.query) && !('SortBy' in call.query),
                'any row can be asked for, in the server\'s own channel order');
            return fails(() => tv.channels({ limit: 10, cursor: 'x' }, fixture.host), 'invalid_cursor');
        });
}

function guideWindows() {
    step = 'guide';
    const start = Math.floor(now / hour) * hour;
    const end = start + 6 * hour;
    let pages = 0;
    const fixture = emby({
        'GET /LiveTv/Programs': call => {
            pages++;
            if (call.query.StartIndex === '0')
                return respond({ Items: Array.from({ length: 2000 }, (_, index) =>
                    show('p' + index, index % 2 ? 'b' : 'a', start + (index < 20 ? 0 : index * 1000), start + index * 1000 + 1000)) });
            return respond({ Items: [
                show('late', 'b', end - hour, end + hour, { IsPremiere: true, EpisodeTitle: 'Pilot',
                    ParentIndexNumber: 1, IndexNumber: 2, ImageTags: { Primary: 'thumb' } }),
                show('ended', 'a', start - hour, start),
                show('after', 'a', end, end + hour),
                show('instant', 'a', start + hour, start + hour),
                show('elsewhere', 'z', start, start + hour),
                { Id: 'broken', Type: 'Program', ChannelId: 'a', StartDate: 'never' }] });
        }
    }, { liveTv: true });
    const tv = source(fixture);
    return tv.guide({ channelIds: ['a', 'b', 'a'], startMs: start, endMs: end }, fixture.host).then(result => {
        const asks = fixture.calls.filter(call => call.path === '/LiveTv/Programs');
        const first = asks[0].query;
        check(first.ChannelIds === 'a,b' && first.UserId === 'u' && Date.parse(first.MinEndDate) === start
            && Date.parse(first.MaxStartDate) === end && first.SortBy === 'StartDate'
            && first.EnableTotalRecordCount === 'false', 'one request names the channels and the window');
        check(pages === 2 && asks[1].query.StartIndex === '2000', 'a full page is followed by the next');
        const ids = result.programmes.map(cell => cell.id);
        check(ids.slice(0, 10).join() === 'p0,p10,p12,p14,p16,p18,p2,p4,p6,p8', 'break guide ties by programme id');
        check(ids.length === 2001 && ['ended', 'after', 'instant', 'elsewhere', 'broken'].every(id => ids.indexOf(id) < 0),
            'only programmes overlapping the half-open window on asked-for channels remain');
        const late = result.programmes.find(cell => cell.id === 'late');
        check(late.episodeTitle === 'Pilot' && late.season === 1 && late.episode === 2 && late.thumbTag === 'thumb'
            && late.flags.join(',') === 'premiere' && late.endMs === end + hour, 'cells carry episode and flags');
        check(result.programmes.every((cell, index, all) => !index || all[index - 1].startMs <= cell.startMs),
            'cells come in start order');
        const too = Array.from({ length: 101 }, (_, index) => 'c' + index);
        return fails(() => tv.guide({ channelIds: too, startMs: start, endMs: end }, fixture.host), 'invalid_channels')
            .then(() => fails(() => tv.guide({ channelIds: ['a'], startMs: start, endMs: start + 25 * hour },
                fixture.host), 'invalid_window'))
            .then(() => fails(() => tv.guide({ channelIds: ['a'], startMs: end, endMs: start }, fixture.host),
                'invalid_window'))
            .then(() => fails(() => tv.guide({ channelIds: [], startMs: start, endMs: end }, fixture.host),
                'invalid_channels'))
            // A comma would split one channel into two in the query.
            .then(() => fails(() => tv.guide({ channelIds: ['a,z'], startMs: start, endMs: end }, fixture.host),
                'invalid_channels'))
            .then(() => check(pages === 2, 'invalid windows never reach the server'));
    });
}

function onNowAndRange() {
    step = 'on now';
    const fixture = emby({
        'GET /LiveTv/Programs/Recommended': { Items: [
            show('airing', 'one', now - hour, now + hour, { ChannelName: 'One', ImageTags: { Thumb: 't' } }),
            show('over', 'one', now - 2 * hour, now - 1000)] },
        'GET /LiveTv/GuideInfo': { StartDate: at(now - hour), EndDate: at(now + 14 * 24 * hour) }
    }, { liveTv: true });
    const tv = source(fixture);
    return tv.onNow({ limit: 10 }, fixture.host).then(result => {
        const call = fixture.calls.find(c => c.path === '/LiveTv/Programs/Recommended');
        check(call.query.IsAiring === 'true' && call.query.Fields.split(',').indexOf('ChannelInfo') >= 0,
            'On Now asks for airing programmes with their channel');
        check(result.items.length === 1 && result.exhausted, 'a programme that already ended is dropped');
        const row = result.items[0];
        check(row.type === 'TvProgram' && row.channelId === 'one' && row.channelName === 'One'
            && row.startMs === now - hour && row.endMs === now + hour && row.thumbTag === 't',
            'a programme is a TvProgram with its channel and window');
        return tv.guideRange({}, fixture.host);
    }).then(range => check(range.startMs === now - hour && range.endMs === now + 14 * 24 * hour,
        'the guide span maps'));
}

function retryCleanup(failing) {
    let stopped = 0, closed = 0, ended = 0;
    const info = { PlaySessionId: 'play', MediaSources: [{ Id: 'src', IsInfiniteStream: true,
        LiveStreamId: 'stream', RequiresClosing: true, TranscodingUrl: '/Videos/one/master.m3u8?VideoCodec=h264',
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] }] };
    const attempt = (step, count) => respond({}, failing === step && count === 1 ? 500 : 200);
    const f = emby({ 'POST /Items/one/PlaybackInfo': info,
        'POST /Sessions/Playing/Stopped': () => attempt('report', ++stopped),
        'POST /LiveStreams/Close': () => attempt('tuner', ++closed),
        'DELETE /Videos/ActiveEncodings': () => attempt('encoding', ++ended) });
    const tv = source(f);
    return tv.resolve({ itemId: 'one', itemType: 'TvChannel', positionTicks: '0' }, f.host).then(play => {
        const stop = () => tv.report({ itemId: 'one', event: 'stop', playSessionId: play.playSessionId,
            variantId: play.variantId, playMethod: play.playMethod, positionTicks: '0' }, f.host);
        return fails(stop, 'http_500').then(stop);
    }).then(() => check(stopped === (failing === 'report' ? 2 : 1) && closed === (failing === 'tuner' ? 2 : 1)
        && ended === (failing === 'encoding' ? 2 : 1), 'retry only the failed ' + failing));
}

function unusedTuners() {
    const opened = { Id: 'src', IsInfiniteStream: true, LiveStreamId: 'keep', RequiresClosing: true,
        Container: 'ts', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] };
    const unused = { Id: 'other', RequiresClosing: true, LiveStreamId: 'unused' };
    const info = { PlaySessionId: 'play', MediaSources: [opened, unused, unused] };
    let attempts = 0;
    const f = emby({ 'POST /Items/one/PlaybackInfo': info,
        'POST /LiveStreams/Close': () => respond({}, ++attempts === 1 ? 500 : 200) });
    const tv = source(f);
    const resolve = () => tv.resolve({ itemId: 'one', itemType: 'TvChannel', positionTicks: '0' }, f.host);
    const closed = () => f.calls.filter(call => call.path === '/LiveStreams/Close')
        .map(call => /LiveStreamId=([^&]+)/.exec(call.url)[1]).join();
    return resolve().then(() => {
        check(closed() === 'unused,unused', 'retry the one unselected tuner once');
        info.PlaySessionId = 'failed';
        info.MediaSources = [unused, Object.assign({}, opened, { SupportsDirectPlay: false })];
        return fails(resolve, 'selected_variant_unplayable');
    }).then(() => {
        check(closed() === 'unused,unused,unused', 'release every unused tuner on rejection except active IDs');
        delete info.PlaySessionId;
        info.MediaSources = [Object.assign({}, opened, { LiveStreamId: 'orphan' })];
        return fails(resolve, 'playback_unavailable');
    }).then(() => check(closed() === 'unused,unused,unused,orphan', 'never return a tuner that cannot be stopped'));
}

function livePlayback() {
    step = 'live playback';
    const reports = [];
    let stopStatus = 200;
    const live = (channel, extra) => Object.assign({ Id: 'source-' + channel, Protocol: 'Http', Container: 'ts',
        IsInfiniteStream: true, RequiresOpening: true, RequiresClosing: true, LiveStreamId: 'stream-' + channel,
        SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: true,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264', Height: 180 }, { Type: 'Audio', Index: 1, Codec: 'aac' }]
    }, extra || {});
    const fixture = emby({
        'POST /Items/one/PlaybackInfo': { PlaySessionId: 'play-one', MediaSources: [live('one')] },
        'POST /Items/two/PlaybackInfo': { PlaySessionId: 'play-two', MediaSources: [live('two', {
            SupportsDirectPlay: false, SupportsDirectStream: false, RequiresClosing: false,
            TranscodingUrl: '/videos/two/master.m3u8?LiveStreamId=stream-two&VideoCodec=h264' })] },
        'POST /Items/film/PlaybackInfo': { PlaySessionId: 'play-film', MediaSources: [{ Id: 'film', Container: 'mkv',
            SupportsDirectPlay: true, RunTimeTicks: 100, MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] }] },
        'POST /Items/three/PlaybackInfo': { PlaySessionId: 'play-three', MediaSources: [live('three', {
            IsInfiniteStream: false })] },
        'POST /Items/plugin/PlaybackInfo': { PlaySessionId: 'play-plugin', MediaSources: [{ Id: 'plugin',
            Container: 'mkv', RequiresOpening: true, LiveStreamId: 'stream-plugin', SupportsDirectPlay: true,
            RunTimeTicks: 200, Chapters: [{ Name: 'Intro', MarkerType: 'IntroStart', StartPositionTicks: 0 },
                { Name: 'Intro end', MarkerType: 'IntroEnd', StartPositionTicks: 50 }],
            MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] }] },
        'GET /Items/three/ThumbnailSet': { Thumbnails: [] },
        'POST /Sessions/Playing': call => { reports.push(call.body); return respond(); },
        'POST /Sessions/Playing/Progress': call => { reports.push(call.body); return respond(); },
        'POST /Sessions/Playing/Stopped': call => { reports.push(call.body); return respond({}, stopStatus); },
        'POST /LiveStreams/Close': {},
        'DELETE /Videos/ActiveEncodings': {}
    }, { reporting: true, liveTv: true, trickplay: true, segments: true });
    const tv = source(fixture);
    const context = { maxBitrate: 0, maxHeight: 0, preferredMaxBitrate: 0, preferredMaxHeight: 0, preferRemux: false,
        unlimitedLocalNetwork: false, videoCodecs: [], restrictVideoCodecs: false, measuredBitrate: 0,
        parallelRequests: 1, videoPreviews: true, positionTicks: '0', forceTranscode: false };
    const report = (event, itemId, resolved) => tv.report({ event: event, itemId: itemId, variantId: resolved.variantId,
        playSessionId: resolved.playSessionId, playMethod: resolved.playMethod, positionTicks: '50000000', rate: 1,
        audioStreamIndex: 1, subtitleStreamIndex: -1 }, fixture.host);
    const closes = () => fixture.calls.filter(call => call.path === '/LiveStreams/Close');
    let first;
    return tv.resolve(Object.assign({ itemId: 'one', itemType: 'TvChannel' }, context), fixture.host).then(resolved => {
        first = resolved;
        const info = fixture.calls.find(call => call.path === '/Items/one/PlaybackInfo').body;
        check(info.AutoOpenLiveStream === true, 'the server opens the stream as part of PlaybackInfo');
        check(resolved.live === true && resolved.playMethod === 'DirectPlay' && /LiveStreamId=stream-one/.test(resolved.url),
            'a channel resolves to its opened live stream');
        check(!resolved.trickplay && resolved.segments.length === 0 && !resolved.source && !resolved.delivery,
            'an unending stream has no previews, markers or sizes');
        check(!fixture.calls.some(call => call.path === '/Items/one/ThumbnailSet'), 'a channel has no previews to ask for');
        return report('start', 'one', resolved).then(() => report('progress', 'one', resolved))
            .then(() => report('stop', 'one', resolved));
    }).then(() => {
        check(reports.length === 3 && reports.every(body => body.LiveStreamId === 'stream-one' && body.CanSeek === false),
            'every report names the live stream and says it cannot seek');
        check(closes().length === 1 && closes()[0].query.LiveStreamId === 'stream-one', 'stop closes the stream');
        check(!fixture.calls.some(call => call.path === '/Videos/ActiveEncodings'), 'direct play has no encode to end');
        return report('stop', 'one', first);
    }).then(() => {
        check(closes().length === 1, 'a stream is closed once');
        return tv.resolve(Object.assign({ itemId: 'two' }, context), fixture.host);
    }).then(resolved => {
        check(resolved.live === true && resolved.playMethod === 'Transcode', 'an unending transcoded stream is live too');
        stopStatus = 500;
        return fails(() => report('stop', 'two', resolved), 'http_500');
    }).then(() => {
        const ended = fixture.calls.filter(call => call.path === '/Videos/ActiveEncodings');
        check(ended.length === 1 && ended[0].query.PlaySessionId === 'play-two',
            'a failed stop report still ends the live transcode');
        check(closes().length === 1, 'a stream the server does not need closed is left alone');
        stopStatus = 200;
        return tv.resolve(Object.assign({ itemId: 'film' }, context), fixture.host);
    }).then(film => {
        check(!film.live && film.source && film.source.runtimeTicks === 100, 'video on demand is unchanged');
        const before = fixture.calls.length;
        return report('stop', 'film', film).then(() => {
            const stopped = reports[reports.length - 1];
            check(stopped.CanSeek === true && stopped.LiveStreamId === undefined, 'VOD reports are unchanged');
            check(fixture.calls.length === before + 1, 'stopping VOD closes nothing');
        });
    }).then(() => tv.resolve(Object.assign({ itemId: 'three', itemType: 'TvChannel' }, context), fixture.host))
        .then(three => {
            check(three.live === true, 'a channel is live whatever its source says');
            return tv.resolve(Object.assign({ itemId: 'plugin' }, context), fixture.host);
        }).then(plugin => {
            check(!plugin.live && plugin.source && plugin.source.runtimeTicks === 200 && plugin.segments.length === 1,
                'a video the server opened on request is not live: it keeps its length, markers and resume');
            const before = closes().length;
            return report('stop', 'plugin', plugin).then(() => check(closes().length === before,
                'stopping it leaves the server to close its own stream'));
        });
}

export function liveTvContracts() {
    return offering().then(() => [503, 401, 403, 404, 410].reduce((pending, code) =>
        pending.then(() => recovery(code)), Promise.resolve())).then(lineup).then(guideWindows).then(onNowAndRange)
        .then(() => retryCleanup('tuner')).then(() => retryCleanup('encoding')).then(() => retryCleanup('report'))
        .then(unusedTuners).then(livePlayback);
}
