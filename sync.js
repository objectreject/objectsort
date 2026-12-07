// ── CLOUD SAVE (Supabase) ──
// When signed in, the cloud is the source of truth. Each song and genre is its own row,
// and only rows that changed on this device are written, so devices never overwrite each other wholesale.
const SUPABASE_URL = 'https://iwwhzokdfsfrrmetdtjs.supabase.co';
const SUPABASE_KEY = 'sb_publishable_XLLeJN_KZmJU1MUSNh-s_Q_g6TyUYH2';

let sb = null;
try {
  // implicit flow keeps Supabase's login callback in the URL hash, away from Spotify's ?code= callback
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true }
  });
} catch (e) { console.warn('[sync] unavailable:', e); }

let syncUser = null;
let _snap = null;          // what the cloud holds, as last loaded or written by this device
let _syncTimer = null;
let _pushing = false;
let _pushAgain = false;
let _applyingRemote = false;
let _editSeq = 0;
let _lastPull = 0;
let _syncState = 'off';
let _syncDetail = '';

function trackEntry(id) {
  return { tags: tags[id] || [], meta: trackMeta[id] || {}, flagged: flagged.has(id), removed: removedIds.has(id) };
}

function takeSnapshot() {
  const ids = new Set([...Object.keys(tags), ...Object.keys(trackMeta), ...flagged, ...removedIds]);
  const t = new Map();
  ids.forEach(id => t.set(id, JSON.stringify(trackEntry(id))));
  const g = new Map();
  genres.forEach(x => g.set(x.id, JSON.stringify({ name: x.name, color: x.color, parentId: x.parentId || null })));
  return { tracks: t, genres: g, mappings: JSON.stringify(genreMappings) };
}

function taggedCount() {
  return Object.values(tags).filter(a => a && a.length).length;
}

function hasLocalData() {
  return genres.length > 0 || taggedCount() > 0 || Object.keys(trackMeta).length > 0;
}

