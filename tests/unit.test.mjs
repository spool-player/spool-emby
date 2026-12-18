// SPDX-License-Identifier: MPL-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSource } from '../logic/provider.mjs';
import { accountKeyContracts } from './account-key.mjs';
import { hardeningCases } from './hardening.mjs';

for (const [name, run] of hardeningCases)
    test(name, run);

test('the account key is userId@serverId, whatever the address and names', accountKeyContracts);

test('manifest declarations match the capabilities offered to Spool', () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const capabilities = Object.fromEntries(manifest.capabilities.map(name => [name, true]));
    const source = createSource({}, { capabilities: Object.assign({ undeclared: true }, capabilities) });
    assert.equal(manifest.format, 3);
    assert.equal(capabilities.liveTv, true);
    // Live TV waits for the server to show the user a channel (tests/livetv.mjs).
    const offered = Object.assign({}, capabilities);
    delete offered.liveTv;
    assert.deepEqual(source.describe().capabilities, offered);
    assert.deepEqual(createSource({}, {}).describe().capabilities, {});
});
