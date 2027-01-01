import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { encryptVault, decryptVault } from './core.js';
import { ConfigError, MAX_CONFIG_BYTES, defaultSettings, validateSettings, validateAuth, validateConfig, serializeConfig, parseConfig, validateDisplayPreferences } from './config.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const secret = 'synthetic-share-token-only';
const password = 'synthetic-local-password-2027';
const base = () => ({ app: 'git-pulse', version: 1, repo: 'fixture/observatory', ...defaultSettings(), auth: { mode: 'none' } });

test('share configuration normalizes only supported settings and supplies fresh defaults', () => {
  const value = validateConfig({ app: 'git-pulse', version: 1, repo: ' fixture/observatory ', clustering: { maxGroups: 7, stopWords: [' dot ', 'dot', '临时'] } });
  assert.equal(value.repo, 'fixture/observatory');
  assert.equal(value.view, '3d');
  assert.equal(value.interval, 15);
  assert.deepEqual(value.clustering, { maxGroups: 7, stopWords: ['dot', '临时'] });
  assert.deepEqual(value.auth, { mode: 'none' });
  const first = defaultSettings(), second = defaultSettings();
  first.clustering.stopWords.push('local');
  first.flow.branchRules.push({ name: 'feature/local', mode: 'pin' });
  assert.deepEqual(second.clustering.stopWords, []);
  assert.deepEqual(second.flow.branchRules, []);
});

test('plaintext sharing deliberately includes the token and round-trips it', () => {
  const value = { ...base(), view: '2d', interval: 30, auth: { mode: 'plain', token: secret } };
  const text = serializeConfig(value);
  assert.ok(text.includes(secret));
  assert.equal(parseConfig(text).auth.token, secret);
  assert.deepEqual(parseConfig(text), validateConfig(value));
});

test('active focus is enabled for older settings and preserves an explicit shared choice', () => {
  const older = { compressed: true, yaw: -18, pitch: 34, zoom: 100 };
  assert.equal(validateSettings({ flow: older }).flow.focusActive, true);
  assert.equal(parseConfig(JSON.stringify({ ...base(), flow: older })).flow.focusActive, true);
  const fullHistory = { ...base(), flow: { ...older, focusActive: false } };
  assert.equal(parseConfig(serializeConfig(fullHistory)).flow.focusActive, false);
  for (const invalid of ['false', 0, null]) assert.throws(() => validateSettings({ flow: { focusActive: invalid } }), ConfigError);
});

test('branch attention settings survive sharing while older configurations get fresh defaults', () => {
  const older = validateSettings({ flow: { compressed: true, focusActive: true } });
  assert.equal(older.flow.inactiveDays, 7);
  assert.equal(older.flow.autoHideInactive, true);
  assert.deepEqual(older.flow.branchRules, []);
  const rules = [{ name: 'release/长期维护', mode: 'pin' }, { name: 'experiment/paused', mode: 'snooze', sha: 'a'.repeat(40) }];
  const source = { ...base(), flow: { ...base().flow, autoHideInactive: false, inactiveDays: 14, branchRules: rules } };
  const parsed = parseConfig(serializeConfig(source));
  assert.equal(parsed.flow.inactiveDays, 14);
  assert.equal(parsed.flow.autoHideInactive, false);
  assert.deepEqual(parsed.flow.branchRules, rules);
  parsed.flow.branchRules[0].name = 'edited/copy';
  assert.equal(rules[0].name, 'release/长期维护');
  assert.equal(validateSettings({ flow: { inactiveDays: 0 } }).flow.inactiveDays, 0);
});

