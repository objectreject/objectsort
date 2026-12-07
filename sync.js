// ── CLOUD SYNC (Supabase) ──
const SUPABASE_URL = 'https://iwwhzokdfsfrrmetdtjs.supabase.co';
const SUPABASE_KEY = 'sb_publishable_XLLeJN_KZmJU1MUSNh-s_Q_g6TyUYH2';
const K_SYNC_HASH = 'objectsort_sync_hash';
const K_SYNC_REMOTE_AT = 'objectsort_sync_remote_at';
const K_LOCAL_CHANGED = 'objectsort_local_changed_at';

let sb = null;
try {
  // implicit flow keeps Supabase's login callback in the URL hash, away from Spotify's ?code= callback
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true }
  });
} catch (e) { console.warn('[sync] unavailable:', e); }

let syncUser = null;
let _syncTimer = null;
let _pushing = false;
let _pushAgain = false;
let _applyingRemote = false;
let _syncState = 'off';
let _syncDetail = '';

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h);
}

function syncPayload() {
  return {
    genres, tags, genreMappings, trackMeta,
    flagged: [...flagged], removed: [...removedIds],
    unavailable: [...unavailableIds], takenDown: [...takenDownIds]
  };
}

function hasLocalData() {
  return genres.length > 0 || Object.keys(tags).length > 0 || Object.keys(trackMeta).length > 0;
}

function scheduleSync() {
  if (_applyingRemote) return;
  const h = hashStr(JSON.stringify(syncPayload()));
  if (h === localStorage.getItem(K_SYNC_HASH)) return;
  localStorage.setItem(K_LOCAL_CHANGED, String(Date.now()));
  if (!syncUser) return;
  setSyncStatus('saving');
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(() => { _syncTimer = null; pushSync(); }, 2000);
}

const K_REMOTE_COUNT = 'objectsort_sync_remote_count';
let _pulledOnce = false;

// Rough size of a save: tracks with tags plus tracks with year/country/energy.
function saveCount(d) {
  const tagged = Object.values(d.tags || {}).filter(a => a && a.length).length;
  const meta = Object.values(d.trackMeta || {}).filter(m => m && (m.year || m.energy || (m.countries && m.countries.length))).length;
  return tagged + meta;
}
function isBigLoss(from, to) { return from - to >= 10 && to < from * 0.95; }

async function pushSync() {
  if (!sb || !syncUser) return;
  if (!_pulledOnce) { pullSync(); return; }
  if (_pushing) { _pushAgain = true; return; }
  const payload = syncPayload();
  const localCount = saveCount(payload);
  const remoteCount = Number(localStorage.getItem(K_REMOTE_COUNT) || 0);
  if (isBigLoss(remoteCount, localCount) && !confirm(
    `This device has less tagging data (${localCount}) than your cloud save (${remoteCount}).\n\n` +
    `OK: upload anyway and replace the cloud save.\nCancel: keep the cloud save and load it here.`
  )) { await loadCloudSave(); return; }
  _pushing = true;
  setSyncStatus('saving');
  const h = hashStr(JSON.stringify(payload));
  try {
    const { data, error } = await sb.from('saves')
      .upsert({ user_id: syncUser.id, data: payload, updated_at: new Date().toISOString() })
      .select('updated_at').single();
    if (error) throw error;
    localStorage.setItem(K_SYNC_HASH, h);
    localStorage.setItem(K_SYNC_REMOTE_AT, data.updated_at);
    localStorage.setItem(K_REMOTE_COUNT, String(localCount));
    if (hashStr(JSON.stringify(syncPayload())) === h) localStorage.removeItem(K_LOCAL_CHANGED);
    else _pushAgain = true;
    setSyncStatus('synced');
  } catch (e) {
    console.error('[sync] push failed:', e);
    setSyncStatus(navigator.onLine ? 'error' : 'offline', e.message || String(e));
  }
  _pushing = false;
  if (_pushAgain) { _pushAgain = false; pushSync(); }
}

async function fetchCloudSave() {
  const { data: row, error } = await sb.from('saves').select('data, updated_at').maybeSingle();
  if (error) throw error;
  return row;
}

async function loadCloudSave() {
  try {
    const row = await fetchCloudSave();
    if (row) applyRemoteSave(row);
  } catch (e) {
    console.error('[sync] load failed:', e);
    setSyncStatus(navigator.onLine ? 'error' : 'offline', e.message || String(e));
  }
}

// Replaces local data with the cloud save, asking first if that would drop a lot of tagging.
async function applyRemoteSafely(row) {
  const localCount = saveCount(syncPayload());
  const cloudCount = saveCount(row.data || {});
  if (isBigLoss(localCount, cloudCount)) {
    const useCloud = confirm(
      `Your cloud save has less tagging data (${cloudCount}) than this device (${localCount}).\n\n` +
      `OK: use the cloud save. This device's data is downloaded as a backup file first.\n` +
      `Cancel: keep this device's data and upload it to the cloud.`
    );
    if (!useCloud) { localStorage.setItem(K_REMOTE_COUNT, '0'); await pushSync(); return; }
    downloadBackup();
  }
  applyRemoteSave(row);
}

