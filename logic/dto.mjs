// SPDX-License-Identifier: MPL-2.0
// Small boundaries shared by the Emby DTO readers.
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const array = value => Array.isArray(value) ? value : [];
export const records = value => array(value).filter(object);
export const text = value => typeof value === 'string' ? value : '';

export function id(value) {
    if (Number.isSafeInteger(value) && value >= 0)
        return String(value);
    return typeof value === 'string' && value.trim() === value && value && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
        ? value : undefined;
}

export const itemId = value => {
    const key = id(value);
    return key && !/^(?:\.|\.\.)$|[\\/]|%(?:25|2e|2f|5c)/i.test(key) ? key : undefined;
};

const safeTransportCodes = ['network_error', 'operation_timeout', 'request_denied', 'method_denied', 'request_limit',
    'response_limit', 'header_denied', 'unsupported_capability', 'action_cancelled', 'cancelled'];

// Never relay native exception text (it can contain a URL, headers or a body).
export function http(host, url, options) {
    const failed = error => {
        const code = typeof error === 'string' ? error : error && error.message;
        throw new Error(safeTransportCodes.includes(code) ? code : 'network_error');
    };
    try {
        return Promise.resolve(host.http(url, options)).then(undefined, failed);
    } catch (error) {
        return Promise.reject(error).then(undefined, failed);
    }
}