test('branch attention rejects ambiguous rules and unbounded or malformed values', () => {
  const invalidRules = [
    null, {}, Array(501).fill({ name: 'a', mode: 'pin' }),
    [{ name: '', mode: 'pin' }], [{ name: 'bad\nbranch', mode: 'pin' }],
    [{ name: 'a'.repeat(513), mode: 'pin' }], [{ name: 'a', mode: 'delete' }],
    [{ name: 'a', mode: 'snooze', sha: 'short' }], [{ name: 'a', mode: 'snooze', sha: 123 }],
    [{ name: 'a', mode: 'pin', sha: 'b'.repeat(40) }],
    [{ name: 'a', mode: 'pin', repo: 'unrelated/repo' }],
    [{ name: 'a', mode: 'pin' }, { name: 'a', mode: 'snooze', sha: 'b'.repeat(40) }],
  ];
  for (const branchRules of invalidRules) assert.throws(() => validateSettings({ flow: { branchRules } }), ConfigError);
  for (const inactiveDays of ['7', -1, 2, null, Infinity]) assert.throws(() => validateSettings({ flow: { inactiveDays } }), ConfigError);
  for (const autoHideInactive of ['false', 0, null]) assert.throws(() => validateSettings({ flow: { autoHideInactive } }), ConfigError);
  let invoked = false;
  const rule = { name: 'safe/name', mode: 'snooze' };
  Object.defineProperty(rule, 'sha', { enumerable: true, get() { invoked = true; return 'b'.repeat(40); } });
  assert.throws(() => validateSettings({ flow: { branchRules: [rule] } }), ConfigError);
  assert.equal(invoked, false);
});

test('browser display preferences are bounded and cannot contain repository rules or credentials', () => {
  const preference = { version: 1, compressed: false, focusActive: false, autoHideInactive: false, inactiveDays: 14 };
  assert.deepEqual(validateDisplayPreferences(preference), preference);
  assert.equal(validateDisplayPreferences({ version: 1 }).autoHideInactive, true);
  assert.equal(validateDisplayPreferences({ version: 1 }).inactiveDays, 7);
  for (const forbidden of [{ repo: 'fixture/private' }, { token: secret }, { branchRules: [] }, { password }, { unknown: true }]) {
    assert.throws(() => validateDisplayPreferences({ ...preference, ...forbidden }), ConfigError);
  }
  assert.throws(() => validateDisplayPreferences({ ...preference, version: 2 }), ConfigError);
  assert.throws(() => validateDisplayPreferences({ ...preference, inactiveDays: '7' }), ConfigError);
  assert.throws(() => validateDisplayPreferences({ ...preference, autoHideInactive: 'false' }), ConfigError);
});

test('password-protected sharing preserves the core vault and requires its password', async () => {
  const vault = await encryptVault({ repo: 'fixture/anchor', token: secret }, password);
  const value = { ...base(), repo: 'fixture/another-repository', auth: { mode: 'password', vault } };
  const text = serializeConfig(value);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes(password), false);
  const parsed = parseConfig(text);
  assert.equal(parsed.repo, 'fixture/another-repository');
  assert.equal(parsed.auth.vault, vault);
  const opened = await decryptVault(parsed.auth.vault, password);
  assert.equal(opened.repo, 'fixture/anchor', 'the vault anchor need not equal the selected repository');
  assert.equal(opened.token, secret);
  await assert.rejects(decryptVault(parsed.auth.vault, 'wrong-synthetic-password'));
});

test('configuration rejects unknown fields, API destinations and local credential references', () => {
  const mutations = [
    { api: 'https://unrelated.invalid/api' },
    { token: secret },
    { password },
    { defaultPassword: password },
    { credentialId: 'local-token-id' },
    { commits: [{ message: 'private fixture subject' }] },
    { clusters: [{ label: 'private inferred label' }] },
  ];
  for (const extra of mutations) assert.throws(() => validateConfig({ ...base(), ...extra }), ConfigError);
  assert.throws(() => validateConfig({ ...base(), flow: { ...base().flow, apiUrl: 'https://unrelated.invalid' } }), ConfigError);
  assert.throws(() => validateConfig({ ...base(), clustering: { ...base().clustering, learnedGroups: [] } }), ConfigError);
});