async function pullSync() {
  if (!sb || !syncUser || _syncTimer || _pushing) return;
  try {
    const row = await fetchCloudSave();
    _pulledOnce = true;
    const localChanged = localStorage.getItem(K_LOCAL_CHANGED);
    const lastRemote = localStorage.getItem(K_SYNC_REMOTE_AT);
    if (!row) {
      if (hasLocalData()) await pushSync(); else setSyncStatus('synced');
      return;
    }
    localStorage.setItem(K_REMOTE_COUNT, String(saveCount(row.data || {})));
    if (row.updated_at === lastRemote) {
      if (localChanged) await pushSync(); else setSyncStatus('synced');
      return;
    }
    if (!hasLocalData()) { applyRemoteSave(row); return; }
    if (!localChanged) { await applyRemoteSafely(row); return; }
    if (!lastRemote) {
      const useCloud = confirm(
        `Both this device and your cloud save (updated ${new Date(row.updated_at).toLocaleString()}) have tags.\n` +
        `This device: ${saveCount(syncPayload())} · Cloud: ${saveCount(row.data || {})}\n\n` +
        `OK: use the cloud save. This device's data is downloaded as a backup file first.\n` +
        `Cancel: keep this device's data and replace the cloud save.`
      );
      if (useCloud) { downloadBackup(); applyRemoteSave(row); } else await pushSync();
      return;
    }
    if (Date.parse(row.updated_at) > Number(localChanged)) await applyRemoteSafely(row);
    else await pushSync();
  } catch (e) {
    console.error('[sync] pull failed:', e);
    setSyncStatus(navigator.onLine ? 'error' : 'offline', e.message || String(e));
  }
}

function applyRemoteSave(row) {
  const d = row.data || {};
  _applyingRemote = true;
  try {
    genres = d.genres || [];
    tags = d.tags || {};
    genreMappings = d.genreMappings || {};
    trackMeta = d.trackMeta || {};
    flagged = new Set(d.flagged || []);
    removedIds = new Set(d.removed || []);
    unavailableIds = new Set(d.unavailable || []);
    takenDownIds = new Set(d.takenDown || []);
    tracks = tracks.filter(t => !removedIds.has(t.id));
    colorIdx = genres.length % COLORS.length;
    saveData();
  } finally {
    _applyingRemote = false;
  }
  localStorage.setItem(K_SYNC_HASH, hashStr(JSON.stringify(syncPayload())));
  localStorage.setItem(K_SYNC_REMOTE_AT, row.updated_at);
  localStorage.setItem(K_REMOTE_COUNT, String(saveCount(d)));
  localStorage.removeItem(K_LOCAL_CHANGED);
  renderGenreTree(); renderParentSelect(); renderSongList(); updateStats();
  if (selectedTrackId) renderCurrentTags();
  setSyncStatus('synced');
}

async function initSync() {
  if (!sb) { setSyncStatus('off'); return; }
  try {
    const { data: { session } } = await sb.auth.getSession();
    syncUser = session?.user || null;
    if (location.hash.includes('access_token')) history.replaceState(null, '', location.pathname);
    sb.auth.onAuthStateChange((event, session) => {
      const wasSignedIn = !!syncUser;
      syncUser = session?.user || null;
      if (event === 'SIGNED_IN' && !wasSignedIn) setTimeout(pullSync, 0);
      if (!syncUser) setSyncStatus('off');
      renderSyncModal();
    });
    if (syncUser) await pullSync(); else setSyncStatus('off');
  } catch (e) {
    console.error('[sync] init failed:', e);
    setSyncStatus('error', e.message || String(e));
  }
}

document.addEventListener('visibilitychange', () => {
  if (!syncUser) return;
  if (document.visibilityState === 'hidden' && _syncTimer) {
    clearTimeout(_syncTimer); _syncTimer = null; pushSync();
  } else if (document.visibilityState === 'visible') {
    pullSync();
  }
});
window.addEventListener('online', () => {
  if (!syncUser) return;
  if (localStorage.getItem(K_LOCAL_CHANGED)) pushSync(); else pullSync();
});

// ── SYNC UI ──
function setSyncStatus(state, detail = '') {
  _syncState = state; _syncDetail = detail;
  const el = document.getElementById('sync-status');
  if (el) {
    const labels = { off: 'Sync off', saving: 'Saving…', synced: 'Synced ✓', error: 'Sync error', offline: 'Offline' };
    el.textContent = labels[state] || '';
    el.style.color = state === 'error' ? '#e74c3c' : state === 'synced' ? '#666' : '#444';
    el.title = detail || 'Cloud sync';
  }
  renderSyncModal();
}

function showSyncModal() {
  document.getElementById('sync-modal').classList.add('open');
  renderSyncModal();
}
function hideSyncModal() {
  document.getElementById('sync-modal').classList.remove('open');
}

