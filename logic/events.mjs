// SPDX-License-Identifier: MPL-2.0
// Emby's websocket, translated into Spool's `remote` and `changed` events.
// The connection lives as long as the account and comes back by itself after
// a drop.

import { ticks } from './items.mjs';
import { array, itemId, object, records, text } from './dto.mjs';

const playstate = {
    Stop: 'stop', Pause: 'pause', Unpause: 'unpause', PlayPause: 'playPause', NextTrack: 'next',
    PreviousTrack: 'previous', Rewind: 'rewind', FastForward: 'fastForward'
};

const general = {
    VolumeUp: ['volumeStep', { delta: 5 }], VolumeDown: ['volumeStep', { delta: -5 }],
    Mute: ['mute', { value: true }], Unmute: ['mute', { value: false }], ToggleMute: ['toggleMute', {}],
    ToggleStats: ['stats', {}], ToggleOsd: ['navigate', { to: 'toggle-osd' }],
    ToggleOsdMenu: ['navigate', { to: 'context-menu' }], ToggleContextMenu: ['navigate', { to: 'context-menu' }],
    ToggleFullscreen: ['navigate', { to: 'fullscreen' }], GoHome: ['navigate', { to: 'home' }],
    GoToSettings: ['navigate', { to: 'settings' }], GoToSearch: ['navigate', { to: 'search' }],
    ChannelUp: ['channelUp', {}], ChannelDown: ['channelDown', {}], Guide: ['navigate', { to: 'guide' }]
};

// Transport sent as general commands: understood, not advertised (Playstate
// is how Emby asks for these).
const transport = {
    Play: ['unpause', {}], Unpause: ['unpause', {}], Pause: ['pause', {}], Stop: ['stop', {}], PlayNext: ['next', {}]
};

const keys = {
    MoveUp: 'up', MoveDown: 'down', MoveLeft: 'left', MoveRight: 'right', PageUp: 'pageUp', PageDown: 'pageDown',
    PreviousLetter: 'pageUp', NextLetter: 'pageDown', Select: 'select', Back: 'back', Home: 'home', End: 'end',
    Space: 'space'
};

export const remoteCommands = Object.keys(general).concat(Object.keys(keys), ['SendKey', 'SendString', 'SetVolume',
    'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'SetRepeatMode', 'SetShuffleQueue', 'SetPlaybackOrder',
    'SetMaxStreamingBitrate', 'DisplayContent', 'DisplayMessage']);
const own = (map, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
const number = value => typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))
    ? Number(value) : NaN;

function remoteGeneral(name, args) {
    const mapped = own(general, name) || own(transport, name);
    if (mapped)
        return Object.assign({ command: mapped[0] }, mapped[1]);
    if (own(keys, name))
        return { command: 'key', name: keys[name] };
    switch (name) {
    case 'SendKey': return own(keys, args.Key) ? { command: 'key', name: keys[args.Key] } : null;
    case 'SendString': return { command: 'text', value: text(args.String) };
    case 'SetVolume': {
        const value = number(args.Volume);
        return value >= 0 && value <= 100 ? { command: 'volume', value: value } : null;
    }
    case 'SetAudioStreamIndex':
    case 'SetSubtitleStreamIndex': {
        const subtitle = name === 'SetSubtitleStreamIndex';
        const index = number(args.Index);
        return Number.isSafeInteger(index) && index >= (subtitle ? -1 : 0)
            ? { command: subtitle ? 'subtitleTrack' : 'audioTrack', index: index } : null;
    }
    case 'SetRepeatMode': return ['RepeatNone', 'RepeatOne', 'RepeatAll'].includes(args.RepeatMode)
        ? { command: 'repeat', mode: args.RepeatMode } : null;
    case 'SetShuffleQueue': return ['Shuffle', 'Sorted'].includes(args.ShuffleMode)
        ? { command: 'shuffle', value: args.ShuffleMode === 'Shuffle' } : null;
    case 'SetPlaybackOrder': return ['Shuffle', 'Default'].includes(args.PlaybackOrder)
        ? { command: 'shuffle', value: args.PlaybackOrder === 'Shuffle' } : null;
    case 'SetMaxStreamingBitrate': {
        const bitrate = number(args.Bitrate);
        const height = args.Height === undefined || args.Height === null || args.Height === '' ? 0 : number(args.Height);
        return [bitrate, height].every(value => Number.isSafeInteger(value) && value >= 0)
            ? { command: 'quality', bitrate: bitrate, height: height } : null;
    }
    case 'DisplayContent': return itemId(args.ItemId)
        ? { command: 'show', itemId: itemId(args.ItemId), itemType: text(args.ItemType), title: text(args.ItemName) } : null;
    case 'DisplayMessage': return { command: 'message', text: text(args.Text) };
    default: return null;
    }
}

