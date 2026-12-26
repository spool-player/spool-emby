// SPDX-License-Identifier: MPL-2.0
import { createSource } from '../logic/provider.mjs';

const capabilities = { 'search': true, 'searchItemTypes': true, 'suggestions': true, 'itemActions': true,
    'collectionEditing': true, 'playbackQueueReporting': true };
function check(value, message) {
    if (!value)
        throw new Error('catalogue contract: ' + message);
}
function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => {
        throw new Error('catalogue contract: expected ' + code);
    }, error => check(error.message === code, 'expected ' + code + ', got ' + error.message));
}
const response = (value, status = 200) => Promise.resolve({ status: status, body: JSON.stringify(value) });
function parameters(url) {
    const result = {};
    for (const pair of (url.split('?')[1] || '').split('&')) {
        const parts = pair.split('=');
        result[decodeURIComponent(parts[0])] = decodeURIComponent(parts[1] || '');
    }
    return result;
}

export function catalogueContracts() {
    const entries = [
        { Id: 'film', PlaylistItemId: 0, Type: 'Movie', Name: 'First occurrence' },
        { Id: 'film', PlaylistItemId: 'second/opaque', Type: 'Movie', Name: 'Second occurrence' },
        { Id: 'other', PlaylistItemId: 'last', Type: 'Movie', Name: 'Other' }
    ];
    const policy = { EnableCollectionManagement: true, EnableContentDeletion: true, IsAdministrator: false };
    const configuration = { AudioLanguagePreference: 'fra', SubtitleMode: 'OnlyForced', Unrelated: 'keep' };
    let canEdit = true;
    let canDelete;
    let deniedMutation = false;
    let policyReads = 0;
    let entryReads = 0;
    const calls = [];
    const reports = [];
    const sockets = [];
    let searchPending = [];
    const host = {
        device: { id: 'device' }, capabilities: capabilities, emit: () => {}, delay: () => new Promise(() => {}),
        isLogEnabled: () => false, log: () => {},
        socket: () => {
            const socket = { send: () => {}, close: () => {} };
            sockets.push(socket);
            return socket;
        },
        http: (url, options) => {
            const path = url.replace(/^https:\/\/media.example\/base(?:\/emby)?/, '').split('?')[0];
            const query = parameters(url);
            const method = options.method;
            calls.push({ path: path, query: query, method: method });
            if (path === '/Sessions/Capabilities/Full')
                return response({});
            if (path === '/Users/u' && method === 'GET') {
                ++policyReads;
                return response({ Policy: policy, Configuration: configuration });
            }
            if (path === '/Users/u/Items/list')
                return response({ Id: 'list', Type: 'Playlist', CanEditItems: canEdit, CanDelete: canDelete });
            if (path === '/Users/u/Items/box')
                return response({ Id: 'box', Type: 'BoxSet' });
            if (path === '/Users/u/Items/film')
                return response({ Id: 'film', Type: 'Movie', CanDelete: canDelete });
            if (path === '/Playlists/list/Items' && method === 'GET') {
                ++entryReads;
                const first = Number(query.StartIndex);
                return response({ Items: entries.slice(first, first + Number(query.Limit)), TotalRecordCount: entries.length });
            }
            if (path === '/Playlists/list/Items' && method === 'DELETE') {
                if (deniedMutation) {
                    policy.EnableContentDeletion = false;
                    policy.EnableCollectionManagement = false;
                    return response({}, 403);
                }
                const id = query.entryIds === undefined ? query.EntryIds : query.entryIds;
                const index = entries.findIndex(row => String(row.PlaylistItemId) === id);
                if (index < 0)
                    return response({}, 404);
                entries.splice(index, 1);
                return response({});
            }
            const move = /^\/Playlists\/list\/Items\/([^/]+)\/Move\/(\d+)$/.exec(path);
            if (move && method === 'POST') {
                const index = entries.findIndex(row => String(row.PlaylistItemId) === decodeURIComponent(move[1]));
                if (index < 0)
                    return response({}, 404);
                const row = entries.splice(index, 1)[0];
                entries.splice(Number(move[2]), 0, row);
                return response({});
            }
            if (path === '/Collections/box/Items' && method === 'DELETE') {
                check((query.ids || query.Ids) === 'film', 'collection removal uses media identity');
                return response({});
            }
            if (path === '/Users/u/Items') {
                if (query.SearchTerm === 'Pilot & +#') {
                    if (query.IncludeItemTypes === 'Program')
                        return response({ Items: [{ Id: 'guide', Type: 'Program' }] });
                    const pool = Array.from({ length: 90 }, (_, i) => ({ Id: 'film' + i, Type: 'Movie' }))
                        .concat([{ Id: 'album', Type: 'MusicAlbum' }, { Id: 'show', Type: 'Series' }, { Id: 'box', Type: 'BoxSet' }]);
                    check(query.ExcludeItemTypes === 'Episode,Program', 'exclude only requested types');
                    const matches = pool.filter(row => !query.IncludeItemTypes || query.IncludeItemTypes === row.Type);
                    return response({ Items: matches.slice(0, Number(query.Limit)), TotalRecordCount: matches.length });
                }
                if (query.SearchTerm === 'typed') {
                    const first = Number(query.StartIndex) || 0;
                    const pool = query.IncludeItemTypes === 'Episode'
                        ? [{ Id: 'ep-1', Type: 'Episode' }, { Id: 'ep-2', Type: 'Episode' }, { Id: 'ep-3', Type: 'Episode' }]
                        : [{ Id: 'film-1', Type: 'Movie' }];
                    return response({ Items: pool.slice(first, first + Number(query.Limit)), TotalRecordCount: pool.length });
                }
                if (query.SearchTerm) {
                    return new Promise(resolve => {
                        searchPending.push({ query: query, resolve: resolve });
                        if (searchPending.length === 2) {
                            check(searchPending[0].query.IncludeItemTypes === 'Series', 'dedicated series starts first');
                            check(searchPending[1].query.IncludeItemTypes.indexOf('Season,Folder,Person,Trailer') >= 0,
                                'search includes only supported extra routes');
                            check(searchPending.every(p => Number(p.query.Limit) === 3), 'both parallel queries are bounded');
                            searchPending[0].resolve({ status: 200, body: JSON.stringify({ Items: [
                                { Id: 'series', Type: 'Series' }, { Id: 'second-series', Type: 'Series' }
                            ] }) });
                            searchPending[1].resolve({ status: 200, body: JSON.stringify({ Items: [
                                { Id: 'film', Type: 'Movie' }, { Id: 'series', Type: 'Series' }, { Id: 'person', Type: 'Person' }
                            ] }) });
                            searchPending = [];
                        }
                    });
                }
                if (query.ParentId === 'box')
                    return response({ Items: [{ Id: 'film', Type: 'Movie' }], TotalRecordCount: 1 });
                check(query.Recursive === 'true' && query.IncludeItemTypes === 'Movie,Series'
                    && query.MediaTypes === 'Video' && query.SortBy === 'IsFavoriteOrLiked,Random'
                    && query.EnableTotalRecordCount === 'false', 'suggestions use the recommendation query, not resume');
                const items = [];
                for (let i = 0; i < Number(query.Limit); ++i)
                    items.push({ Id: 'suggestion-' + i, Type: 'Movie' });
                return response({ Items: items });
            }
            if (path.indexOf('/Sessions/Playing') === 0) {
                reports.push(JSON.parse(options.body));
                return response({});
            }
            if (method !== 'GET')
                throw new Error('unexpected_mutation:' + path);
            return response({}, 404);
        }
    };
    const source = createSource({ server: 'https://media.example/base', token: 'token', userId: 'u' }, host);
    check(policyReads === 0, 'startup does not fetch optional permissions');
    sockets[0].onopen();
    let readsBeforeMove;
    let beforeDenial;
    let callsBeforeLegacy;
    const mutationCount = () => calls.filter(call => call.method !== 'GET').length;
    const snapshot = { revision: 'revision-a', items: [
        { itemId: 'film', entryId: '0', mediaType: 'video' },
        { itemId: 'film', entryId: 'second/opaque', mediaType: 'video' }
    ] };
    const legacy = createSource({ server: 'https://media.example/base', token: 't', userId: 'u' }, { device: {} });
    return source.search({ query: 'query', limit: 3 }, host).then(search => {
        check(search.items.map(row => row.id).join(',') === 'series,second-series,film'
            && search.exhausted && search.cursor === null, 'search prioritizes series and deduplicates bounded union');
        check(source.describe().capabilities.searchItemTypes === true
            && !legacy.describe().capabilities.searchItemTypes, 'searchItemTypes is offered only when host declares it');
        return source.search({ query: 'Pilot & +#', limit: 81, excludeItemTypes: ['Episode', 'TvProgram'] }, host)
        .then(other => {
            check(other.items.length === 81 && other.items[0].id === 'show' && other.items[80].type === 'Movie'
                && Object.keys(other).sort().join(',') === 'cursor,exhausted,items',
                'series survives 90 films and the extra match warns that albums and collections may be missing');
            return source.search({ query: 'Pilot & +#', limit: 301, includeItemTypes: ['TvProgram'] }, host);
        }).then(guide => {
            check(guide.items[0].type === 'TvProgram' && guide.items[0].id === 'guide', 'programme translated both ways');
            return source.search({ query: 'typed', limit: 301, includeItemTypes: ['Episode'] }, host);
        }).then(episodes => {
            check(episodes.items.map(row => row.id).join(',') === 'ep-1,ep-2,ep-3' && episodes.exhausted,
                'larger search returns a single bounded answer');
            const beforeEmpty = calls.length;
            return source.search({ query: 'typed', limit: 2, includeItemTypes: [] }, host).then(empty => {
                check(empty.items.length === 0 && empty.exhausted && calls.length === beforeEmpty,
                    'empty includeItemTypes answers without HTTP');
            });
        });
    }).then(() => source.suggestions({ limit: 100 }, host))
    .then(suggestions => {
        check(suggestions.items.length === 60 && suggestions.exhausted && suggestions.cursor === null,
            'suggestions cap at sixty and are a complete top-N set');
        return source.suggestions({ limit: 2 }, host);
    }).then(suggestions => {
        check(suggestions.items.map(row => row.id).join(',') === 'suggestion-0,suggestion-1',
            'suggestions honor smaller requested limits');
        return source.itemActions({ itemId: 'film', itemType: 'Playlist' }, host);
    }).then(menu => {
        check(menu.actions.some(a => a.id === 'collection') && menu.actions.some(a => a.id === 'delete')
            && !menu.actions.some(a => a.id === 'rename'), 'server type and user policy determine actions');
        return source.itemActions({ itemId: 'film' }, host);
    }).then(() => {
        check(policyReads === 1, 'account policy is cached until invalidation');
        return source.collectionInfo({ containerId: 'list' }, host);
    }).then(info => {
        check(info.ordered && info.removable && info.moveMode === 'index', 'editable playlist supports native moves');
        return source.collectionEntries({ containerId: 'list', limit: 2 }, host);
    }).then(page => {
        check(page.items.map(row => row.entryId).join(',') === '0,second/opaque' && page.cursor === '2',
            'numeric zero and opaque entries distinguish duplicate occurrences');
        readsBeforeMove = entryReads;
        return source.collectionMove({ containerId: 'list', entryId: 'second/opaque', index: 0, afterEntryId: null }, host);
    }).then(() => {
        check(entryReads === readsBeforeMove && entries.map(row => String(row.PlaylistItemId)).join(',') === 'second/opaque,0,last',
            'native index move does not fetch the whole container to find an anchor');
        return source.collectionMove({ containerId: 'list', entryId: 'second/opaque', index: 1, afterEntryId: '0' }, host);
    }).then(() => source.collectionRemove({ containerId: 'list', entryId: 'second/opaque' }, host))
        .then(() => source.collectionEntries({ containerId: 'list', limit: 10 }, host)).then(page => {
            check(page.items.map(row => row.entryId).join(',') === '0,last' && page.items[0].id === 'film',
                'removing the second occurrence preserves the first');
            return fails(() => source.collectionRemove({ containerId: 'list', entryId: 'vanished' }, host), 'http_404');
        }).then(() => source.collectionInfo({ containerId: 'box' }, host)).then(box => {
            check(!box.ordered && box.removable && box.moveMode === 'none', 'collection membership has no order controls');
            return source.collectionEntries({ containerId: 'box', limit: 10 }, host);
        }).then(page => {
            check(page.items[0].entryId === 'film', 'collection entries use membership identity');
            return source.collectionRemove({ containerId: 'box', entryId: 'film' }, host);
        }).then(() => fails(() => source.collectionMove({
            containerId: 'box', entryId: 'film', index: 0, afterEntryId: null
        }, host), 'permission_denied')).then(() => {
            deniedMutation = true;
            return fails(() => source.collectionRemove({ containerId: 'list', entryId: '0' }, host), 'http_403');
        }).then(() => source.itemActions({ itemId: 'film' }, host)).then(menu => {
            check(policyReads === 2 && !menu.actions.some(a => a.id === 'delete' || a.id === 'collection'),
                'permission failure invalidates policy before the next menu');
            beforeDenial = mutationCount();
            return fails(() => source.runItemAction({ itemId: 'film', action: 'delete', confirmed: true }, host),
                'permission_denied');
        }).then(() => {
            check(mutationCount() === beforeDenial, 'baseline action cannot bypass known denied policy');
            canEdit = false;
            return source.collectionInfo({ containerId: 'list' }, host);
        }).then(readonly => {
            check(!readonly.removable && readonly.moveMode === 'none', 'CanEditItems=false removes edit controls');
            return fails(() => source.collectionRemove({ containerId: 'list', entryId: '0' }, host), 'permission_denied');
        }).then(() => {
            policy.EnableContentDeletion = true;
            policy.EnableCollectionManagement = true;
            sockets[0].onmessage(JSON.stringify({ MessageType: 'UserUpdated', Data: { Id: 'u' } }));
            canDelete = false;
            return source.itemActions({ itemId: 'film' }, host);
        }).then(menu => {
            check(policyReads === 3 && menu.actions.some(a => a.id === 'collection') && !menu.actions.some(a => a.id === 'delete'),
                'user changes refresh policy but an explicit item deletion denial wins');
            check(configuration.AudioLanguagePreference === 'fra' && configuration.SubtitleMode === 'OnlyForced'
                && configuration.Unrelated === 'keep', 'catalogue operations leave user preferences untouched');
            canEdit = undefined;
            return source.collectionInfo({ containerId: 'list' }, host);
        }).then(info => {
            check(!info.removable, 'missing rights are not administrator access');
            return source.report({
                event: 'start', itemId: 'film', positionTicks: '9007199254740993', queue: snapshot, queueIndex: 0
            }, host);
        }).then(() => {
            snapshot.items[1].itemId = 'mutated-outside';
            return source.report({ event: 'progress', itemId: 'film', positionTicks: '0', queueIndex: 1 }, host);
        }).then(() => {
            check(reports[1].NowPlayingQueue.map(row => row.Id).join(',') === 'film,film'
                && reports[1].NowPlayingQueue[1].PlaylistItemId === 'second/opaque' && reports[1].PlaylistIndex === 1
                && reports[1].PlaylistItemId === 'second/opaque',
                'progress reuses an immutable queue with duplicate occurrence identity and current PlaylistItemId');
            return source.report({ event: 'progress', itemId: 'other', positionTicks: '0', queueIndex: 0,
                queue: { revision: 'revision-b', items: [{ itemId: 'other', mediaType: 'audio' }] } }, host);
        }).then(() => {
            check(reports[2].NowPlayingQueue.length === 1 && reports[2].NowPlayingQueue[0].Id === 'other'
                && reports[2].PlaylistItemId === undefined,
                'new membership revision replaces the source snapshot and omits absent PlaylistItemId');
            return source.report({ event: 'stop', itemId: 'other', positionTicks: '0' }, host);
        }).then(() => {
            check(reports[3].NowPlayingQueue === undefined && reports[3].PlaylistIndex === undefined,
                'stop reports retain their existing shape');
            callsBeforeLegacy = calls.length;
            return fails(() => legacy.suggestions({ limit: 5 }, host), 'unsupported_capability');
        }).then(() => fails(() => legacy.itemActions({ itemId: 'film' }, host), 'unsupported_capability'))
            .then(() => fails(() => legacy.collectionInfo({ containerId: 'list' }, host), 'unsupported_capability'))
            .then(() => fails(() => legacy.report({ event: 'start', itemId: 'film', positionTicks: '0', queue: snapshot }, host),
                'unsupported_capability'))
            .then(() => check(calls.length === callsBeforeLegacy, 'unnegotiated optional operations never send HTTP'));
}