function scheduleSync() {
  if (_applyingRemote || !syncUser || !_snap) return;
  _editSeq++;
  setSyncStatus('saving');
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(() => { _syncTimer = null; pushSync(); }, 1000);
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Writes only what differs from _snap. Returns true when the cloud is up to date.
async function pushSync() {
  if (!sb || !syncUser || !_snap) return false;
  if (_pushing) { _pushAgain = true; return false; }
  _pushing = true;
  const cur = takeSnapshot();
  const now = new Date().toISOString();
  const uid = syncUser.id;
  const trackRows = [], genreRows = [], genreDeletes = [];
  cur.tracks.forEach((v, id) => {
    if (_snap.tracks.get(id) !== v) trackRows.push({ user_id: uid, track_id: id, ...JSON.parse(v), updated_at: now });
  });
  _snap.tracks.forEach((v, id) => {
    if (!cur.tracks.has(id)) trackRows.push({ user_id: uid, track_id: id, tags: [], meta: {}, flagged: false, removed: false, updated_at: now });
  });
  cur.genres.forEach((v, id) => {
    if (_snap.genres.get(id) !== v) {
      const g = JSON.parse(v);
      genreRows.push({ user_id: uid, id, name: g.name, color: g.color, parent_id: g.parentId, updated_at: now });
    }
  });
  _snap.genres.forEach((v, id) => { if (!cur.genres.has(id)) genreDeletes.push(id); });
  const mappingsChanged = cur.mappings !== _snap.mappings;

  if (!trackRows.length && !genreRows.length && !genreDeletes.length && !mappingsChanged) {
    _pushing = false; setSyncStatus('synced'); return true;
  }
  setSyncStatus('saving');
  let ok = true;
  try {
    if (genreRows.length) { const { error } = await sb.from('genres').upsert(genreRows); if (error) throw error; }
    for (const part of chunk(trackRows, 500)) {
      const { error } = await sb.from('track_data').upsert(part); if (error) throw error;
    }
    if (genreDeletes.length) { const { error } = await sb.from('genres').delete().in('id', genreDeletes); if (error) throw error; }
    if (mappingsChanged) {
      const { error } = await sb.from('user_settings').upsert({ user_id: uid, genre_mappings: genreMappings, updated_at: now });
      if (error) throw error;
    }
    _snap = cur;
    setSyncStatus('synced');
  } catch (e) {
    ok = false;
    console.error('[sync] save failed:', e);
    setSyncStatus(navigator.onLine ? 'error' : 'offline', e.message || String(e));
  }
  _pushing = false;
  if (_pushAgain) { _pushAgain = false; return pushSync(); }
  return ok;
}

async function fetchAll(table, columns) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(columns).range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

// Loads the cloud save and makes it this device's data. Unsaved local edits are written first.
async function pullSync() {
  if (!sb || !syncUser) return;
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
  if (_snap && !(await pushSync())) return;
  const seq = _editSeq;
  _lastPull = Date.now();
  try {
    const [genreRows, trackRows, settings] = await Promise.all([
      fetchAll('genres', 'id, name, color, parent_id'),
      fetchAll('track_data', 'track_id, tags, meta, flagged, removed'),
      sb.from('user_settings').select('genre_mappings').maybeSingle().then(r => { if (r.error) throw r.error; return r.data; })
    ]);
    if (seq !== _editSeq) { scheduleSync(); return; }

    if (!genreRows.length && !trackRows.length && !settings) {
      if (!hasLocalData()) { _snap = takeSnapshot(); setSyncStatus('synced'); return; }
      if (!confirm(`Your cloud save is empty.\n\nUpload this device's tags (${taggedCount()} tagged songs) to start it?`)) {
        setSyncStatus('error', 'Cloud save is empty. Upload was declined.');
        return;
      }
      _snap = { tracks: new Map(), genres: new Map(), mappings: '{}' };
      await pushSync();
      return;
    }

    _applyingRemote = true;
    try {
      genres = genreRows.map(r => ({ id: r.id, name: r.name, color: r.color, parentId: r.parent_id }));
      tags = {}; trackMeta = {}; flagged = new Set(); removedIds = new Set();
      trackRows.forEach(r => {
        if (r.tags && r.tags.length) tags[r.track_id] = r.tags;
        if (r.meta && Object.keys(r.meta).length) trackMeta[r.track_id] = r.meta;
        if (r.flagged) flagged.add(r.track_id);
        if (r.removed) removedIds.add(r.track_id);
      });
      genreMappings = settings?.genre_mappings || {};
      tracks = tracks.filter(t => !removedIds.has(t.id));
      colorIdx = genres.length % COLORS.length;
      saveData();
    } finally {
      _applyingRemote = false;
    }
    _snap = takeSnapshot();
    renderGenreTree(); renderParentSelect(); renderSongList(); updateStats();
    if (selectedTrackId) renderCurrentTags();
    setSyncStatus('synced');
  } catch (e) {
    console.error('[sync] load failed:', e);
    setSyncStatus(navigator.onLine ? 'error' : 'offline', e.message || String(e));
  }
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
      if (!syncUser) { _snap = null; setSyncStatus('off'); }
      renderSyncModal();
    });
    if (syncUser) { setSyncStatus('saving'); await pullSync(); } else setSyncStatus('off');
  } catch (e) {
    console.error('[sync] init failed:', e);
    setSyncStatus('error', e.message || String(e));
  }
}

document.addEventListener('visibilitychange', () => {
  if (!syncUser) return;
  if (document.visibilityState === 'hidden') {
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; pushSync(); }
  } else if (Date.now() - _lastPull > 30000) {
    pullSync();
  }
});
window.addEventListener('online', () => { if (syncUser) pullSync(); });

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
  const labels = { saving: 'Saving…', synced: 'All changes saved to the cloud', error: 'Last sync failed: ' + _syncDetail, offline: 'Offline. Changes will save when you reconnect, as long as objectsort stays open.' };
  note.innerHTML = '';
  const who = document.createElement('div'); who.textContent = 'Signed in as ' + syncUser.email;
  const state = document.createElement('div'); state.style.marginTop = '0.3rem';
  state.textContent = labels[_syncState] || '';
  note.append(who, state);
  const syncBtn = document.createElement('button');
  syncBtn.className = 'btn-outline btn-sm'; syncBtn.style.cssText = 'width:100%;margin-bottom:0.4rem';
  syncBtn.textContent = 'Refresh from cloud';
  syncBtn.onclick = pullSync;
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
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; await pushSync(); }
  await sb.auth.signOut();
  syncUser = null;
  _snap = null;
  setSyncStatus('off');
}

document.getElementById('sync-modal')?.addEventListener('click', e => {
  if (e.target.id === 'sync-modal') hideSyncModal();
});