const sameUser = (left, right) => left.replace(/-/g, '').toLowerCase() === right.replace(/-/g, '').toLowerCase();

export function translate(message, emit, userId = '') {
    if (!object(message))
        return;
    const data = message.Data || {};
    switch (message.MessageType) {
    case 'Play': {
        const ids = array(data.ItemIds).map(itemId);
        const index = data.StartIndex === undefined || data.StartIndex === null ? 0 : number(data.StartIndex);
        if (ids.length > 0 && ids.every(Boolean) && Number.isSafeInteger(index) && index >= 0 && index < ids.length)
            emit('remote', { command: 'play', itemIds: ids, index: index, positionTicks: ticks(data.StartPositionTicks) || '0',
                mode: own({ PlayNext: 'next', PlayLast: 'last', PlayShuffle: 'shuffle' }, data.PlayCommand) || 'now' });
        break;
    }
    case 'Playstate':
        if (data.Command === 'Seek' && ticks(data.SeekPositionTicks) !== undefined)
            emit('remote', { command: 'seek', positionTicks: ticks(data.SeekPositionTicks) });
        else if (own(playstate, data.Command))
            emit('remote', { command: playstate[data.Command] });
        break;
    case 'GeneralCommand': {
        const command = remoteGeneral(data.Name, data.Arguments || {});
        if (command)
            emit('remote', command);
        break;
    }
    case 'LibraryChanged':
        emit('changed', {});
        break;
    case 'UserDataChanged':
        if (userId && data.UserId !== undefined && data.UserId !== null
            && (!itemId(data.UserId) || !sameUser(itemId(data.UserId), userId)))
            break;
        for (const entry of records(data.UserDataList))
            if (itemId(entry.ItemId))
                emit('changed', { itemId: itemId(entry.ItemId) });
        break;
    }
}

// Opens the socket, keeps it alive and reopens it after a drop, backing off
// up to a minute. Returns a function that closes it for good.
export function connect(host, url, headers, invalidatePolicy, outboundEnabled = false, userId = '') {
    let socket = null;
    let stopped = false;
    let connected = false;
    let failures = 0;
    let keepAlive = 30;
    // Only the newest keep-alive loop runs: the server may ask again, and a
    // reconnect starts over.
    let pings = 0;
    const send = value => socket && socket.send(JSON.stringify(value));
    // Preserve the full interval and stop scheduling as soon as this loop expires.
    function after(ms, current, action) {
        host.delay(Math.min(ms, 10000)).then(() => {
            if (stopped || !current()) return;
            if (ms > 10000) after(ms - 10000, current, action);
            else action();
        }, () => {});
    }
    function ping(generation) {
        after(Math.round(keepAlive * 1000), () => socket && generation === pings, () => {
            send({ MessageType: 'KeepAlive' });
            ping(generation);
        });
    }
    function open() {
        if (stopped)
            return;
        try {
            socket = host.socket(url, { headers: headers });
        } catch (error) {
            return;
        }
        const opened = socket;
        socket.onopen = () => {
            if (stopped || socket !== opened)
                return;
            if (invalidatePolicy)
                invalidatePolicy();
            const reconnected = connected || failures > 0;
            connected = true;
            failures = 0;
            send({ MessageType: 'KeepAlive' });
            ping(++pings);
            if (reconnected)
                host.emit('userStateStale', {});
        };
        socket.onmessage = text => {
            if (stopped || socket !== opened)
                return;
            let message;
            try {
                message = JSON.parse(text);
            } catch (error) {
                return;
            }
            if (!object(message))
                return;
            if (invalidatePolicy && ['UserUpdated', 'UserDeleted', 'UserConfigurationUpdated',
                'UserPolicyUpdated'].indexOf(message.MessageType) >= 0)
                invalidatePolicy();
            if (outboundEnabled && message.MessageType === 'Sessions' && Array.isArray(message.Data)) {
                for (const session of records(message.Data.slice(0, 128))) {
                    if (typeof session.Id === 'string' && itemId(session.Id) && session.DeviceId !== (host.device || {}).id)
                        host.emit('remoteChanged', { targetId: session.Id });
                }
            }
            if (message.MessageType === 'ForceKeepAlive') {
                keepAlive = Math.max(5, Math.min(60, (Number(message.Data) || 60) / 2));
                send({ MessageType: 'KeepAlive' });
                ping(++pings);
            } else {
                translate(message, host.emit, userId);
            }
        };
        socket.onclose = () => {
            if (socket !== opened)
                return;
            socket = null;
            pings += 1;
            if (stopped)
                return;
            failures += 1;
            after(Math.min(60, 2 ** Math.min(failures, 6)) * 1000, () => !socket, open);
        };
    }
    open();
    return () => {
        stopped = true;
        if (socket)
            socket.close();
    };
}