// Trailers and extras come from the user's item lists, whole.
export function relatedMediaContracts() {
    const calls = [];
    const host = {
        device: { id: 'device' }, capabilities: {}, emit: () => {}, isLogEnabled: () => false, log: () => {},
        http: (url, options) => {
            const path = url.replace(/^https:\/\/media.example\/emby/, '').split('?')[0];
            calls.push({ path: path, query: parameters(url), method: options.method });
            if (path === '/Users/u/Items/film/SpecialFeatures')
                return response([{ Id: 'extra', Type: 'Video', Name: 'Making of' }]);
            if (path === '/Users/u/Items/film/LocalTrailers')
                return response([{ Id: 'trailer', Type: 'Trailer', Name: 'Trailer' }]);
            return response({}, 404);
        }
    };
    const source = createSource({ server: 'https://media.example', token: 't', userId: 'u' }, host);
    return source.relatedMedia({ itemId: 'film', kind: 'extras', limit: 100 }, host).then(extras => {
        check(extras.items.length === 1 && extras.items[0].id === 'extra' && extras.exhausted
            && calls[0].method === 'GET' && calls[0].query.UserId === 'u', 'special features arrive as one complete list');
        return source.relatedMedia({ itemId: 'film', kind: 'trailers', limit: 100 }, host);
    }).then(trailers => check(trailers.items.length === 1 && trailers.items[0].id === 'trailer', 'local trailers list'));
}
