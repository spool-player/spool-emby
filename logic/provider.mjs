// SPDX-License-Identifier: MPL-2.0
// Emby for Spool: one source per signed-in user.

import { collectionTypes, container, detailFields, fields, item as mapItem, mediaSources, page as mapPage, rows,
    segments, stream, ticks, time, tracks, trickplay, videoStreams } from './items.mjs';
import { canCopySource, deviceProfile, maxBitrate } from './profile.mjs';
import { connect, remoteCommands } from './events.mjs';
import { tickInteger, wireJson } from './wire.mjs';
import { createCatalogue } from './catalogue.mjs';
import { createSettings } from './settings.mjs';
import { createShuffle } from './shuffle.mjs';
import { createRemote } from './remote.mjs';
import { createConnect } from './connect.mjs';
import { createDownloads } from './downloads.mjs';
import { createLiveTv } from './livetv.mjs';
import { array, http, id, itemId, object, records, text } from './dto.mjs';
import { mediaUrl, validPath } from './urls.mjs';

// sdk BrowseFilters keys this server takes as they are (its query names are
// case-insensitive); lists of names are joined with |, the rest with commas.
const browseFilters = ['filters', 'genres', 'officialRatings', 'tags', 'years', 'studioIds', 'seriesStatus',
    'videoTypes', 'includeItemTypes', 'isHd', 'is4K', 'is3D', 'hasSubtitles', 'hasTrailer', 'hasSpecialFeature',
    'hasThemeSong', 'hasThemeVideo', 'isMissing', 'isUnaired'];
const pipeLists = ['genres', 'officialRatings', 'tags', 'studioIds'];
const repeatModes = ['RepeatNone', 'RepeatAll', 'RepeatOne'];

// PlaybackInfo is the authority for the selected edition, not catalogue details.
function playbackMetadata(media, direct) {
    const integer = (value, max) => typeof value === 'number' && Number.isInteger(value)
        && value > 0 && value <= max ? value : undefined;
    const positive = value => {
        const decimal = ticks(value);
        return decimal && decimal !== '0' ? typeof value === 'number' ? value : decimal : undefined;
    };
    const video = videoStreams(media.MediaStreams)[0] || {};
    const bitrate = integer(media.Bitrate, 1e12);
    const width = integer(video.Width, 2147483647);
    const height = integer(video.Height, 2147483647);
    const sizeBytes = positive(media.Size);
    const runtimeTicks = positive(media.RunTimeTicks);
    const source = bitrate !== undefined || width !== undefined || height !== undefined
        || sizeBytes !== undefined || runtimeTicks !== undefined
        ? { bitrate: bitrate === undefined ? 0 : bitrate, width: width === undefined ? 0 : width,
            height: height === undefined ? 0 : height, sizeBytes: sizeBytes, runtimeTicks: runtimeTicks } : undefined;
    // Negotiated URLs and quality ceilings do not describe actual output bytes.
    const delivery = direct && (bitrate !== undefined || sizeBytes !== undefined || runtimeTicks !== undefined)
        ? { bitrate: bitrate, sizeBytes: sizeBytes, runtimeTicks: runtimeTicks } : undefined;
    return { source: source, delivery: delivery };
}

