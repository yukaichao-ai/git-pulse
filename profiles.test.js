import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptVault, decryptVault } from './core.js';
import { defaultSettings, serializeConfig, parseConfig } from './config.js';
import { PROFILE_STORE_KEY, CREDENTIAL_STORE_KEY, ProfileStoreError, createProfileStore, createCredentialStore, resolveProfileAuth } from './profiles.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const secret = 'synthetic-profile-token-only';
const password = 'synthetic-profile-password-2027';
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const calls = [];
  return {
    values, calls,
    getItem(key) { calls.push(['get', key]); return values.get(key) ?? null; },
    setItem(key, value) { calls.push(['set', key]); values.set(key, String(value)); },
    removeItem(key) { calls.push(['remove', key]); values.delete(key); },
  };
}

test('repository cards save, update and remove without touching unrelated or legacy storage', () => {
  const storage = memoryStorage({ unrelated: 'keep', 'git-pulse-vault-v1': 'legacy-cipher-to-keep' });
  const store = createProfileStore(storage);
  assert.deepEqual(store.list(), []);
  const saved = store.save({ label: 'Synthetic repository', repo: 'fixture/observatory', settings: { view: '2d' }, auth: { mode: 'plain', token: secret } });
  assert.match(saved.id, /^repo-/);
  assert.equal(saved.settings.view, '2d');
  assert.deepEqual(store.get(saved.id), saved);
  const renamed = store.save({ id: saved.id, label: 'Renamed fixture' });
  assert.equal(renamed.createdAt, saved.createdAt);
  assert.equal(renamed.auth.token, secret);
  assert.equal(renamed.repo, saved.repo);
  assert.equal(store.remove(saved.id), true);
  assert.equal(store.remove(saved.id), false);
  assert.deepEqual(store.list(), []);
  assert.equal(storage.values.get('unrelated'), 'keep');
  assert.equal(storage.values.get('git-pulse-vault-v1'), 'legacy-cipher-to-keep');
  assert.ok(storage.calls.every(([, key]) => key === PROFILE_STORE_KEY));
});

test('a shared plaintext token is stored once and associated with multiple repositories', () => {
  const storage = memoryStorage();
  const credentials = createCredentialStore(storage);
  const profiles = createProfileStore(storage);
  const credential = credentials.save({ label: 'Synthetic shared account', auth: { mode: 'plain', token: secret } });
  const first = profiles.save({ repo: 'fixture/first', credentialId: credential.id });
  const second = profiles.save({ repo: 'fixture/second', credentialId: credential.id, settings: { interval: 60 } });
  assert.equal(first.credentialId, second.credentialId);
  assert.equal(profiles.list().length, 2);
  assert.equal(credentials.list().length, 1);
  assert.equal(storage.values.get(PROFILE_STORE_KEY).includes(secret), false);
  assert.equal(storage.values.get(CREDENTIAL_STORE_KEY).includes(secret), true);
  assert.equal(resolveProfileAuth(first, credentials).token, secret);
  assert.equal(resolveProfileAuth(second, credentials).token, secret);
  credentials.save({ id: credential.id, auth: { mode: 'plain', token: 'synthetic-replacement-token' } });
  assert.equal(resolveProfileAuth(profiles.get(first.id), credentials).token, 'synthetic-replacement-token');
  assert.equal(resolveProfileAuth(profiles.get(second.id), credentials).token, 'synthetic-replacement-token');
});

test('repository cards preserve migrated manual choices and remembered minutes through automatic mode', () => {
  const storage = memoryStorage(), store = createProfileStore(storage);
  const saved = store.save({ repo: 'fixture/observatory', settings: { flow: { inactiveDays: 14 } }, auth: { mode: 'none' } });
  assert.equal(saved.settings.flow.inactivityMode, 'manual');
  assert.equal(saved.settings.flow.manualInactiveMinutes, 20160);
  const manual = store.save({ id: saved.id, settings: { ...saved.settings, flow: { ...saved.settings.flow, manualInactiveMinutes: 15 } } });
  const automatic = store.save({ id: saved.id, settings: { ...manual.settings, flow: { ...manual.settings.flow, inactivityMode: 'auto' } } });
  const reopened = createProfileStore(storage).get(saved.id);
  assert.equal(reopened.settings.flow.inactivityMode, 'auto');
  assert.equal(reopened.settings.flow.manualInactiveMinutes, 15);
  assert.deepEqual(reopened.settings, automatic.settings);
  const exported = parseConfig(serializeConfig({ app: 'git-pulse', version: 1, repo: reopened.repo, ...reopened.settings, auth: { mode: 'none' } }));
  assert.equal(exported.flow.manualInactiveMinutes, 15);
  assert.equal(exported.flow.inactivityMode, 'auto');
});

test('password credentials preserve the original encrypted vault for several repository cards', async () => {
  const storage = memoryStorage();
  const credentials = createCredentialStore(storage);
  const profiles = createProfileStore(storage);
  const vault = await encryptVault({ repo: 'fixture/first', token: secret }, password);
  const credential = credentials.save({ label: 'Encrypted shared token', auth: { mode: 'password', vault } });
  const first = profiles.save({ repo: 'fixture/first', credentialId: credential.id });
  const second = profiles.save({ repo: 'fixture/second', credentialId: credential.id });
  assert.equal(resolveProfileAuth(first, credentials).vault, vault);
  const opened = await decryptVault(resolveProfileAuth(second, credentials).vault, password);
  assert.equal(opened.token, secret);
  assert.equal(opened.repo, 'fixture/first');
  for (const value of storage.values.values()) {
    assert.equal(value.includes(secret), false);
    assert.equal(value.includes(password), false);
  }
});

