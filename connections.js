import { validRepo, encryptVault, decryptVault } from './core.js';
import { validateConfig, serializeConfig, parseConfig, validateSettings, validateAuth, defaultSettings } from './config.js';
import { createProfileStore, createCredentialStore, resolveProfileAuth } from './profiles.js';

const LEGACY_VAULT = 'git-pulse-vault-v1';
const INLINE_CREDENTIAL = '__profile_credential__';
class ConnectionUIError extends Error {
  constructor(message) { super(message); this.name = 'ConnectionUIError'; }
}
const fail = message => { throw new ConnectionUIError(message); };
const titleFor = (value, fallback = 'GitHub Token') => String(value || '').trim().slice(0, 120) || fallback;
const sameRepo = (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase();
function safeMessage(error) {
  if (error?.name === 'OperationError') return '解锁失败：口令错误或凭据已损坏';
  if (['ConnectionUIError', 'GitHubError', 'ConfigError', 'ProfileStoreError'].includes(error?.name)) return String(error.message).slice(0, 1200);
  return '操作未完成，请检查输入后重试';
}
function el(document, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Browser-only connection cards and explicit credential sharing. Repository
 * profiles reference reusable credentials; neither session passwords nor
 * decrypted credential caches are persisted. No network is performed here.
 */
export function createConnectionsUI({ host, onConnect, onDisconnect, getConnection,
  getSettings = defaultSettings, applySettings = () => {} }) {
  const document = host.ownerDocument, window = document.defaultView;
  const $ = id => document.getElementById(id);
  const authDialog = $('authDialog'), authForm = $('authForm');
  const repoInput = $('repo'), tokenInput = $('token'), passwordInput = $('password');
  const rememberInput = $('remember'), unlockButton = $('unlock'), forgetButton = $('forget');
  const closeAuthButton = $('closeAuth'), authError = $('authError'), savedNote = $('savedNote');
  const submitButton = authForm.querySelector('button[type=submit]');
  let storage, profiles, credentials, storageError = '';
  try {
    storage = window.localStorage;
    profiles = createProfileStore(storage); credentials = createCredentialStore(storage);
  } catch (error) { storageError = safeMessage(error); }
  let epoch = 0, configEpoch = 0, busy = false, disposed = false, internalClose = false;
  let selectedProfileId = '', activeProfileId = '', activeCredentialId = '', inlineAuth = null;
  let defaultPassword = '', shareBundle = null, cardSignature = '', credentialSignature = '';
  let importedIds = new Set();
  const sessionTokens = new Map(), sessionVersions = new Map();

  const credentialPicker = el(document, 'label', 'credential-picker', 'Token 凭据');
  const credentialSelect = el(document, 'select'); credentialSelect.id = 'credentialSelect';
  credentialSelect.setAttribute('aria-label', '选择 Token 凭据');
  credentialPicker.append(credentialSelect);
  const credentialHint = el(document, 'p', 'credential-hint'); credentialHint.id = 'credentialHint';
  const credentialLabelWrap = el(document, 'label', 'credential-label', '凭据名称');
  const credentialLabel = el(document, 'input'); credentialLabel.id = 'credentialLabel';
  credentialLabel.placeholder = '例如：个人仓库只读 Token'; credentialLabel.maxLength = 120;
  credentialLabel.autocomplete = 'off'; credentialLabelWrap.append(credentialLabel);
  const tokenLabel = tokenInput.closest('label'), passwordLabel = passwordInput.closest('label');
  authForm.insertBefore(credentialPicker, tokenLabel);
  authForm.insertBefore(credentialHint, tokenLabel);
  authForm.insertBefore(credentialLabelWrap, tokenLabel);
  const rememberLabel = rememberInput.closest('label');
  rememberLabel.replaceChildren(rememberInput, document.createTextNode(' 保存为首页仓库卡'));
  const encryptLabel = el(document, 'label', 'check connection-protection');
  const encryptSaved = el(document, 'input'); encryptSaved.id = 'encryptSaved'; encryptSaved.type = 'checkbox'; encryptSaved.checked = true;
  encryptLabel.append(encryptSaved, document.createTextNode('加密保存 Token（需要本地口令）'));
  const reuseLabel = el(document, 'label', 'check connection-reuse');
  const reusePassword = el(document, 'input'); reusePassword.id = 'reusePassword'; reusePassword.type = 'checkbox';
  reuseLabel.append(reusePassword, document.createTextNode('仅本次页面会话复用这个口令'));
  const plainWarning = el(document, 'p', 'connection-plain-warning'); plainWarning.id = 'plainStorageWarning';
  plainWarning.textContent = '不加密时，Token 会以明文保存在此浏览器。能读取本站本地存储的人可取得它。';
  rememberLabel.after(encryptLabel, reuseLabel, plainWarning);
  const authPrivacy = authForm.querySelector('.auth-privacy p');
  if (authPrivacy) authPrivacy.textContent = 'Token 与仓库卡分开保存，一个 Token 可关联多个仓库。解锁后浏览器直连 GitHub，网页服务器不接收 Token。';
  tokenInput.maxLength = 8192; tokenInput.autocomplete = 'off'; passwordInput.autocomplete = 'off';
  authForm.noValidate = true;

  host.classList.add('saved-connections'); host.hidden = false;
  const cardsHeader = el(document, 'div', 'saved-connections-head');
  const cardsTitle = el(document, 'div'); cardsTitle.append(el(document, 'div', 'section-overline', 'YOUR REPOSITORIES'), el(document, 'h2', '', '我的仓库'));
  const cardsActions = el(document, 'div', 'saved-connections-actions');
  const importButton = el(document, 'button', 'quiet-button', '导入配置'); importButton.type = 'button'; importButton.id = 'openImportConfig';
  const addButton = el(document, 'button', 'quiet-button', '添加仓库'); addButton.type = 'button'; addButton.id = 'addSavedConnection';
  cardsActions.append(importButton, addButton); cardsHeader.append(cardsTitle, cardsActions);
  const cards = el(document, 'div', 'saved-profiles'); cards.id = 'savedProfiles';
  const cardsNotice = el(document, 'p', 'saved-connections-note'); cardsNotice.setAttribute('role', 'status');
  host.replaceChildren(cardsHeader, cards, cardsNotice);

  const configDialog = el(document, 'dialog', 'connection-config-dialog'); configDialog.id = 'configDialog';
  configDialog.setAttribute('aria-labelledby', 'configTitle');
  const configHeader = el(document, 'div', 'connection-config-head');
  const configTitle = el(document, 'h2', '', '连接配置与共享'); configTitle.id = 'configTitle';
  const closeConfig = el(document, 'button', 'text-button', '关闭'); closeConfig.type = 'button'; closeConfig.id = 'closeConfig';
  configHeader.append(configTitle, closeConfig);
  const configCluster = el(document, 'section', 'config-clustering');
  configCluster.append(el(document, 'h3', '', '词语聚类'));
  const maxGroupsLabel = el(document, 'label', '', '最多分组数');
  const maxGroupsInput = el(document, 'input'); maxGroupsInput.type = 'number'; maxGroupsInput.id = 'clusterGroups';
  maxGroupsInput.min = '1'; maxGroupsInput.max = '20'; maxGroupsInput.step = '1'; maxGroupsLabel.append(maxGroupsInput);
  const stopWordsLabel = el(document, 'label', '', '自定义忽略词（每行一个或用逗号分隔）');
  const stopWordsInput = el(document, 'textarea'); stopWordsInput.id = 'clusterStopWords'; stopWordsInput.rows = 2;
  stopWordsInput.placeholder = '例如：dot\nagent'; stopWordsInput.spellcheck = false; stopWordsLabel.append(stopWordsInput);
  const applyClustering = el(document, 'button', 'quiet-button', '应用到当前页面'); applyClustering.type = 'button'; applyClustering.id = 'applyClustering';
  configCluster.append(maxGroupsLabel, stopWordsLabel, applyClustering);
  const shareWarning = el(document, 'p', 'share-warning'); shareWarning.id = 'shareWarning';
  const configLabel = el(document, 'label', 'config-text-label', '完整配置（包含凭据，请谨慎分享）');
  const configText = el(document, 'textarea'); configText.id = 'configText'; configText.rows = 8;
  configText.spellcheck = false; configText.autocomplete = 'off'; configText.setAttribute('aria-label', 'Git Pulse 共享配置');
  configLabel.append(configText);
  const consentLabel = el(document, 'label', 'check share-consent');
  const shareConsent = el(document, 'input'); shareConsent.id = 'shareConsent'; shareConsent.type = 'checkbox';
  consentLabel.append(shareConsent, document.createTextNode('我已了解接收者将获得这枚 Token 的实际权限，允许复制此配置'));
  const configStatus = el(document, 'p', 'config-status'); configStatus.id = 'configStatus'; configStatus.setAttribute('role', 'status');
  const configActions = el(document, 'div', 'config-actions');
  const pasteConfig = el(document, 'button', 'quiet-button', '从剪贴板粘贴'); pasteConfig.type = 'button'; pasteConfig.id = 'pasteConfig';
  const importConfig = el(document, 'button', 'quiet-button', '导入为仓库卡'); importConfig.type = 'button'; importConfig.id = 'importConfig';
  const copyConfig = el(document, 'button', 'primary', '复制配置'); copyConfig.type = 'button'; copyConfig.id = 'copyConfig';
  configActions.append(pasteConfig, importConfig, copyConfig);
  configDialog.append(configHeader, configCluster, shareWarning, configLabel, consentLabel, configStatus, configActions);
  document.body.append(configDialog);

  function requireStores() {
    if (!profiles || !credentials) fail(storageError || '浏览器本地存储不可用，请取消保存后连接');
  }
  function legacyVault() { try { return storage?.getItem(LEGACY_VAULT) || null; } catch { return null; } }
  function linkedCount(id, records = profiles?.list() || []) { return records.filter(profile => profile.credentialId === id).length; }
  function protectionText(auth) { return auth?.mode === 'password' ? '口令加密' : auth?.mode === 'plain' ? '明文保存' : '匿名只读'; }
  function currentCredential() {
    if (credentialSelect.value === INLINE_CREDENTIAL) return inlineAuth ? { id: '', label: '旧配置中的 Token', auth: inlineAuth } : null;
    if (!credentialSelect.value) return null;
    requireStores();
    const value = credentials.get(credentialSelect.value);
    if (!value) fail('关联的 Token 已不存在，请重新选择凭据');
    return value;
  }
  function cachedToken(credential) {
    if (!credential?.id) return '';
    if (sessionVersions.get(credential.id) !== credential.updatedAt) {
      sessionTokens.delete(credential.id); sessionVersions.delete(credential.id); return '';
    }
    return sessionTokens.get(credential.id) || '';
  }
  function rememberSession(credential, token) {
    if (!credential?.id || !token) return;
    sessionTokens.set(credential.id, token); sessionVersions.set(credential.id, credential.updatedAt);
  }
  function clearInputs() { tokenInput.value = ''; passwordInput.value = ''; }
  function checkEpoch(id) { if (id !== epoch || disposed) throw new DOMException('连接操作已取消', 'AbortError'); }
  function settingsNow() { return validateSettings(getSettings()); }
  function setBusy(value) {
    busy = value;
    for (const input of [repoInput, credentialSelect, credentialLabel, tokenInput, passwordInput, rememberInput, encryptSaved, reusePassword]) input.disabled = value;
    submitButton.disabled = value; unlockButton.disabled = value; forgetButton.disabled = value;
    if (!value) {
      try { syncAuthControls(); }
      catch (error) { authError.textContent = safeMessage(error); }
    }
    authForm.setAttribute('aria-busy', String(value));
  }
  function buildCredentialOptions(force = false) {
    if (!credentials || !profiles) return;
    const list = credentials.list(), repoList = profiles.list();
    for (const item of list) cachedToken(item);
    const signature = JSON.stringify(list.map(item => [item.id, item.label, item.auth.mode, item.updatedAt, linkedCount(item.id, repoList)]));
    if (!force && signature === credentialSignature) return;
    credentialSignature = signature;
    const selected = credentialSelect.value;
    const fragment = document.createDocumentFragment();
    const fresh = el(document, 'option', '', '新建 Token 凭据'); fresh.value = ''; fragment.append(fresh);
    for (const item of list) {
      const option = el(document, 'option', '', `${item.label} · ${protectionText(item.auth)} · 关联 ${linkedCount(item.id, repoList)} 个仓库`);
      option.value = item.id; fragment.append(option);
    }
    if (inlineAuth) {
      const inline = el(document, 'option', '', '此仓库的旧配置凭据'); inline.value = INLINE_CREDENTIAL; fragment.append(inline);
    }
    credentialSelect.replaceChildren(fragment);
    if ([...credentialSelect.options].some(option => option.value === selected)) credentialSelect.value = selected;
  }
  function syncAuthControls() {
    if (busy) return;
    let credential = null;
    try { credential = currentCredential(); } catch (error) { authError.textContent = safeMessage(error); }
    const existing = Boolean(credential);
    tokenInput.disabled = existing;
    tokenLabel.hidden = existing;
    encryptSaved.disabled = !rememberInput.checked;
    const needsUnlock = credential?.auth.mode === 'password' && !cachedToken(credential);
    const needsSavePassword = rememberInput.checked && encryptSaved.checked && (!existing || credential.auth.mode !== 'password');
    passwordLabel.hidden = !(needsUnlock || needsSavePassword || credential?.auth.mode === 'password');
    reuseLabel.hidden = passwordLabel.hidden;
    passwordInput.placeholder = defaultPassword && reusePassword.checked ? '已启用本次会话口令，可留空复用' : '保存新加密凭据时至少 12 个字符';
    plainWarning.hidden = !rememberInput.checked || encryptSaved.checked;
    const oldVault = legacyVault();
    unlockButton.hidden = !(credential?.auth.mode === 'password' || (!credential && oldVault));
    unlockButton.textContent = '解锁已保存凭据';
    unlockButton.dataset.legacy = String(!credential && Boolean(oldVault));
    savedNote.hidden = !(existing || oldVault);
    if (existing) {
      savedNote.textContent = credential.auth.mode === 'password'
        ? cachedToken(credential) ? '这枚凭据已在本次页面会话解锁。锁定会清除解锁缓存。' : '输入本地口令解锁这枚 Token，再只读连接目标仓库。'
        : '这枚 Token 以明文保存在此浏览器，连接时可以直接复用。';
      const count = credential.id ? linkedCount(credential.id) : 1;
      credentialHint.textContent = `关联 ${count} 个仓库；授权范围由 GitHub 决定。修改凭据名称或保护方式会同步影响这些仓库卡。`;
    } else {
      savedNote.textContent = oldVault ? '检测到旧版加密凭据，可用原口令解锁。旧版凭据不会自动删除。' : '';
      credentialHint.textContent = '一个 Token 可以关联多个仓库，无需重复粘贴。';
    }
    forgetButton.disabled = !(selectedProfileId || oldVault);
    forgetButton.textContent = selectedProfileId ? '移除这张仓库卡' : '删除旧版本地凭据';
  }
  function closeAuthSuccess() {
    clearInputs(); internalClose = true; authDialog.close();
  }
  function cancelAuth() {
    const wasBusy = busy; epoch++;
    clearInputs(); inlineAuth = null; setBusy(false);
    internalClose = authDialog.open; if (authDialog.open) authDialog.close();
    if (wasBusy) onDisconnect();
  }

  function persistConnection({ profileId, repo, settings, credential, auth, label, imported = false }) {
    requireStores();
    let savedCredential = credential?.id ? credential : null, created = false, changed = false;
    try {
      if (auth.mode !== 'none') {
        if (savedCredential) {
          if (savedCredential.label !== label || JSON.stringify(savedCredential.auth) !== JSON.stringify(auth)) {
            savedCredential = credentials.save({ id: savedCredential.id, label, auth }); changed = true;
          }
        } else { savedCredential = credentials.save({ label, auth }); created = true; }
      }
      const existing = profileId ? profiles.get(profileId) : null;
      const profileLabel = imported ? titleFor(`导入 · ${repo}`, repo.slice(0, 120))
        : existing && !existing.label.startsWith('导入 · ') ? existing.label : titleFor(repo);
      const profile = profiles.save({ ...(profileId ? { id: profileId } : {}), label: profileLabel, repo, settings,
        ...(savedCredential ? { credentialId: savedCredential.id } : { credentialId: null, auth: { mode: 'none' } }) });
      return { profile, credential: savedCredential };
    } catch (error) {
      // Preserve working shared credentials if saving the repository card fails.
      try {
        if (created && savedCredential) credentials.remove(savedCredential.id);
        else if (changed && credential) credentials.save(credential);
      } catch { /* Report the original storage error without exposing data. */ }
      throw error;
    }
  }

  async function connectFromForm(forceLegacy = false) {
    if (busy || disposed) return;
    const id = ++epoch;
    const selectedId = selectedProfileId;
    const remember = rememberInput.checked;
    const encrypt = encryptSaved.checked;
    const reuse = reusePassword.checked;
    const enteredPassword = passwordInput.value;
    const password = enteredPassword || (reuse ? defaultPassword : '');
    const label = titleFor(credentialLabel.value);
    let credential = null, token = '', auth = { mode: 'none' }, repo = repoInput.value.trim();
    let connectionVerified = false;
    authError.textContent = ''; setBusy(true);
    try {
      if (remember) requireStores();
      credential = forceLegacy ? null : currentCredential();
      if (forceLegacy) {
        const vault = legacyVault();
        if (!vault) fail('没有可解锁的旧版凭据');
        if (!password) fail('请输入旧版本地解锁口令');
        const decoded = await decryptVault(vault, password); checkEpoch(id);
        repo ||= decoded.repo; token = decoded.token; auth = { mode: 'password', vault };
      } else if (credential) {
        auth = credential.auth;
        if (auth.mode === 'plain') token = auth.token;
        else if (!enteredPassword && cachedToken(credential)) token = cachedToken(credential);
        else {
          if (!password) fail('请输入本地解锁口令');
          const decoded = await decryptVault(auth.vault, password); checkEpoch(id); token = decoded.token;
        }
      } else token = tokenInput.value.trim();
      const safeRepo = validRepo(repo);
      if (!safeRepo) fail('仓库应为 owner/repository');
      repo = decodeURIComponent(safeRepo);
      repoInput.value = repo;
      if (token) {
        token = validateAuth({ mode: 'plain', token }).token;
        if (!window.isSecureContext) fail('请通过可信 HTTPS 或 localhost 使用 Token');
      }
      if (!token) auth = { mode: 'none' };
      else if (remember) {
        if (encrypt) {
          if (auth.mode !== 'password') {
            if (password.length < 12) fail('解锁口令至少 12 个字符');
            const vault = await encryptVault({ repo, token }, password); checkEpoch(id);
            auth = { mode: 'password', vault };
          }
        } else auth = { mode: 'plain', token };
      }
      const profileForSettings = selectedId && profiles ? profiles.get(selectedId) : null;
      const connection = getConnection() || {};
      const matchesProfile = profileForSettings && sameRepo(profileForSettings.repo, repo);
      const matchesActive = connection.connected && sameRepo(connection.repo, repo) && activeProfileId === selectedId;
      const settings = matchesProfile && !matchesActive ? validateSettings(profileForSettings.settings) : settingsNow();
      // Branch attention belongs to one repository. A reused token does not
      // carry an unrelated repository's branch names or visibility choices.
      if (!matchesProfile && (!connection.connected || !sameRepo(connection.repo, repo))) settings.flow.branchRules = [];
      checkEpoch(id);
      await onConnect({ repo, token }); checkEpoch(id); connectionVerified = true;
      applySettings(settings);
      const appliedSettings = settingsNow();
      let saved = null;
      if (remember) saved = persistConnection({ profileId: selectedId, repo, settings: appliedSettings, credential, auth,
        label: credentialLabel.value.trim() ? label : credential?.label || titleFor(`${repo.split('/')[0]} · GitHub Token`) });
      checkEpoch(id);
      const selectedProfile = selectedId && profiles ? profiles.get(selectedId) : null;
      const openedSavedAuth = selectedProfile && sameRepo(selectedProfile.repo, repo) && (
        credential?.id && selectedProfile.credentialId === credential.id ||
        !credential?.id && !selectedProfile.credentialId && selectedProfile.auth?.mode === 'none' && !token ||
        !credential?.id && selectedProfile.auth?.mode === 'password' && selectedProfile.auth.vault === auth.vault);
      activeProfileId = saved?.profile.id || (openedSavedAuth ? selectedId : '');
      activeCredentialId = saved?.credential?.id || credential?.id || '';
      if (saved?.profile.id) { importedIds.delete(saved.profile.id); selectedProfileId = saved.profile.id; }
      rememberSession(saved?.credential || credential, token);
      if (reuse && password) defaultPassword = password;
      if (!reuse) defaultPassword = '';
      closeAuthSuccess();
    } catch (error) {
      if (id !== epoch || error?.name === 'AbortError') return;
      if (error?.http === 401 || error?.name === 'OperationError') {
        if (credential?.id) { sessionTokens.delete(credential.id); sessionVersions.delete(credential.id); }
      }
      if (connectionVerified) onDisconnect();
      authError.textContent = safeMessage(error);
    } finally { if (id === epoch) { setBusy(false); refresh(); } }
  }

  function openProfile(profileId = '', autoConnect = false) {
    if (disposed) return;
    if (busy) cancelAuth();
    epoch++; selectedProfileId = profileId; inlineAuth = null; authError.textContent = ''; clearInputs();
    rememberInput.checked = true; encryptSaved.checked = true; reusePassword.checked = Boolean(defaultPassword);
    credentialLabel.value = ''; credentialSelect.value = '';
    let profile = null;
    try {
      if (profileId) { requireStores(); profile = profiles.get(profileId); if (!profile) fail('这张仓库卡已不存在'); }
      if (profile) {
        repoInput.value = profile.repo;
        if (!profile.credentialId && profile.auth?.mode !== 'none') inlineAuth = profile.auth;
      } else repoInput.value = getConnection()?.repo || '';
      buildCredentialOptions(true);
      if (profile?.credentialId) {
        if (!credentials.get(profile.credentialId)) fail('关联的 Token 已不存在，请重新选择凭据');
        credentialSelect.value = profile.credentialId;
      }
      else if (inlineAuth) credentialSelect.value = INLINE_CREDENTIAL;
      const credential = currentCredential();
      if (credential) { credentialLabel.value = credential.label; encryptSaved.checked = credential.auth.mode === 'password'; }
      syncAuthControls();
      if (!authDialog.open) authDialog.showModal();
      if (credential?.auth.mode === 'password' && !cachedToken(credential) && !defaultPassword) passwordInput.focus();
      else repoInput.focus();
      if (autoConnect && profile && (profile.auth?.mode === 'none' || credential?.auth.mode === 'plain' || cachedToken(credential) || defaultPassword)) void connectFromForm();
    } catch (error) {
      credentialSelect.value = ''; tokenInput.disabled = false; tokenLabel.hidden = false;
      authError.textContent = safeMessage(error);
      if (!authDialog.open) authDialog.showModal();
    }
  }
  function open() {
    const connection = getConnection();
    let profile = null;
    try {
      if (profiles && connection?.repo) {
        const active = activeProfileId ? profiles.get(activeProfileId) : null;
        profile = active && sameRepo(active.repo, connection.repo) ? active : profiles.list().find(item => sameRepo(item.repo, connection.repo));
      }
    }
    catch (error) { cardsNotice.textContent = safeMessage(error); }
    openProfile(profile?.id || '');
  }

  function refresh() {
    if (disposed) return;
    try {
      requireStores();
      const list = profiles.list(), tokenList = credentials.list();
      const credentialMap = new Map(tokenList.map(item => [item.id, item]));
      for (const item of tokenList) cachedToken(item);
      const connection = getConnection() || {};
      const signature = JSON.stringify([list.map(item => [item.id, item.label, item.repo, item.credentialId || '', item.auth?.mode, item.updatedAt]),
        tokenList.map(item => [item.id, item.label, item.auth.mode, item.updatedAt]), connection.connected && !busy ? connection.repo : '', activeProfileId, [...importedIds]]);
      if (signature !== cardSignature) {
        cardSignature = signature;
        const fragment = document.createDocumentFragment();
        for (const profile of list) {
          const card = el(document, 'article', 'saved-profile'); card.dataset.profileId = profile.id;
          const active = Boolean(connection.connected && !busy && profile.id === activeProfileId && sameRepo(profile.repo, connection.repo));
          card.classList.toggle('is-active', active);
          const credential = profile.credentialId ? credentialMap.get(profile.credentialId) : null;
          const auth = credential?.auth || profile.auth || { mode: 'none' };
          const openCard = el(document, 'button', 'saved-profile-open'); openCard.type = 'button';
          openCard.append(el(document, 'span', 'saved-profile-icon', '↗'), el(document, 'strong', '', profile.repo));
          openCard.setAttribute('aria-label', `打开仓库 ${profile.repo}`);
          openCard.onclick = () => openProfile(profile.id, true);
          const details = el(document, 'p', 'saved-profile-meta');
          details.textContent = profile.credentialId && !credential ? '关联 Token 已不存在，请重新选择'
            : `${credential?.label || (auth.mode === 'none' ? '公开仓库' : '旧配置凭据')} · ${protectionText(auth)}${credential ? ` · 关联 ${linkedCount(credential.id, list)} 个仓库` : ''}`;
          const status = el(document, 'span', 'saved-profile-state', active ? '当前已连接'
            : importedIds.has(profile.id) || profile.label.startsWith('导入 · ') ? '已导入 · 待连接验证' : auth.mode === 'password' && !cachedToken(credential) ? '点击解锁' : '点击打开');
          const actions = el(document, 'div', 'saved-profile-actions');
          const share = el(document, 'button', 'text-button saved-profile-share', '分享'); share.type = 'button'; share.setAttribute('aria-label', `分享仓库 ${profile.repo} 的配置`);
          share.onclick = () => openShare(profile.id);
          const remove = el(document, 'button', 'text-button saved-profile-remove', '移除'); remove.type = 'button'; remove.setAttribute('aria-label', `移除仓库 ${profile.repo} 的卡片`);
          remove.onclick = () => removeProfile(profile.id);
          actions.append(status, share, remove); card.append(openCard, details, actions); fragment.append(card);
        }
        if (!list.length) fragment.append(el(document, 'p', 'saved-profiles-empty', '保存仓库后，下次从这里直接打开。一个 Token 可以关联多个仓库。'));
        cards.replaceChildren(fragment);
      }
      cardsNotice.textContent = '凭据仅在当前浏览器使用；锁定会清除本次会话的解锁缓存。';
      if (!busy) buildCredentialOptions();
    } catch (error) { cardsNotice.textContent = safeMessage(error); }
  }
  function removeProfile(profileId) {
    try {
      requireStores();
      const profile = profiles.get(profileId);
      if (!profile) return false;
      if (!window.confirm('移除这张仓库卡？共用 Token 会保留，其他仓库卡不受影响。')) return false;
      profiles.remove(profileId); importedIds.delete(profileId);
      if (activeProfileId === profileId) {
        epoch++; activeProfileId = ''; activeCredentialId = '';
        if (profile.credentialId) { sessionTokens.delete(profile.credentialId); sessionVersions.delete(profile.credentialId); }
        onDisconnect();
      }
      if (selectedProfileId === profileId) selectedProfileId = '';
      cardSignature = ''; refresh();
      return true;
    } catch (error) { cardsNotice.textContent = safeMessage(error); return false; }
  }

  function setConfigWarning(bundle) {
    const mode = bundle?.auth?.mode;
    shareWarning.dataset.protection = mode || 'none';
    shareWarning.textContent = mode === 'plain'
      ? '此配置包含明文 Token。接收者无需口令就能使用这枚 Token 的全部实际 GitHub 权限，可能包括其他私有仓库；配置里的仓库名不会限制 Token 权限。导入后也会明文保存于当前浏览器。'
      : mode === 'password'
        ? '此配置包含加密 Token。拿到配置并获得解锁口令的人，可使用这枚 Token 的全部实际 GitHub 权限，可能包括其他私有仓库；配置里的仓库名不会限制 Token 权限。口令不包含在配置中。'
        : '这是匿名仓库配置，不包含 Token。带凭据的配置会同时授予接收者那枚 Token 的实际权限。';
    shareWarning.textContent += ' 设置过分支关注规则时，配置也包含对应分支名与暂不关注的提交编号。';
  }
  function updateConfigValidity({ resetConsent = false } = {}) {
    if (resetConsent) shareConsent.checked = false;
    try {
      shareBundle = parseConfig(configText.value);
      setConfigWarning(shareBundle); importConfig.disabled = false;
      copyConfig.disabled = !shareConsent.checked;
    } catch (error) {
      shareBundle = null; importConfig.disabled = true; copyConfig.disabled = true;
      setConfigWarning(null);
      if (configText.value.trim()) configStatus.textContent = safeMessage(error);
    }
  }
  function setClusteringFields(settings) {
    maxGroupsInput.value = String(settings.clustering.maxGroups);
    stopWordsInput.value = settings.clustering.stopWords.join('\n');
  }
  function closeConfigDialog() {
    configEpoch++; shareBundle = null; configText.value = ''; shareConsent.checked = false;
    copyConfig.disabled = true; importConfig.disabled = true; configStatus.textContent = '';
    if (configDialog.open) configDialog.close();
  }
  function showConfig(bundle = null) {
    configEpoch++; configStatus.textContent = ''; shareConsent.checked = false;
    shareBundle = bundle;
    configText.value = bundle ? serializeConfig(bundle) : '';
    setClusteringFields(bundle ? validateSettings({ view: bundle.view, interval: bundle.interval, clustering: bundle.clustering, flow: bundle.flow }) : settingsNow());
    updateConfigValidity();
    if (!configDialog.open) configDialog.showModal();
    if (!bundle) configText.focus();
  }
  function openShare(profileId = '') {
    if (disposed) return;
    try {
      let repo, settings, auth;
      if (profileId) {
        requireStores(); const profile = profiles.get(profileId);
        if (!profile) fail('这张仓库卡已不存在');
        repo = profile.repo; settings = profile.settings; auth = resolveProfileAuth(profile, credentials);
      } else {
        const connection = getConnection() || {};
        if (!connection.repo) { showConfig(); configStatus.textContent = '可以粘贴配置导入，或连接仓库后生成分享配置。'; return; }
        repo = connection.repo; settings = settingsNow(); auth = { mode: 'none' };
        const credential = activeCredentialId && credentials ? credentials.get(activeCredentialId) : null;
        if (credential && connection.token && (credential.auth.mode === 'plain' && credential.auth.token === connection.token || cachedToken(credential) === connection.token)) auth = credential.auth;
        else if (connection.token) auth = { mode: 'plain', token: connection.token };
        else if (activeProfileId && profiles) {
          const profile = profiles.get(activeProfileId);
          if (profile && sameRepo(profile.repo, repo)) {
            auth = resolveProfileAuth(profile, credentials);
            if (!connection.connected) settings = profile.settings;
          }
        }
      }
      showConfig(validateConfig({ app: 'git-pulse', version: 1, repo, ...settings, auth }));
    } catch (error) { showConfig(); configStatus.textContent = safeMessage(error); }
  }

  authForm.addEventListener('submit', onSubmit);
  function onSubmit(event) { event.preventDefault(); void connectFromForm(); }
  closeAuthButton.onclick = cancelAuth;
  unlockButton.onclick = () => void connectFromForm(unlockButton.dataset.legacy === 'true');
  forgetButton.onclick = () => {
    if (busy) return;
    if (selectedProfileId) { if (removeProfile(selectedProfileId)) cancelAuth(); return; }
    if (!legacyVault() || !window.confirm('删除旧版保存在本浏览器的加密凭据？这不会撤销 GitHub Token，也不会删除新的仓库卡。')) return;
    try { storage.removeItem(LEGACY_VAULT); clearInputs(); syncAuthControls(); }
    catch { authError.textContent = '无法删除旧版本地凭据'; }
  };
  function authCancel(event) { event.preventDefault(); cancelAuth(); }
  function authClosed() { if (internalClose) { internalClose = false; return; } cancelAuth(); }
  authDialog.addEventListener('cancel', authCancel); authDialog.addEventListener('close', authClosed);
  credentialSelect.onchange = () => {
    clearInputs(); authError.textContent = '';
    try {
      const credential = currentCredential();
      credentialLabel.value = credential?.label || '';
      encryptSaved.checked = credential ? credential.auth.mode === 'password' : true;
      syncAuthControls();
    } catch (error) { authError.textContent = safeMessage(error); }
  };
  rememberInput.onchange = syncAuthControls; encryptSaved.onchange = syncAuthControls;
  reusePassword.onchange = () => { if (!reusePassword.checked) defaultPassword = ''; syncAuthControls(); };
  addButton.onclick = () => openProfile();
  importButton.onclick = () => showConfig();
  closeConfig.onclick = closeConfigDialog;
  const configCancel = event => { event.preventDefault(); closeConfigDialog(); };
  configDialog.addEventListener('cancel', configCancel);
  configDialog.addEventListener('close', () => { shareBundle = null; configText.value = ''; shareConsent.checked = false; configEpoch++; });
  configText.oninput = () => { configStatus.textContent = ''; updateConfigValidity({ resetConsent: true }); };
  shareConsent.onchange = () => updateConfigValidity();
  pasteConfig.onclick = async () => {
    const id = configEpoch;
    try {
      const text = await window.navigator.clipboard.readText();
      if (id !== configEpoch || !configDialog.open) return;
      configText.value = text; updateConfigValidity({ resetConsent: true });
      configStatus.textContent = shareBundle ? '配置已粘贴并验证，点击“导入为仓库卡”后再连接。' : '请检查配置格式；粘贴不会自动连接 GitHub。';
    } catch { if (id === configEpoch) configStatus.textContent = '浏览器未允许读取剪贴板，请直接粘贴到文本框。'; }
  };
  copyConfig.onclick = async () => {
    if (!shareConsent.checked) { configStatus.textContent = '请先确认 Token 实际权限的分享提示。'; return; }
    const id = configEpoch;
    try {
      const bundle = parseConfig(configText.value), text = serializeConfig(bundle);
      await window.navigator.clipboard.writeText(text);
      if (id !== configEpoch) return;
      configStatus.textContent = bundle.auth.mode === 'password' ? '已复制包含加密 Token 的配置。解锁口令不在配置里。'
        : bundle.auth.mode === 'plain' ? '已复制包含明文 Token 的配置，请仅交给你信任的接收者。' : '已复制匿名仓库配置。';
    } catch (error) {
      if (id !== configEpoch) return;
      configStatus.textContent = error?.name === 'ConfigError' ? safeMessage(error) : '浏览器未允许复制，请选中文本手动复制。';
    }
  };
  importConfig.onclick = () => {
    try {
      const bundle = parseConfig(configText.value);
      const settings = validateSettings({ view: bundle.view, interval: bundle.interval, clustering: bundle.clustering, flow: bundle.flow });
      requireStores();
      const saved = persistConnection({ repo: bundle.repo, settings, auth: bundle.auth,
        label: titleFor(`导入 Token · ${bundle.repo.split('/')[0]}`), imported: true });
      importedIds.add(saved.profile.id);
      const connection = getConnection() || {};
      if (busy) cancelAuth();
      if (connection.repo && !sameRepo(connection.repo, bundle.repo)) onDisconnect();
      // A different repository stays in its pending card until opened. Its
      // branch names must not become the current repository's share settings.
      if (connection.connected && sameRepo(connection.repo, bundle.repo)) applySettings(settings);
      cardSignature = ''; refresh();
      configStatus.textContent = bundle.auth.mode === 'password' ? '已导入为待验证仓库卡。点击仓库卡并输入口令后才会连接 GitHub。'
        : '已导入为待验证仓库卡。点击仓库卡后才会连接 GitHub。';
      importConfig.disabled = true;
    } catch (error) { configStatus.textContent = safeMessage(error); }
  };
  applyClustering.onclick = () => {
    try {
      const stopWords = stopWordsInput.value.split(/[\n,，]/u).map(value => value.trim()).filter(Boolean);
      const settings = validateSettings({ ...settingsNow(), clustering: { maxGroups: Number(maxGroupsInput.value), stopWords } });
      applySettings(settings);
      if (shareBundle) {
        shareBundle = validateConfig({ ...shareBundle, ...settings });
        configText.value = serializeConfig(shareBundle);
      }
      updateConfigValidity({ resetConsent: true });
      configStatus.textContent = '词语分组设置已应用到当前页面；复制前需要重新确认分享权限。';
    } catch (error) { configStatus.textContent = safeMessage(error); }
  };

  function saveCurrentSettings(settings = settingsNow()) {
    const connection = getConnection() || {};
    if (busy || !activeProfileId || !connection.connected || !profiles) return false;
    try {
      const profile = profiles.get(activeProfileId);
      if (!profile || !sameRepo(profile.repo, connection.repo)) return false;
      const next = validateSettings(settings);
      if (JSON.stringify(profile.settings) === JSON.stringify(next)) return true;
      profiles.save({ ...profile, settings: next });
      cardSignature = ''; refresh();
      return true;
    } catch (error) {
      cardsNotice.textContent = '当前显示已更新，仓库设置未能保存。' + safeMessage(error);
      return false;
    }
  }

  function lock() {
    epoch++; configEpoch++; defaultPassword = ''; sessionTokens.clear(); sessionVersions.clear();
    activeProfileId = ''; activeCredentialId = ''; inlineAuth = null; selectedProfileId = '';
    clearInputs(); reusePassword.checked = false; shareBundle = null; configText.value = ''; shareConsent.checked = false;
    configStatus.textContent = ''; copyConfig.disabled = true; importConfig.disabled = true;
    authError.textContent = ''; setBusy(false);
    internalClose = true; if (authDialog.open) authDialog.close(); else internalClose = false;
    if (configDialog.open) configDialog.close();
    cardSignature = ''; refresh();
  }
  const pageHide = () => lock(); window.addEventListener('pagehide', pageHide);
  refresh(); syncAuthControls();
  return { open, openShare, refresh, lock, saveCurrentSettings,
    destroy() {
      lock(); disposed = true; authForm.removeEventListener('submit', onSubmit);
      authDialog.removeEventListener('cancel', authCancel); authDialog.removeEventListener('close', authClosed);
      window.removeEventListener('pagehide', pageHide); configDialog.remove(); host.replaceChildren();
      for (const node of [credentialPicker, credentialHint, credentialLabelWrap, encryptLabel, reuseLabel, plainWarning]) node.remove();
    } };
}
