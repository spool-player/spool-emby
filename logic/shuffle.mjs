// SPDX-License-Identifier: MPL-2.0
// Random order for a listing. Sorted by Random the server draws anew for every
// page, so one title comes twice and another never. Its IDs are fetched once
// instead and put in an order that follows from a seed alone; pages are cut
// from that.

import { array, itemId as id } from './dto.mjs';

const chunk = 1000;
const requests = 50;
const kept = 2;

// Where an ID falls in the order of a seed (FNV-1a, its bits mixed again).
function rank(text) {
    let value = 2166136261;
    for (let i = 0; i < text.length; ++i)
        value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    value = Math.imul(value ^ value >>> 16, 0x85ebca6b);
    value = Math.imul(value ^ value >>> 13, 0xc2b2ae35);
    return (value ^ value >>> 16) >>> 0;
}

function shuffled(ids, seed) {
    return ids.map(key => [rank(seed + key), key])
        .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)).map(entry => entry[1]);
}

// `read(start, limit, parameters)` answers one page of bare rows.
export function createShuffle(read) {
    const orders = new Map();

    function load(parameters, seed) {
        return read(0, chunk, parameters).then(first => {
            const total = Number.isSafeInteger(first.TotalRecordCount) ? first.TotalRecordCount : 0;
            const got = array(first.Items).length;
            const step = Math.max(chunk, Math.ceil(total / requests));
            const rest = [];
            for (let at = got; got && at < total; at += step)
                rest.push(read(at, step, parameters));
            return Promise.all(rest).then(pages => {
                const ids = new Set();
                for (const page of [first, ...pages]) {
                    for (const row of array(page.Items)) {
                        if (row && id(row.Id))
                            ids.add(id(row.Id));
                    }
                }
                return shuffled(Array.from(ids), seed);
            });
        });
    }

    // The IDs of one page. `args.seed` names the order; without one the order
    // is this listing's own and lives in its cursor.
    return function (args, parameters) {
        const continued = /^([\w-]{1,64}):(\d{1,15})$/.exec(args.cursor || '');
        if (args.cursor && !continued)
            return Promise.reject(new Error('invalid_cursor'));
        const seed = continued ? continued[1] : args.seed || Math.random().toString(36).slice(2) || '0';
        const first = continued ? Number(continued[2]) : args.offset || 0;
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 72 : 72, 1), 100);
        const key = JSON.stringify([seed, parameters]);
        // Its first page is asked for again when the listing is refreshed.
        if (!first)
            orders.delete(key);
        if (!orders.has(key)) {
            const order = load(parameters, seed);
            orders.set(key, order);
            order.catch(() => orders.get(key) === order && orders.delete(key));
            if (orders.size > kept)
                orders.delete(orders.keys().next().value);
        }
        return orders.get(key).then(ids => {
            const next = first + limit;
            return { ids: ids.slice(first, next), total: ids.length, cursor: next < ids.length ? seed + ':' + next : null };
        });
    };
}