test('promoting an inline credential removes its duplicate from the profile record', () => {
  const storage = memoryStorage();
  const profiles = createProfileStore(storage);
  const credentials = createCredentialStore(storage);
  const saved = profiles.save({ repo: 'fixture/observatory', auth: { mode: 'plain', token: secret } });
  const credential = credentials.save({ auth: saved.auth });
  const promoted = profiles.save({ ...saved, credentialId: credential.id });
  assert.equal(promoted.auth, undefined);
  assert.equal(storage.values.get(PROFILE_STORE_KEY).includes(secret), false);
  assert.equal(resolveProfileAuth(promoted, credentials).token, secret);
  const anonymous = profiles.save({ id: saved.id, credentialId: null, auth: { mode: 'none' } });
  assert.equal(anonymous.credentialId, undefined);
  assert.deepEqual(anonymous.auth, { mode: 'none' });
});

test('sharing resolves a credential without exposing local record identifiers', () => {
  const storage = memoryStorage();
  const credentials = createCredentialStore(storage), profiles = createProfileStore(storage);
  const credential = credentials.save({ auth: { mode: 'plain', token: secret } });
  const profile = profiles.save({ repo: 'fixture/observatory', credentialId: credential.id });
  const text = serializeConfig({ app: 'git-pulse', version: 1, repo: profile.repo, ...profile.settings, auth: resolveProfileAuth(profile, credentials) });
  assert.equal(text.includes(credential.id), false);
  assert.equal(text.includes(profile.id), false);
  assert.equal(parseConfig(text).auth.token, secret);
});

test('removing a shared credential keeps repository cards and reports a missing association', () => {
  const storage = memoryStorage();
  const credentials = createCredentialStore(storage), profiles = createProfileStore(storage);
  const credential = credentials.save({ auth: { mode: 'plain', token: secret } });
  const profile = profiles.save({ repo: 'fixture/observatory', credentialId: credential.id });
  assert.equal(credentials.remove(credential.id), true);
  assert.equal(profiles.get(profile.id).repo, 'fixture/observatory');
  assert.throws(() => resolveProfileAuth(profile, credentials), error => error.code === 'MISSING_CREDENTIAL' && !error.message.includes(secret));
});

test('corrupt records are never overwritten or removed by read, save or remove', () => {
  for (const key of [PROFILE_STORE_KEY, CREDENTIAL_STORE_KEY]) {
    const corrupt = '{invalid-' + secret;
    const storage = memoryStorage({ [key]: corrupt, unrelated: 'keep', 'git-pulse-vault-v1': 'keep-legacy' });
    const store = key === PROFILE_STORE_KEY ? createProfileStore(storage) : createCredentialStore(storage);
    const input = key === PROFILE_STORE_KEY ? { repo: 'fixture/new' } : { auth: { mode: 'plain', token: secret } };
    for (const action of [() => store.list(), () => store.save(input), () => store.remove('record-id')]) {
      assert.throws(action, error => error instanceof ProfileStoreError && error.code === 'CORRUPT_STORE' && !String(error).includes(secret));
    }
    assert.equal(storage.values.get(key), corrupt);
    assert.equal(storage.values.get('unrelated'), 'keep');
    assert.equal(storage.values.get('git-pulse-vault-v1'), 'keep-legacy');
    assert.equal(storage.calls.some(([method]) => method !== 'get'), false);
  }
});

test('invalid imports, prototype fields and duplicate IDs do not enter storage', () => {
  const storage = memoryStorage();
  const profiles = createProfileStore(storage);
  assert.throws(() => profiles.save({ repo: 'https://unrelated.invalid/repo' }));
  assert.throws(() => profiles.save({ repo: 'fixture/repo', password }));
  assert.throws(() => profiles.save(JSON.parse('{"repo":"fixture/repo","__proto__":{"polluted":true}}')));
  assert.equal(storage.values.has(PROFILE_STORE_KEY), false);
  assert.equal({}.polluted, undefined);
  const saved = profiles.save({ repo: 'fixture/repo' });
  storage.values.set(PROFILE_STORE_KEY, JSON.stringify({ app: 'git-pulse', version: 1, profiles: [saved, saved] }));
  assert.throws(() => profiles.list(), error => error.code === 'CORRUPT_STORE');
});

test('storage permission and quota failures use safe errors and retain the prior value', () => {
  const blocked = { getItem() { throw new Error(secret); }, setItem() { throw new Error(secret); } };
  assert.throws(() => createProfileStore(blocked).list(), error => error.code === 'STORAGE_UNAVAILABLE' && !String(error).includes(secret));
  const storage = memoryStorage();
  const profiles = createProfileStore(storage);
  const saved = profiles.save({ repo: 'fixture/observatory', auth: { mode: 'none' } });
  const before = storage.values.get(PROFILE_STORE_KEY);
  storage.setItem = () => { throw new Error('Quota: ' + secret); };
  assert.throws(() => profiles.save({ id: saved.id, label: 'new label' }), error => error.code === 'STORAGE_UNAVAILABLE' && !String(error).includes(secret));
  assert.equal(storage.values.get(PROFILE_STORE_KEY), before);
});

test('returned records are independent values and metadata never includes a password field', () => {
  const storage = memoryStorage();
  const store = createProfileStore(storage);
  const saved = store.save({ repo: 'fixture/observatory', settings: defaultSettings() });
  saved.settings.clustering.stopWords.push('mutation');
  const reread = store.get(saved.id);
  assert.deepEqual(reread.settings.clustering.stopWords, []);
  assert.equal(Object.prototype.hasOwnProperty.call(reread, 'password'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(reread, 'defaultPassword'), false);
  assert.equal(createCredentialStore(storage).list().length, 0);
  assert.throws(() => createCredentialStore(storage).save({ auth: { mode: 'none' } }));
});
