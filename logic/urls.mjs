// SPDX-License-Identifier: MPL-2.0
// QJSEngine does not expose the web URL API. Keep negotiated media URLs on the
// approved origin/proxy mount, and put credentials only in request headers.
export function validPath(path) {
    return path.split('/').every(part => {
        try {
            const decoded = decodeURIComponent(part);
            return decoded !== '.' && decoded !== '..' && !/[\\/\u0000-\u001f\u007f]|%(?:25|2e|2f|5c)/i.test(decoded);
        } catch (error) { return false; }
    });
}

const credentials = /^(?:api[-_]?key|token|access[-_]?token|x[-_](?:emby|mediabrowser)[-_](?:token|authorization)|authorization|password|pw)(?:\[\])?$/i;

function originKey(scheme, authority) {
    const protocol = scheme.toLowerCase();
    const host = authority.toLowerCase().replace(/:(\d+)$/, (_, port) => Number(port) === (protocol === 'https' ? 443 : 80)
        ? '' : ':' + Number(port));
    return protocol + '://' + host;
}

export function mediaUrl(server, value) {
    const unsafe = () => new Error('cross_origin_stream');
    if (typeof value !== 'string' || !value || /[\s\\#\u0000-\u001f\u007f]/.test(value) || /^\/\//.test(value))
        throw unsafe();
    const base = /^(https?):\/\/([^/]+)(.*)$/i.exec(server);
    if (!base)
        throw unsafe();
    const marker = value.indexOf('?');
    let path = marker < 0 ? value : value.slice(0, marker);
    const absolute = /^(https?):\/\/([^/]+)(\/.*)$/i.exec(path);
    if (absolute) {
        if (originKey(absolute[1], absolute[2]) !== originKey(base[1], base[2])
            || !absolute[3].startsWith(base[3] + '/'))
            throw unsafe();
        path = absolute[3].slice(base[3].length);
    } else {
        if (/^[a-z][a-z0-9+.-]*:/i.test(path) || !path.replace(/^\//, ''))
            throw unsafe();
        path = base[3] && path.startsWith(base[3] + '/') ? path.slice(base[3].length)
            : '/emby/' + path.replace(/^\//, '').replace(/^emby\//i, '');
    }
    if (!validPath(path))
        throw unsafe();
    const parameters = [];
    const pairs = [];
    if (marker >= 0) {
        for (const pair of value.slice(marker + 1).split('&')) {
            if (!pair)
                continue;
            const equal = pair.indexOf('=');
            try {
                const key = decodeURIComponent(equal < 0 ? pair : pair.slice(0, equal));
                if (credentials.test(key))
                    continue;
                const data = equal < 0 ? '' : decodeURIComponent(pair.slice(equal + 1));
                if (/[%;\u0000-\u001f\u007f]/.test(key) || /[;\u0000-\u001f\u007f]/.test(data))
                    throw unsafe();
                parameters.push([key, data]);
                pairs.push(pair);
            } catch (error) { throw unsafe(); }
        }
    }
    const endpoint = server + path;
    return { endpoint: endpoint, parameters: parameters, url: endpoint + (pairs.length ? '?' + pairs.join('&') : '') };
}
