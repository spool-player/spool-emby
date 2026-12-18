// SPDX-License-Identifier: MPL-2.0
// The account key is permanent. Spool tells accounts apart by it, so a changed
// key is a new account: the viewer's sign-in, settings and downloads stay with
// the old one. Never change what these checks expect.
import { createSource } from '../logic/provider.mjs';

function key(address, userName, serverName) {
    const answers = {
        '/Users/AuthenticateByName': { AccessToken: 'token-' + userName, ServerId: 'server-1', User: { Id: 'user-1', Name: userName } },
        '/System/Info/Public': { Id: 'server-1', ServerName: serverName }
    };
    const host = {
        device: { id: 'device', name: 'TV', app: 'Spool', version: '1.0' }, emit: () => {},
        isLogEnabled: () => false, log: () => {},
        http: url => Promise.resolve({ status: 200, body: JSON.stringify(answers[url.slice(url.indexOf('/emby/') + 5).split('?')[0]]) })
    };
    return createSource({}, host).authenticate({ server: address, username: userName, password: 'x' }, host)
        .then(result => result.account);
}

export function accountKeyContracts() {
    return Promise.all([key('http://emby.local:8096', 'Ann', 'Home'), key('https://media.example/tv', 'Anna', 'Attic')]).then(keys => {
        // Neither the address nor a name is part of it.
        if (keys.some(value => value !== 'user-1@server-1'))
            throw new Error('account key: expected userId@serverId, got ' + keys.join(' and '));
    });
}