test('malformed repository names and wrong versions are rejected', () => {
  for (const repo of ['https://github.com/fixture/observatory', '../repo', 'a/..', 'a/b/c', 'a/repo.git', 'a/repo?token=x', '', null, 3]) {
    assert.throws(() => validateConfig({ ...base(), repo }), ConfigError);
  }
  assert.throws(() => validateConfig({ ...base(), app: 'unrelated' }), ConfigError);
  assert.throws(() => validateConfig({ ...base(), version: 2 }), ConfigError);
});

test('settings enforce exact types, bounds and a bounded stop-word list', () => {
  const invalid = [
    { view: 'universe' }, { interval: 20 }, { interval: '15' },
    { clustering: { maxGroups: 0 } }, { clustering: { maxGroups: 21 } }, { clustering: { maxGroups: 2.2 } },
    { clustering: { stopWords: 'dot' } }, { clustering: { stopWords: Array(201).fill('dot') } },
    { clustering: { stopWords: [''] } }, { clustering: { stopWords: ['bad\nword'] } },
    { flow: { compressed: 'true' } }, { flow: { yaw: -66 } }, { flow: { yaw: NaN } },
    { flow: { pitch: 11 } }, { flow: { pitch: Infinity } }, { flow: { zoom: 161 } },
  ];
  for (const settings of invalid) assert.throws(() => validateSettings(settings), ConfigError);
  assert.equal(validateSettings({ flow: { yaw: 65, pitch: 65, zoom: 160, compressed: false } }).flow.zoom, 160);
});

test('prototype keys, accessors and non-JSON objects cannot enter a configuration', () => {
  const text = JSON.stringify(base()).slice(0, -1) + ',"__proto__":{"polluted":true}}';
  assert.throws(() => parseConfig(text), ConfigError);
  assert.throws(() => parseConfig('{"app":"git-pulse","version":1,"repo":"fixture/observatory","flow":{"constructor":{}}}'), ConfigError);
  const inherited = Object.create({ app: 'git-pulse' });
  inherited.version = 1;
  inherited.repo = 'fixture/observatory';
  assert.throws(() => validateConfig(inherited), ConfigError);
  let invoked = false;
  const accessor = { ...base() };
  Object.defineProperty(accessor, 'auth', { enumerable: true, get() { invoked = true; return { mode: 'plain', token: secret }; } });
  assert.throws(() => validateConfig(accessor), ConfigError);
  assert.equal(invoked, false);
  assert.equal({}.polluted, undefined);
});

test('invalid auth combinations and malformed vaults fail without decryption', () => {
  const invalid = [
    { mode: 'none', token: secret },
    { mode: 'plain', token: secret, vault: '{}' },
    { mode: 'plain', token: '' },
    { mode: 'plain', token: 'token\r\nAuthorization:example' },
    { mode: 'password', token: secret, vault: '{}' },
    { mode: 'password', vault: '{broken' },
    { mode: 'password', vault: JSON.stringify({ v: 1, salt: '', iv: '', cipher: '' }) },
    { mode: 'password', vault: JSON.stringify({ v: 2, salt: '', iv: '', cipher: '' }) },
    { mode: 'unexpected', token: secret },
  ];
  for (const auth of invalid) assert.throws(() => validateAuth(auth), ConfigError);
  assert.equal(validateAuth({ mode: 'plain', token: ' ' + secret + ' ' }).token, secret);
});

test('errors never echo tokens, passwords, pasted input or upstream parser details', () => {
  const attempts = [
    () => parseConfig('{"token":"' + secret),
    () => validateConfig({ ...base(), password }),
    () => validateAuth({ mode: secret, token: secret }),
    () => validateAuth({ mode: 'password', vault: '{"secret":"' + secret }),
    () => parseConfig('x'.repeat(MAX_CONFIG_BYTES + 1) + secret),
  ];
  for (const action of attempts) assert.throws(action, error => {
    assert.ok(error instanceof ConfigError);
    assert.equal(String(error).includes(secret), false);
    assert.equal(String(error).includes(password), false);
    assert.equal(JSON.stringify(error).includes(secret), false);
    return true;
  });
});
