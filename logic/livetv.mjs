// SPDX-License-Identifier: MPL-2.0
// Live TV: the lineup, the guide by window and what is on now
// (sdk/provider.d.ts LiveTvOperations). Emby runs Live TV for Emby Premiere
// servers; elsewhere it reports no channels and Spool offers none.

import { programme, rows, time } from './items.mjs';
import { array, itemId, object } from './dto.mjs';

const hour = 3600000;
const maxGuideChannels = 100;
const maxGuideSpan = 24 * hour;
// A page of guide rows; a 24-hour window over 100 channels fits in a few.
const guidePage = 2000;
const maxGuidePages = 8;

function iso(ms) {
    return new Date(ms).toISOString();
}

function window(args) {
    const start = args.startMs;
    const end = args.endMs;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
        || end - start > maxGuideSpan)
        throw new Error('invalid_window');
    const ids = array(args.channelIds);
    // The channels travel as one comma-separated query value.
    if (!ids.length || ids.length > maxGuideChannels
        || ids.some(value => typeof value !== 'string' || !itemId(value) || value.indexOf(',') >= 0))
        throw new Error('invalid_channels');
    return { start: start, end: end, ids: Array.from(new Set(ids)) };
}

export function createLiveTv({ request, list, page, userPath, userId }) {
    // Offered only while this user can watch at least one channel: a server
    // without a tuner, or without Emby Premiere, has nothing to show.
    function available(host) {
        return request(host, 'GET', userPath('')).then(user => {
            const policy = object(user && user.Policy) ? user.Policy : {};
            if (policy.EnableLiveTvAccess === false)
                return false;
            return request(host, 'GET', '/LiveTv/Channels', { UserId: userId, Limit: 1, AddCurrentProgram: false,
                EnableImages: false, EnableUserData: false })
                .then(result => {
                    if (Array.isArray(result.Items) && result.Items.length)
                        return true;
                    if (Number.isSafeInteger(result.TotalRecordCount) && result.TotalRecordCount >= 0)
                        return result.TotalRecordCount > 0;
                    if (Array.isArray(result.Items))
                        return false;
                    throw new Error('invalid_response');
                }, error => {
                    if (['http_403', 'http_404', 'http_410'].includes(error.message)) return false;
                    throw error;
                });
        });
    }

    function channels(args, host) {
        return list(host, '/LiveTv/Channels', Object.assign({}, args, { limit: args.limit || 100 }), {
            IsFavorite: args.favoritesOnly ? true : undefined,
            EnableFavoriteSorting: args.favoritesFirst ? true : undefined,
            SortBy: args.sort === 'name' ? 'SortName' : undefined, AddCurrentProgram: true,
            EnableImageTypes: 'Primary'
        }, true);
    }

    function guide(args, host) {
        const span = window(args);
        const cells = new Map();
        function fetch(startIndex, pages) {
            return request(host, 'GET', '/LiveTv/Programs', {
                UserId: userId, ChannelIds: span.ids.join(','), MinEndDate: iso(span.start), MaxStartDate: iso(span.end),
                SortBy: 'StartDate', StartIndex: startIndex, Limit: guidePage, EnableTotalRecordCount: false,
                EnableImages: true, ImageTypeLimit: 1, EnableImageTypes: 'Primary', EnableUserData: false
            }).then(result => {
                const found = rows(result);
                for (const raw of found) {
                    const cell = programme(raw);
                    // Half-open: a programme ending exactly at the start is not in the window.
                    if (cell && cell.endMs > span.start && cell.startMs < span.end && span.ids.includes(cell.channelId))
                        cells.set(cell.id, cell);
                }
                if (found.length < guidePage || pages + 1 >= maxGuidePages)
                    return;
                return fetch(startIndex + found.length, pages + 1);
            });
        }
        return fetch(0, 0).then(() => ({
            programmes: Array.from(cells.values()).sort((a, b) => a.startMs - b.startMs
                || (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0)
                || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        }));
    }

    function onNow(args, host) {
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 24 : 24, 1), 100);
        return request(host, 'GET', '/LiveTv/Programs/Recommended', {
            UserId: userId, IsAiring: true, Limit: limit, EnableTotalRecordCount: false,
            Fields: 'ChannelInfo,Overview', EnableImageTypes: 'Primary,Thumb', ImageTypeLimit: 1, EnableUserData: false
        }).then(result => {
            const now = Date.now();
            // The server's notion of "airing" is a moment old by the time it lands.
            const items = page(result, 0, limit).items.filter(row => !row.endMs || row.endMs > now).slice(0, limit);
            return { items: items, total: null, cursor: null, exhausted: true };
        });
    }

    function guideRange(args, host) {
        return request(host, 'GET', '/LiveTv/GuideInfo').then(result => {
            const start = time(result.StartDate);
            const end = time(result.EndDate);
            if (!start || !end || end <= start)
                throw new Error('invalid_response');
            return { startMs: start, endMs: end };
        });
    }

    return { available, channels, guide, onNow, guideRange };
}