function quoted(value) {
    return String(value || '').replace(/["\\\u0000-\u001f\u007f]/g, '');
}

function query(values) {
    return Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '')
        .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&');
}

function segment(value) {
    if (typeof value !== 'string' || !itemId(value))
        throw new Error('missing_id');
    return encodeURIComponent(value);
}

function start(args) {
    // A seekable listing may be asked for any row instead of continued.
    if (args.offset !== undefined && args.offset !== null && !args.cursor) {
        if (!Number.isSafeInteger(args.offset) || args.offset < 0)
            throw new Error('invalid_cursor');
        return args.offset;
    }
    const cursor = args.cursor ? String(args.cursor) : '0';
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
        throw new Error('invalid_cursor');
    return Number(cursor);
}

function serverParts(input) {
    let address = text(input).trim().split(/[?#]/, 1)[0].replace(/\/+$/, '');
    if (/^https?\/\//i.test(address))
        throw new Error('invalid_server');
    address = address.replace(/^((?:https?:\/\/)?[^/]+.*?)\/web(?:\/index\.html)?$/i, '$1').replace(/\/emby$/i, '');
    if (/^[0-9a-f]*:[0-9a-f]*:[0-9a-f:]*$/i.test(address))
        address = '[' + address + ']';
    const explicit = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
    const parts = /^(https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9_][a-z0-9_.-]*)(:\d+)?(\/[^?#\\\s]*)?$/i
        .exec(explicit ? address : 'https://' + address);
    if (!parts || (parts[3] && (Number(parts[3].slice(1)) < 1 || Number(parts[3].slice(1)) > 65535))
        || !validPath(parts[4] || '') || (parts[2][0] === '[' && !literalAddress(parts[2]))
        || (/^[\d.]+$/.test(parts[2]) && !literalAddress(parts[2])))
        throw new Error('invalid_server');
    return { explicit: explicit, scheme: parts[1].toLowerCase(), host: parts[2], port: parts[3] ? ':' + Number(parts[3].slice(1)) : '',
        path: parts[4] || '' };
}

function literalAddress(host) {
    if (/^\[[0-9a-f:]+\]$/i.test(host)) {
        const halves = host.slice(1, -1).split('::');
        const groups = halves.reduce((all, half) => half ? all.concat(half.split(':')) : all, []);
        return groups.every(group => /^[0-9a-f]{1,4}$/i.test(group))
            && (halves.length === 2 ? groups.length < 8 : halves.length === 1 && groups.length === 8);
    }
    return /^(?:\d+\.){3}\d+$/.test(host) && host.split('.').every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function serverCandidates(input) {
    const parts = serverParts(input);
    const address = (scheme, port) => scheme + '://' + parts.host + port + parts.path;
    // A supplied scheme is a promise, not permission to downgrade HTTPS or
    // substitute a conventional server port for the protocol's default.
    if (parts.explicit)
        return [address(parts.scheme, parts.port)];
    const host = parts.host.toLowerCase();
    const ipv4 = host.split('.').map(Number);
    const name = host.replace(/\.$/, '');
    const local = (!name.includes('.') && !name.includes(':')) || /\.(localhost|local|lan|home|internal)$/.test(name)
        || host === '[::1]' || /^\[f[cd]/.test(host) || /^\[fe[89ab]/.test(host)
        || (literalAddress(host) && (ipv4[0] === 10 || ipv4[0] === 127
            || (ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127)
            || (ipv4[0] === 192 && ipv4[1] === 168) || (ipv4[0] === 172 && ipv4[1] >= 16 && ipv4[1] <= 31)
            || (ipv4[0] === 169 && ipv4[1] === 254)));
    const https = address('https', parts.port);
    const http = address('http', parts.port || ':8096');
    return Array.from(new Set((local ? [http, https] : [https, http]).concat(address('http', parts.port))));
}

export function normalizeServer(input) {
    return serverCandidates(input)[0];
}

function discoveredAddress(address, sender) {
    // Validate before presenting an address for origin approval. Replace only
    // literal hosts: a DNS name may deliberately name a reverse proxy.
    serverParts(address);
    const parts = /^(https?:\/\/)(\[[0-9a-f:]+\]|[^/:]+)(:\d+)?(\/.*)?$/i.exec(address);
    const senderHost = String(sender || '').indexOf(':') >= 0 ? '[' + sender + ']' : String(sender || '');
    if (!parts || !literalAddress(parts[2]) || !literalAddress(senderHost))
        return address;
    return parts[1] + senderHost + (parts[3] || '') + (parts[4] || '');
}

export function createSource(configuration, sourceHost) {
    const server = configuration.server ? normalizeServer(configuration.server) : '';
    const device = sourceHost.device || {};
    const token = configuration.token || '';
    const userId = configuration.userId || '';
    const sessions = new Map();
    const endedEncodings = new Set();
    const progressEvents = {
        tick: 'TimeUpdate', pause: 'Pause', unpause: 'Unpause', seek: 'TimeUpdate',
        volume: 'VolumeChange', rate: 'PlaybackRateChange', quality: 'QualityChange',
        buffering: 'TimeUpdate', background: 'TimeUpdate', queue: 'StateChange'
    };
    let lastTracks = null;
    function progressEventName(args) {
        if (args.event === 'start' && args.transition === 'restart')
            return 'QualityChange';
        if (args.event !== 'progress' || args.reason === undefined)
            return undefined;
        if (args.reason === 'track') {
            const same = lastTracks && lastTracks.sessionId === args.playSessionId;
            return same && lastTracks.subtitle !== args.subtitleStreamIndex && lastTracks.audio === args.audioStreamIndex
                ? 'SubtitleTrackChange' : 'AudioTrackChange';
        }
        return Object.prototype.hasOwnProperty.call(progressEvents, args.reason) ? progressEvents[args.reason] : 'TimeUpdate';
    }
    const declared = ["search", "searchItemTypes", "browserDownload", "userState", "reporting", "segments", "streamQuality", "trickplay", "discovery", "remoteControl", "downloads", "downloadTranscode", "artworkOwners", "speedTest", "lanProbe", "suggestions", "itemActions", "collectionEditing", "playbackQueueReporting", "playbackPreferences", "settingsStorage", "remoteTargets", "liveTv"];
    const capabilities = {};
    for (const id of declared) {
        if (sourceHost.capabilities && sourceHost.capabilities[id] === true)
            capabilities[id] = true;
    }
    Object.freeze(capabilities);
    const features = Object.freeze({ artworkOwners: capabilities['artworkOwners'] === true });
    const item = raw => mapItem(raw, features);
    const page = (result, first, limit) => mapPage(result, first, limit, features);
    let lanSeen = new Set();
    const userPath = path => '/Users/' + segment(userId) + path;

    const catalogue = createCatalogue({ request, list, userPath, segment, capabilities, userId, emby: true });
    const settings = createSettings({ request, userPath, capabilities, userId, emby: true });
    const remote = createRemote({ request, item, userPath, userId, device, capabilities, server, sourceHost, emby: true,
        trickplay, previewHeaders: () => ({ 'X-Emby-Token': token }), emit: sourceHost.emit });
    const connectLogin = createConnect(device, normalizeServer, headers, info);
    const streamUrl = value => mediaUrl(server, value);
    const downloads = createDownloads({ request, userPath, segment, query, streamUrl, server, token, device, userId });
    // The server counts accepted starts. A dated mark would count the same play again.
    const countedStarts = new Set();
    const liveTv = createLiveTv({ request, list, page, userPath, userId });

    // Live TV is offered once the server shows this user a channel, and
    // checked again whenever the user's policy changes.
    let liveOffered = false;
    function offers() {
        const current = Object.assign({}, capabilities);
        delete current.liveTv;
        if (liveOffered)
            current.liveTv = true;
        return current;
    }
    let liveCheck = 0;
    function refreshLiveTv() {
        if (capabilities['liveTv'] !== true || !server || !token || !userId)
            return;
        const check = ++liveCheck;
        function probe(wait) {
            if (check !== liveCheck)
                return;
            liveTv.available(sourceHost).then(available => {
                if (check !== liveCheck || available === liveOffered)
                    return;
                liveOffered = available;
                sourceHost.emit('capabilitiesChanged', { capabilities: offers() });
            }, () => {
                if (check === liveCheck && wait <= 16000 && sourceHost.delay)
                    sourceHost.delay(wait).then(() => probe(wait * 2), () => {});
            });
        }
        probe(2000);
    }

    function headers(withToken) {
        const result = {
            'X-Emby-Authorization': 'MediaBrowser Client="Spool", Device="' + quoted(device.name || 'Spool')
                + '", DeviceId="' + quoted(device.id || 'spool') + '", Version="' + quoted(device.version || '0') + '"',
            'Content-Type': 'application/json', Accept: 'application/json'
        };
        if (withToken && token)
            result['X-Emby-Token'] = token;
        return result;
    }

    // Every API path lives under /emby. `base` lets sign-in talk to a server
    // before the account exists.
    function request(host, method, path, parameters, body, base, clock) {
        const suffix = query(parameters || {});
        const send = () => http(host, (base || server) + '/emby' + path + (suffix ? '?' + suffix : ''), {
            method: method, headers: headers(!base), body: body === undefined ? '' : wireJson(body)
        });
        const read = response => {
            if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599)
                throw new Error('network_error');
            if (clock) {
                clock.now = time(response.headers && response.headers.date);
                clock.receivedAt = response.receivedAt;
            }
            if (response.status < 200 || response.status >= 300) {
                if (response.status === 401 || response.status === 403)
                    catalogue.invalidate();
                host.log('warn', 'Emby API request failed', { status: response.status, method: method });
                const error = new Error('http_' + response.status);
                if (response.location && [301, 302, 307, 308].includes(response.status))
                    error.redirect = response.location;
                throw error;
            }
            try {
                const result = response.body ? JSON.parse(response.body) : null;
                if (result === null)
                    return {};
                if (object(result) || Array.isArray(result))
                    return result;
            } catch (error) {} // Native and JS parse diagnostics can contain server-controlled text.
            throw new Error('invalid_response');
        };
        // When a player drops its stream, Emby can cancel the query of another request and answer that one 500.
        return send().then(response => method === 'GET' && response && response.status === 500 ? send().then(read) : read(response));
    }

    function list(host, path, args, parameters, positional = false) {
        const first = start(args);
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit : 72, 1), parameters && parameters.SearchTerm !== undefined ? 301 : 100);
        const values = Object.assign({ UserId: userId, Fields: fields, EnableImageTypes: 'Primary,Backdrop,Logo,Thumb',
            ImageTypeLimit: 1, EnableUserData: true }, parameters || {}, { StartIndex: first, Limit: limit });
        return request(host, 'GET', path, values).then(result => {
            const mapped = page(result, first, limit);
            if (positional)
                mapped.seekable = Array.isArray(result.Items) && mapped.total !== null && mapped.items.length === rows(result).length
                    && mapped.items.length === Math.min(limit, Math.max(0, mapped.total - first));
            return mapped;
        });
    }

    const shuffle = createShuffle((start, limit, parameters) => request(sourceHost, 'GET', userPath('/Items'),
        Object.assign({ UserId: userId }, parameters, { SortBy: 'SortName', SortOrder: 'Ascending', Fields: '',
            EnableImages: false, EnableUserData: false, EnableTotalRecordCount: true, StartIndex: start, Limit: limit })));

    function shuffledItems(host, args, parameters) {
        return shuffle(args, parameters).then(part => {
            const found = part.ids.length ? list(host, userPath('/Items'), { limit: part.ids.length }, { Ids: part.ids.join(',') })
                : Promise.resolve({ items: [] });
            return found.then(page => {
                const rows = new Map(page.items.map(row => [row.id, row]));
                const items = part.ids.map(key => rows.get(key)).filter(Boolean);
                // Spool may ask for any row only of the order it named.
                return { items: items, total: part.total, cursor: part.cursor, exhausted: part.cursor === null,
                    seed: args.seed, seekable: Boolean(args.seed) && items.length === part.ids.length };
            });
        });
    }

    // An artist may exist only in song tags. Walk albums first, then
    // tracks, with a separate server offset for each query.
    function artistItems(host, args) {
        function songs(cursor) {
            return list(host, userPath('/Items'), { limit: args.limit, cursor: cursor },
                { Recursive: true, ArtistIds: args.parentId, IncludeItemTypes: 'Audio',
                    SortBy: 'Album,ParentIndexNumber,IndexNumber,SortName' }).then(page => {
                page.total = null;
                if (!page.exhausted)
                    page.cursor = 'songs:' + page.cursor;
                return page;
            });
        }
        if (typeof args.cursor === 'string' && args.cursor.startsWith('songs:'))
            return songs(args.cursor.slice(6));
        return list(host, userPath('/Items'), args,
            { Recursive: true, ArtistIds: args.parentId, IncludeItemTypes: 'MusicAlbum', SortBy: 'SortName' }).then(page => {
            if (page.exhausted && !page.items.length)
                return songs('0');
            return { items: page.items, total: null, cursor: page.exhausted ? 'songs:0' : page.cursor, exhausted: false };
        });
    }

    function info(host, base) {
        return request(host, 'GET', '/System/Info/Public', {}, undefined, base).then(result => {
            // Jellyfin still answers under /emby; it has its own provider.
            if (!id(result.Id) || /jellyfin/i.test(text(result.ProductName)))
                throw new Error('not_emby');
            return result;
        });
    }

    function playSource(args, playback, source, raw, local) {
        const media = records(source.MediaStreams);
        const videos = videoStreams(media);
        const audio = videos.length === 0 && Boolean((raw && (raw.MediaType === 'Audio' || raw.Type === 'Audio' || raw.Type === 'AudioBook'))
            || (media.some(s => s.Type === 'Audio') && (!raw || raw.MediaType !== 'Video')));
        const copy = !args.forceTranscode && canCopySource(source, args, local, audio);
        if (copy && source.SupportsDirectPlay === true) {
            return { url: server + '/emby/' + (audio ? 'Audio/' : 'Videos/') + segment(args.itemId) + '/stream?'
                + query({ static: true, MediaSourceId: id(source.Id), DeviceId: device.id,
                    PlaySessionId: id(playback.PlaySessionId), LiveStreamId: id(source.LiveStreamId) }), playMethod: 'DirectPlay' };
        }
        const remux = copy && source.SupportsDirectStream === true && text(source.DirectStreamUrl);
        const transcode = text(source.TranscodingUrl);
        const urls = args.preferRemux ? [[remux, true], [transcode, false]] : [[transcode, false], [remux, true]];
        let problem;
        for (const [value, direct] of urls) {
            if (!value)
                continue;
            try {
                const media = streamUrl(value);
                const copying = direct || media.parameters.some(([name, code]) => name.toLowerCase() === 'videocodec'
                    && code.toLowerCase().split(',').some(part => part.trim() === 'copy'));
                if (copying ? !copy : source.SupportsTranscoding === false)
                    continue;
                return { url: media.url, playMethod: copying ? 'DirectStream' : 'Transcode', parameters: media.parameters };
            } catch (error) { problem = error; }
        }
        // A SupportsDirectStream flag alone never authorizes a static fallback.
        throw problem || new Error('selected_variant_unplayable');
    }

    function closePlayback(host, sessionId, fallback, reportFailed) {
        const session = sessions.get(sessionId);
        const cleanup = [];
        if (sessionId && (session ? session.transcoding : fallback && !endedEncodings.has(sessionId)))
            cleanup.push(request(host, 'DELETE', '/Videos/ActiveEncodings', { DeviceId: device.id, PlaySessionId: sessionId })
                .then(() => {
                    if (session) session.transcoding = false;
                    // A retry of a failed Stopped report can arrive after the session was released.
                    if (reportFailed) endedEncodings.add(sessionId);
                    if (endedEncodings.size > 64) endedEncodings.delete(endedEncodings.values().next().value);
                }));
        if (session && session.liveStreamId)
            cleanup.push(request(host, 'POST', '/LiveStreams/Close', { LiveStreamId: session.liveStreamId, PlaySessionId: sessionId })
                .then(() => { session.liveStreamId = ''; }));
        // Wait for both acknowledgements before the host can start its retry.
        let failure;
        return Promise.all(cleanup.map(task => task.catch(error => { failure = error; }))).then(() => {
            if (failure) throw failure;
            if (!reportFailed) endedEncodings.delete(sessionId);
            if (sessions.get(sessionId) === session) sessions.delete(sessionId);
            return {};
        });
    }

    function closeUnusedLive(host, playback, selected) {
        const active = new Set(Array.from(sessions.values(), session => session.liveStreamId));
        active.add(id(selected && selected.LiveStreamId));
        const abandoned = new Set(records(playback.MediaSources).filter(source => source.RequiresClosing === true)
            .map(source => id(source.LiveStreamId)).filter(key => key && !active.has(key)));
        // No stop report will follow for these IDs. Stay within the host's request limit and retry here.
        return Array.from(abandoned).reduce((pending, key) => {
            const close = () => request(sourceHost.http ? sourceHost : host, 'POST', '/LiveStreams/Close', {
                LiveStreamId: key, PlaySessionId: id(playback.PlaySessionId) });
            return pending.then(close).catch(close).catch(() => host.log('warn', 'Unused tuner close failed', {}));
        }, Promise.resolve());
    }

    function sentTracks(parameters) {
        if (!parameters) return {};
        const values = name => parameters.filter(([key]) => key.toLowerCase() === name).map(pair => pair[1]);
        const index = values => values.length === 1 && /^\d+$/.test(values[0]) && Number(values[0]) <= 2147483647
            ? Number(values[0]) : undefined;
        const audio = index(values('audiostreamindex'));
        const subtitles = values('subtitlestreamindex');
        const methods = values('subtitlemethod');
        if (subtitles.length > 1 || methods.length > 1) return { audio };
        if (subtitles[0] === '-1') return { audio, subtitle: -1 };
        const method = methods.length ? methods[0].toLowerCase() : '';
        if (method && method !== 'encode' && method !== 'embed') return { audio };
        if (subtitles.length) return { audio, subtitle: index(subtitles) };
        // The address names the subtitle that is drawn. The rows only say how each one would be sent.
        return { audio, subtitle: !method && audio !== undefined ? -1 : undefined };
    }

    function playbackTrack(track, source, key, method) {
        const result = stream(track);
        if (result.type !== 'Subtitle')
            return result;
        if (method !== 'DirectPlay' && ['Embed', 'Encode'].includes(track.DeliveryMethod))
            result.external = false;
        else if (track.DeliveryMethod === 'External')
            result.external = true;
        if (result.external) {
            const delivery = text(track.DeliveryUrl);
            if (delivery) {
                try { result.url = streamUrl(delivery).url; } catch (error) {}
            } else if (track.IsTextSubtitleStream === true && track.SupportsExternalStream !== false && itemId(source.Id)) {
                // Emby exposes text streams separately even when PlaybackInfo omits DeliveryUrl.
                result.url = server + '/emby/Videos/' + key + '/' + segment(id(source.Id))
                    + '/Subtitles/' + track.Index + '/Stream.srt';
            }
        }
        return result;
    }

    // Live updates and remote commands arrive here.
    let disconnect = null;
    if (server && token && sourceHost.socket) {
        // Emby pairs a socket with its session by the api_key in the URL alone;
        // without it the socket opens but no event or command ever arrives.
        const socketUrl = server.replace(/^http/i, 'ws') + '/embywebsocket?' + query({ api_key: token, deviceId: device.id });
        disconnect = connect(sourceHost, socketUrl, headers(true), () => {
            catalogue.invalidate();
            refreshLiveTv();
        }, capabilities['remoteTargets'] === true, userId);
        // Tell the server what this client can be asked to do.
        http(sourceHost, server + '/emby/Sessions/Capabilities/Full', {
            method: 'POST', headers: headers(true),
            body: JSON.stringify({ PlayableMediaTypes: ['Video', 'Audio'], SupportedCommands: remoteCommands,
                SupportsMediaControl: true, SupportsPersistentIdentifier: true })
        }).then(() => {}, () => {});
    }
    if (sourceHost.http)
        refreshLiveTv();

    return {
        remoteTargets: remote.remoteTargets,
        remoteConnect: remote.remoteConnect,
        remoteState: remote.remoteState,
        remoteQueue: remote.remoteQueue,
        remoteCommand: remote.remoteCommand,
        remoteControls: remote.remoteControls,
        remoteControl: remote.remoteControl,
        describe: () => ({
            capabilities: offers(),
            artwork: server + '/emby/Items/{itemId}/Images/{type}?tag={tag}&maxWidth={width}&quality={quality}&format={format}'
        }),

        // Sign-in. These run before the account exists, against `server`
        // given in the arguments, once the screen has allowed that origin.
        setupContext: () => ({ server: configuration.setupAccount && configuration.setupAccount.server
            ? normalizeServer(configuration.setupAccount.server) : '' }),
        serverCandidates: args => ({ servers: serverCandidates(args.server) }),
        connectPin: connectLogin.connectPin,
        connectPoll: connectLogin.connectPoll,
        connectAuthenticate: connectLogin.connectAuthenticate,
        connectExchange: connectLogin.connectExchange,
        discover: (args, host) => host.discover({ port: 7359, message: 'who is EmbyServer?', timeout: 1500 })
            .then(replies => {
                const servers = new Map();
                for (const reply of records(replies)) {
                    try {
                        const found = JSON.parse(reply.text);
                        const key = id(found && found.Id);
                        if (key && found.Address)
                            servers.set(key, { id: key, name: text(found.Name) || found.Address,
                                address: discoveredAddress(found.Address, reply.address) });
                    } catch (error) {}
                }
                return { servers: Array.from(servers.values()) };
            }),
        discoverMore: (args, host) => {
            if (capabilities['lanProbe'] !== true || typeof host.probeLocalHttp !== 'function')
                throw new Error('unsupported_capability');
            const options = { port: 8096, path: '/emby/System/Info/Public', limit: 32 };
            if (args.cursor !== undefined && args.cursor !== null)
                options.cursor = args.cursor;
            return host.probeLocalHttp(options).then(result => {
                if (options.cursor === undefined)
                    lanSeen = new Set();
                const servers = [];
                for (const response of records(result && result.responses)) {
                    if (response.status !== 200)
                        continue;
                    try {
                        const info = JSON.parse(response.body);
                        if (!info || typeof info.Id !== 'string' || !info.Id.trim() || info.Id.length > 256
                            || typeof info.ServerName !== 'string' || !info.ServerName.trim()
                            || info.ServerName.length > 256 || typeof info.Version !== 'string' || !info.Version
                            || (info.ProductName !== undefined && (typeof info.ProductName !== 'string'
                                || !/^Emby(?: Server)?$/i.test(info.ProductName)))
                            || lanSeen.has(info.Id))
                            continue;
                        const address = normalizeServer(response.origin);
                        lanSeen.add(info.Id);
                        servers.push({ id: info.Id, name: info.ServerName, address: address });
                    } catch (error) {}
                }
                return { servers: servers, cursor: result.cursor, exhausted: result.exhausted };
            });
        },
        probe: (args, host) => {
            const base = normalizeServer(args.server);
            return info(host, base).then(found => request(host, 'GET', '/Users/Public', {}, undefined, base)
                .then(users => ({
                    server: base, id: id(found.Id), name: text(found.ServerName), version: text(found.Version),
                    users: records(users).filter(u => itemId(u.Id)).map(u => ({ id: itemId(u.Id), name: text(u.Name),
                        hasPassword: u.HasPassword !== false }))
                }), () => ({ server: base, id: id(found.Id), name: text(found.ServerName), version: text(found.Version), users: [] }))).catch(error => {
                if (args.reportRedirect && error.redirect)
                    return { redirect: error.redirect };
                throw error;
            });
        },
        authenticate: (args, host) => {
            const base = normalizeServer(args.server);
            return request(host, 'POST', '/Users/AuthenticateByName', {},
                { Username: args.username, Pw: args.password || '' }, base).then(result => {
                const accountUser = itemId(result.User && result.User.Id);
                if (!accountUser || !text(result.AccessToken) || /[\u0000-\u001f\u007f]/.test(result.AccessToken))
                    throw new Error('invalid_credentials');
                return info(host, base).then(found => {
                    const serverId = id(result.ServerId) || id(found.Id);
                    return {
                        account: accountUser + '@' + serverId, group: serverId, label: text(result.User.Name),
                        detail: text(found.ServerName) || base.replace(/^https?:\/\//, ''),
                        configuration: { server: base, userId: accountUser, token: result.AccessToken,
                            userName: text(result.User.Name), serverId: serverId, serverName: text(found.ServerName) }
                    };
                });
            });
        },

        libraries: (args, host) => request(host, 'GET', userPath('/Views')).then(result => ({
            items: records(rows(result)).filter(row => itemId(row.Id)).map(row => ({ id: itemId(row.Id), title: text(row.Name),
                collectionType: text(row.CollectionType), posterTag: text((row.ImageTags || {}).Primary) }))
        })),
        browse: (args, host) => {
            if (args.parentType === 'MusicArtist' && args.parentId)
                return artistItems(host, args);
            if (args.parentType === 'Playlist')
                return list(host, '/Playlists/' + segment(args.parentId) + '/Items', args, {}, true);
            // A collection's order is the server's, unless another is asked for.
            const ordered = args.parentType === 'BoxSet' && !args.sortBy;
            // Without the numbers an album would open by the titles of its songs.
            const order = args.collectionType ? 'SortName' : 'ParentIndexNumber,IndexNumber,SortName';
            const filters = args.filters || {};
            const parameters = { ParentId: args.parentId, Recursive: args.recursive !== false,
                IncludeItemTypes: collectionTypes[args.collectionType], SortBy: args.sortBy || (ordered ? '' : order),
                SortOrder: args.sortOrder || (ordered ? '' : 'Ascending'), Genres: args.genre, Studios: args.studio };
            for (const key of browseFilters) {
                const value = filters[key];
                if (value !== undefined && value !== null && value !== false)
                    parameters[key] = Array.isArray(value) ? value.join(pipeLists.indexOf(key) >= 0 ? '|' : ',') : value;
            }
            if (filters.specialEpisode)
                parameters.ParentIndexNumber = 0;
            if (filters.alphabet === '#')
                parameters.NameLessThan = 'A';
            else if (filters.alphabet)
                parameters.NameStartsWith = filters.alphabet;
            if (args.sortBy === 'Random')
                return shuffledItems(host, args, parameters);
            // Items are positional: Spool may fetch only the rows on screen.
            return list(host, userPath('/Items'), args, parameters, true);
        },
        items: (args, host) => {
            const ids = array(args.ids);
            if (ids.some(key => typeof key !== 'string' || !itemId(key) || key.includes(',')))
                throw new Error('missing_id');
            return ids.length ? list(host, userPath('/Items'), args, { Ids: ids.join(',') })
                : Promise.resolve({ items: [], cursor: null, total: 0, exhausted: true });
        },
        search: catalogue.search,
        suggestions: catalogue.suggestions,
        itemActions: catalogue.itemActions,
        collectionInfo: catalogue.collectionInfo,
        collectionEntries: catalogue.collectionEntries,
        collectionRemove: catalogue.collectionRemove,
        collectionMove: catalogue.collectionMove,
        preferencesRead: settings.preferencesRead,
        preferencesWrite: settings.preferencesWrite,
        dataInfo: settings.dataInfo,
        dataRead: settings.dataRead,
        dataWrite: settings.dataWrite,
        dataDelete: settings.dataDelete,
        details: (args, host) => request(host, 'GET', userPath('/Items/' + segment(args.itemId)), { Fields: detailFields })
            .then(raw => {
                const result = item(raw);
                if (result.id !== args.itemId)
                    throw new Error('invalid_response');
                return { item: result };
            }),
        browserDownload: (args, host) => downloads.download({ itemId: args.itemId, mode: 'original' }, host, true),
        download: downloads.download,
        downloadRelease: downloads.downloadRelease,
        seasons: (args, host) => list(host, '/Shows/' + segment(args.seriesId) + '/Seasons', args),
        episodes: (args, host) => list(host, '/Shows/' + segment(args.seriesId) + '/Episodes', args,
            { SeasonId: args.seasonId, Fields: fields + ',MediaSources' }),
        resume: (args, host) => list(host, userPath('/Items/Resume'), args, { MediaTypes: 'Video' }),
        nextUp: (args, host) => list(host, '/Shows/NextUp', args),
        // Trailers and extras for the details page; Emby lists them in full.
        relatedMedia: (args, host) => list(host, userPath('/Items/' + segment(args.itemId) + '/'
            + (args.kind === 'trailers' ? 'LocalTrailers' : 'SpecialFeatures')), args),

        channels: liveTv.channels,
        guide: liveTv.guide,
        onNow: liveTv.onNow,
        guideRange: liveTv.guideRange,

        latest: (args, host) => {
            const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit : 24, 1), 100);
            return request(host, 'GET', userPath('/Items/Latest'), { ParentId: args.parentId, Limit: limit,
                Fields: fields, EnableUserData: true }).then(rows => page(rows, 0, limit + 1));
        },
        similar: (args, host) => list(host, '/Items/' + segment(args.itemId) + '/Similar', args),
        personItems: (args, host) => list(host, userPath('/Items'), args, { PersonIds: args.personId, Recursive: true,
            SortBy: 'PremiereDate,ProductionYear,SortName', SortOrder: 'Descending' }),
        filterOptions: (args, host) => {
            const scope = { UserId: userId, ParentId: args.parentId, IncludeItemTypes: collectionTypes[args.collectionType],
                Recursive: true };
            const names = path => request(host, 'GET', path, scope).then(r => records(rows(r)).map(row => text(row.Name)).filter(Boolean), () => []);
            return Promise.all([names('/Genres'), names('/OfficialRatings'), names('/Tags'), names('/Years')])
                .then(([genres, ratings, tags, years]) => ({ genres: genres, officialRatings: ratings, tags: tags,
                    years: years.map(Number).filter(Number.isInteger) }));
        },
        speedTest: (args, host) => {
            if (capabilities['speedTest'] !== true)
                throw new Error('unsupported_capability');
            return host.speedTest({
                url: server + '/emby/Playback/BitrateTest?Size={bytes}&_={nonce}',
                headers: { 'X-Emby-Token': token }
            });
        },

        resolve: (args, host) => {
            const key = segment(args.itemId);
            const position = tickInteger(args.positionTicks);
            if (args.variantId !== undefined && (typeof args.variantId !== 'string' || !id(args.variantId)))
                throw new Error('selected_variant_unavailable');
            const localNetwork = args.unlimitedLocalNetwork && !args.maxBitrate
                ? request(host, 'GET', '/System/Endpoint').then(
                    endpoint => endpoint.IsLocal === true || endpoint.IsInNetwork === true, () => false)
                : Promise.resolve(false);
            const playbackInfo = localNetwork.then(local => request(host, 'POST',
                '/Items/' + key + '/PlaybackInfo', { UserId: userId }, {
                    UserId: userId, MediaSourceId: args.variantId, StartTimeTicks: position,
                    MaxStreamingBitrate: maxBitrate(args, local), DeviceProfile: deviceProfile(args, local),
                    AudioStreamIndex: args.audioStreamIndex, SubtitleStreamIndex: args.subtitleStreamIndex,
                    EnableDirectPlay: !args.forceTranscode, EnableDirectStream: !args.forceTranscode,
                    EnableTranscoding: true, IsPlayback: true, AutoOpenLiveStream: true,
                    AllowVideoStreamCopy: !args.forceTranscode, AllowAudioStreamCopy: true
                }));
            // Item type distinguishes audio, and chapters carry Emby's skip markers.
            const details = request(host, 'GET', userPath('/Items/' + key), { Fields: 'Chapters,MediaSources' })
                .then(raw => itemId(raw.Id) === args.itemId ? raw : null, () => null);
            const thumbnails = args.videoPreviews === false || args.itemType === 'TvChannel' ? Promise.resolve(null)
                : request(host, 'GET', '/Items/' + key + '/ThumbnailSet', { Width: 320 })
                    .then(raw => raw, () => null);
            return Promise.all([playbackInfo, details, localNetwork, thumbnails]).then(([playback, raw, local, previews]) => {
                const reject = error => closeUnusedLive(host, playback).then(() => { throw error; });
                if (playback.ErrorCode)
                    return reject(new Error('playback_unavailable'));
                const sources = mediaSources(playback.MediaSources).filter(s => !args.variantId || id(s.Id) === args.variantId);
                if (!sources.length)
                    return reject(new Error('selected_variant_unavailable'));
                let chosen, source, problem;
                for (const candidate of sources) {
                    try {
                        chosen = playSource(args, playback, candidate, raw, local);
                        source = candidate;
                        break;
                    } catch (error) { if (!problem) problem = error; }
                }
                if (!chosen)
                    return reject(problem);
                const { url, playMethod } = chosen;
                const sessionId = id(playback.PlaySessionId);
                if (!sessionId && source.RequiresClosing === true && id(source.LiveStreamId))
                    return reject(new Error('playback_unavailable'));
                // A channel's source is an unending stream the server opened for this session.
                // Other sources the server opens on request (channel plugins, say) stay ordinary
                // videos: an opened stream alone does not make one live.
                const live = args.itemType === 'TvChannel' || source.IsInfiniteStream === true;
                if (sessionId) {
                    endedEncodings.delete(sessionId);
                    sessions.set(sessionId, { liveStreamId: source.RequiresClosing === true ? id(source.LiveStreamId) : '',
                        transcoding: playMethod !== 'DirectPlay', live: live });
                }
                const preview = args.videoPreviews === false || live ? undefined
                    : trickplay(raw, source.Id, previews, server, { 'X-Emby-Token': token });
                host.log('debug', 'Emby playback resolved', { playMethod: playMethod });
                if (host.isLogEnabled('trace'))
                    host.log('trace', 'Emby seek-preview availability', { enabled: args.videoPreviews !== false,
                        available: Boolean(preview), reason: args.videoPreviews === false ? 'disabled'
                            : preview ? 'available' : 'no_matching_thumbnail_index' });
                const rawSources = array(raw && raw.MediaSources);
                const sameEdition = raw && (id(source.Id) === itemId(raw.Id)
                    || (rawSources.length === 1 && id(rawSources[0] && rawSources[0].Id) === id(source.Id)));
                const streams = tracks(source.MediaStreams);
                const sent = sentTracks(chosen.parameters);
                const result = Object.assign({ url: url, headers: { 'X-Emby-Token': token }, variantId: id(source.Id),
                    playSessionId: sessionId || '', playMethod: playMethod,
                    container: container(playMethod === 'DirectPlay' ? source.Container : source.TranscodingContainer),
                    streams: streams.map(track => playbackTrack(track, source, key, playMethod)),
                    audioStreamIndex: sent.audio, subtitleStreamIndex: sent.subtitle,
                    segments: live ? [] : segments(Array.isArray(source.Chapters) ? { Chapters: source.Chapters,
                        RunTimeTicks: ticks(source.RunTimeTicks) || (sameEdition && raw.RunTimeTicks) } : sameEdition ? raw : null),
                    segmentsVariantId: id(source.Id),
                    trickplay: preview }, live ? { live: true } : playbackMetadata(source, playMethod === 'DirectPlay'
                        && !source.IsInfiniteStream && !source.LiveStreamId));
                // Seek on the complete HLS playlist. A progressive conversion
                // instead starts its own clock at the requested offset.
                if (playMethod === 'Transcode' && /\/Audio\//i.test(url.split('?')[0])) {
                    if (/\.m3u8(?:\?|$)/i.test(url))
                        result.url = url.replace(/([?&])StartTimeTicks=\d+/i, '$1StartTimeTicks=0');
                    else {
                        const start = /[?&]StartTimeTicks=(\d+)(?:&|$)/i.exec(url);
                        if (start) result.timelineOriginTicks = ticks(start[1]);
                    }
                }
                return closeUnusedLive(host, playback, source).then(() => result);
            });
        },
        segments: (args, host) => request(host, 'GET', userPath('/Items/' + segment(args.itemId)), { Fields: 'Chapters' })
            .then(raw => ({ segments: itemId(raw.Id) === args.itemId ? segments(raw) : [] })),
        report: (args, host) => {
            const endpoint = new Map([['start', '/Sessions/Playing'], ['progress', '/Sessions/Playing/Progress'],
                ['stop', '/Sessions/Playing/Stopped']]).get(args.event);
            if (!endpoint)
                throw new Error('invalid_report');
            const position = tickInteger(args.positionTicks);
            const index = value => (Number.isInteger(value) && value >= 0 ? value : undefined);
            const session = sessions.get(id(args.playSessionId));
            const live = Boolean(session && session.live);
            const restart = args.transition === 'restart';
            // A new attempt supersedes an unfinished play even if the request fails.
            if (args.event === 'start' && !restart) countedStarts.delete(args.itemId);
            // Quality and stream restarts keep the same play: a new Playing would raise PlayCount.
            // The old session still ends, or Emby closes it a minute later and writes its old place.
            if (args.event === 'stop' && session && session.reported)
                return cleanup();
            const eventName = progressEventName(args);
            lastTracks = args.event === 'stop' ? null
                : { sessionId: args.playSessionId, audio: args.audioStreamIndex, subtitle: args.subtitleStreamIndex };
            return request(host, 'POST', args.event === 'start' && restart ? '/Sessions/Playing/Progress' : endpoint, {}, Object.assign({
                ItemId: args.itemId, MediaSourceId: args.variantId, PlaySessionId: args.playSessionId,
                PositionTicks: position, IsPaused: Boolean(args.paused),
                IsMuted: Boolean(args.muted), VolumeLevel: args.volume, PlaybackRate: args.rate || 1,
                PlayMethod: args.playMethod, AudioStreamIndex: index(args.audioStreamIndex),
                SubtitleStreamIndex: args.subtitleStreamIndex === -1 ? -1 : index(args.subtitleStreamIndex),
                CanSeek: !live, Failed: Boolean(args.failed)
            }, live && session.liveStreamId ? { LiveStreamId: session.liveStreamId } : {},
            eventName ? { EventName: eventName } : {},
            args.event === 'stop' && args.transition === 'advance' ? { NextMediaType: catalogue.nextMediaType(args) } : {},
            // The host's repeat and shuffle, which Emby keeps as the session's PlayState.
            repeatModes.includes(args.repeatMode) && args.event !== 'stop'
                ? { RepeatMode: args.repeatMode, Shuffle: args.shuffled === true } : {},
            catalogue.queueFields(args))).then(
                () => {
                    if (args.event === 'start' && !restart) countedStarts.add(args.itemId);
                    if (args.event !== 'stop') return {};
                    if (session) session.reported = true;
                    return cleanup();
                },
                error => {
                    if (args.event !== 'stop') throw error;
                    // Sent again, it would land after the place of the new stream.
                    if (restart) {
                        if (session) session.reported = true;
                        return cleanup();
                    }
                    return cleanup(true).then(() => { throw error; }, () => { throw error; });
                });
            function cleanup(reportFailed) {
                return closePlayback(host, id(args.playSessionId), args.playMethod === 'Transcode' || args.playMethod === 'DirectStream', reportFailed);
            }
        },

        favorite: (args, host) => request(host, args.value ? 'POST' : 'DELETE',
            userPath('/FavoriteItems/' + segment(args.itemId))).then(() => ({})),
        played: (args, host) => {
            const itemId = segment(args.itemId);
            const mark = parameters => request(host, args.value ? 'POST' : 'DELETE',
                userPath('/PlayedItems/' + itemId), parameters).then(() => {
                    countedStarts.delete(args.itemId);
                    return {};
                });
            if (!args.value || countedStarts.has(args.itemId) || !Number.isSafeInteger(args.deviceAt) || args.deviceAt <= 0)
                return mark();
            // Dated marks increment the count. Read back before a retry, and
            // avoid overwriting a later play from another device.
            const clock = {};
            return request(host, 'GET', userPath('/Items/' + itemId), { EnableUserData: true }, undefined, undefined, clock).then(raw => {
                const now = clock.now || Date.now();
                const sampled = clock.now && Number.isSafeInteger(clock.receivedAt) && clock.receivedAt > 0;
                const age = (sampled ? clock.receivedAt : Date.now()) - args.deviceAt;
                const at = now - Math.max(0, Math.floor(age / 1000)) * 1000;
                // HTTP Date and DatePlayed both have one-second precision.
                const last = time(raw.UserData && raw.UserData.LastPlayedDate);
                if (last >= at - 1000)
                    return {};
                // After a restart or lost reply, a recent server date may be
                // this play's start. Allow a tenth of the duration for pauses.
                const runtime = Number(raw.RunTimeTicks) / 10000;
                const duration = Number.isFinite(runtime) && runtime > 0 ? runtime
                    : raw.Type === 'Audio' ? 10 * 60000 : 4 * 3600000;
                if (last && at - last <= duration * 1.1)
                    return mark();
                return mark({ DatePlayed: new Date(at).toISOString().slice(0, 19).replace(/[-:T]/g, '') });
            });
        },
        progress: (args, host) => request(host, 'POST', userPath('/Items/' + segment(args.itemId) + '/UserData'), {},
            { PlaybackPositionTicks: tickInteger(args.positionTicks) }).then(() => ({})),

        // Item menu actions from manifest.json; `pick` shows ui/Picker.qml.
        runItemAction: (args, host) => catalogue.authorizeAction(args, host).then(() => {
            const id = segment(args.itemId);
            const path = args.action === 'playlist' ? '/Playlists' : '/Collections';
            switch (args.action) {
            case 'playlist':
            case 'collection':
                if (!args.targetId && !args.newName)
                    return { pick: { kind: args.action, itemId: args.itemId } };
                if (args.newName)
                    return request(host, 'POST', path, { Name: args.newName, Ids: args.itemId, UserId: userId })
                        .then(() => ({ message: 'Added to ' + args.newName }));
                return request(host, 'POST', path + '/' + segment(args.targetId) + '/Items',
                    { Ids: args.itemId, UserId: userId })
                    .then(() => ({ message: 'Added to ' + (args.targetName || args.action) }));
            case 'rename':
                if (!args.newName)
                    return { pick: { kind: 'rename', itemId: args.itemId } };
                return request(host, 'GET', userPath('/Items/' + id)).then(raw => {
                    if (itemId(raw.Id) !== args.itemId)
                        throw new Error('invalid_response');
                    raw.Name = args.newName;
                    return request(host, 'POST', '/Items/' + id, {}, raw);
                }).then(() => ({ changed: true, itemId: args.itemId, message: 'Renamed' }));
            case 'delete':
                if (!args.confirmed)
                    return { pick: { kind: 'confirm', itemId: args.itemId } };
                return request(host, 'POST', '/Items/' + id + '/Delete').then(() => ({ changed: true, message: 'Deleted' }));
            default:
                throw new Error('unsupported_action');
            }
        }),
        // Where an item could be added, for the picker.
        targets: (args, host) => request(host, 'GET', userPath('/Items'), { Recursive: true,
            IncludeItemTypes: args.kind === 'playlist' ? 'Playlist' : 'BoxSet', SortBy: 'SortName', Limit: 500 })
            .then(result => ({ items: records(rows(result)).filter(row => itemId(row.Id))
                .map(row => ({ id: itemId(row.Id), title: text(row.Name) })) })),

        signOut: (args, host) => {
            countedStarts.clear();
            ++liveCheck;
            if (disconnect)
                disconnect();
            return request(host, 'POST', '/Sessions/Logout').then(() => ({}), () => ({}));
        }
    };
}