function renderSyncModal() {
  const body = document.getElementById('sync-body');
  if (!body || !document.getElementById('sync-modal').classList.contains('open')) return;
  body.innerHTML = '';
  const note = document.createElement('div');
  note.style.cssText = 'font-size:0.72rem;color:#555;margin-bottom:0.9rem;line-height:1.5';
  if (!sb) {
    note.textContent = 'Sync could not load. Check your connection and refresh.';
    body.appendChild(note); return;
  }
  if (!syncUser) {
    note.textContent = 'Sign in with your email to keep your tags in sync between devices. You\'ll get a sign-in link by email.';
    const input = document.createElement('input');
    input.type = 'email'; input.id = 'sync-email'; input.placeholder = 'you@example.com'; input.autocomplete = 'email';
    input.style.cssText = 'width:100%;box-sizing:border-box;background:#111;border:1px solid #2a2a2a;border-radius:6px;padding:0.5rem 0.7rem;color:#eee;font-size:0.85rem;outline:none;font-family:inherit;margin-bottom:0.5rem';
    input.onkeydown = e => { if (e.key === 'Enter') sendSyncLink(); };
    const btn = document.createElement('button');
    btn.className = 'btn-green btn-sm btn-full'; btn.textContent = 'Send sign-in link'; btn.onclick = sendSyncLink;
    const msg = document.createElement('div');
    msg.id = 'sync-msg'; msg.style.cssText = 'font-size:0.7rem;margin-top:0.5rem;color:#888';
    const codeRow = document.createElement('div');
    codeRow.id = 'sync-code-row'; codeRow.style.cssText = 'display:none;margin-top:0.8rem';
    const code = document.createElement('input');
    code.id = 'sync-code'; code.inputMode = 'numeric'; code.autocomplete = 'one-time-code'; code.placeholder = 'Code from email';
    code.style.cssText = input.style.cssText + ';letter-spacing:0.2em;text-align:center';
    code.onkeydown = e => { if (e.key === 'Enter') verifySyncCode(); };
    const verifyBtn = document.createElement('button');
    verifyBtn.className = 'btn-outline btn-sm btn-full'; verifyBtn.textContent = 'Sign in with code'; verifyBtn.onclick = verifySyncCode;
    codeRow.append(code, verifyBtn);
    body.append(note, input, btn, msg, codeRow);
    return;
  }
  const labels = { saving: 'Saving…', synced: 'All changes synced', error: 'Last sync failed: ' + _syncDetail, offline: 'Offline. Changes will sync when you reconnect.' };
  note.innerHTML = '';
  const who = document.createElement('div'); who.textContent = 'Signed in as ' + syncUser.email;
  const state = document.createElement('div'); state.style.marginTop = '0.3rem';
  state.textContent = labels[_syncState] || '';
  const last = localStorage.getItem(K_SYNC_REMOTE_AT);
  if (last && _syncState === 'synced') state.textContent += ' · ' + new Date(last).toLocaleString();
  note.append(who, state);
  const syncBtn = document.createElement('button');
  syncBtn.className = 'btn-outline btn-sm'; syncBtn.style.cssText = 'width:100%;margin-bottom:0.4rem';
  syncBtn.textContent = 'Sync now';
  syncBtn.onclick = () => localStorage.getItem(K_LOCAL_CHANGED) ? pushSync() : pullSync();
  const outBtn = document.createElement('button');
  outBtn.className = 'btn-outline btn-sm'; outBtn.style.cssText = 'width:100%';
  outBtn.textContent = 'Sign out of sync'; outBtn.onclick = signOutSync;
  body.append(note, syncBtn, outBtn);
}

async function sendSyncLink() {
  const email = document.getElementById('sync-email')?.value.trim();
  const msg = document.getElementById('sync-msg');
  if (!email) return;
  msg.style.color = '#888'; msg.textContent = 'Sending…';
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
  if (error) { msg.style.color = '#e74c3c'; msg.textContent = error.message; return; }
  msg.style.color = '#f59e0b';
  msg.textContent = 'Check your email. Enter the code below, or open the link in this browser.';
  document.getElementById('sync-code-row').style.display = 'block';
  document.getElementById('sync-code').focus();
}

async function verifySyncCode() {
  const email = document.getElementById('sync-email')?.value.trim();
  const token = document.getElementById('sync-code')?.value.replace(/\s/g, '');
  const msg = document.getElementById('sync-msg');
  if (!email || !token) return;
  msg.style.color = '#888'; msg.textContent = 'Signing in…';
  const { error } = await sb.auth.verifyOtp({ email, token, type: 'email' });
  if (error) { msg.style.color = '#e74c3c'; msg.textContent = error.message; }
}

async function signOutSync() {
  await sb.auth.signOut();
  syncUser = null;
  _pulledOnce = false;
  localStorage.removeItem(K_SYNC_HASH);
  localStorage.removeItem(K_SYNC_REMOTE_AT);
  localStorage.removeItem(K_REMOTE_COUNT);
  setSyncStatus('off');
}

document.getElementById('sync-modal')?.addEventListener('click', e => {
  if (e.target.id === 'sync-modal') hideSyncModal();
});
