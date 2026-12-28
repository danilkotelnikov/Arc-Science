(() => {
  'use strict';

  const CACHE_KEY = 'arc-wizard-cache-v1';
  const TOKEN_KEY = 'arc-wizard-pair-token-v1';
  const THEME_KEY = 'arc-wizard-theme-v1';
  const DEVICE_KEY = 'arc-wizard-device-id-v1';
  const $ = (id) => document.getElementById(id);

  const state = {
    server: false,
    status: null,
    target: 'auto',
    plan: null,
    jobId: null,
    jobTimer: 0,
    sessions: [],
    notes: {},
    revision: '',
    lastSync: '',
    cacheSource: 'local',
    token: '',
    pair: null,
    query: '',
    remote: null,
    tgStatus: null,
    tabs: ['setup', 'sessions', 'phone', 'remote'],
    activeTab: 'setup',
  };

  function safeParse(text, fallback) {
    try { return JSON.parse(text); } catch { return fallback; }
  }

  function loadCache() {
    const raw = localStorage.getItem(CACHE_KEY);
    const value = raw ? safeParse(raw, null) : null;
    if (value && typeof value === 'object') {
      if (Array.isArray(value.sessions)) state.sessions = value.sessions.filter(isSessionLike);
      if (value.notes && typeof value.notes === 'object') state.notes = value.notes;
      if (typeof value.revision === 'string') state.revision = value.revision;
      if (typeof value.lastSync === 'string') state.lastSync = value.lastSync;
      if (value.remote && typeof value.remote === 'object') state.remote = value.remote;
    }
    state.token = localStorage.getItem(TOKEN_KEY) || '';
    state.query = '';
  }

  function saveCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        sessions: state.sessions,
        notes: state.notes,
        revision: state.revision,
        lastSync: state.lastSync,
        remote: state.remote,
      }));
    } catch {
      // Private mode or full storage: the in-memory view still works.
    }
  }

  function isSessionLike(s) {
    return s && typeof s === 'object' && typeof s.id === 'string' && s.id.length > 0 && s.id.length <= 128;
  }

  function mergeSessions(local, remote) {
    const map = new Map();
    for (const s of local) if (isSessionLike(s)) map.set(s.id, s);
    for (const s of remote) {
      if (!isSessionLike(s)) continue;
      const prev = map.get(s.id);
      if (!prev || String(s.updatedAt || '') >= String(prev.updatedAt || '')) map.set(s.id, s);
    }
    return [...map.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function mergeNotes(local, remote) {
    const out = { ...local };
    for (const [id, rec] of Object.entries(remote || {})) {
      if (!rec || typeof rec !== 'object') continue;
      const prev = out[id];
      if (!prev || Number(rec.updatedAt || 0) >= Number(prev.updatedAt || 0)) out[id] = rec;
    }
    return out;
  }

  function deviceId() {
    let id = localStorage.getItem(DEVICE_KEY) || '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      id = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
      try { localStorage.setItem(DEVICE_KEY, id); } catch { /* ignore */ }
    }
    return id;
  }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), options.timeout || 12000);
    try {
      const res = await fetch(path, {
        method: options.method || 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      const data = text ? safeParse(text, { ok: false, error: text.slice(0, 200) }) : {};
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function setBanner(message, kind = '') {
    const el = $('banner');
    if (!message) { el.className = 'banner hidden'; el.textContent = ''; return; }
    el.className = `banner ${kind}`.trim();
    el.textContent = message;
  }

  function setStatus(id, message, kind = '') {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.className = `status ${kind}`.trim();
  }

  function fmtDate(value) {
    if (!value) return 'unknown';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value).slice(0, 16);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  }

  function applyTheme(theme) {
    const root = document.documentElement;
    if (theme === 'paper' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
    const btn = $('themeBtn');
    if (btn) btn.textContent = theme === 'dark' ? 'Dark' : theme === 'paper' ? 'Paper' : 'System';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      const isDark = theme === 'dark' || (!theme && matchMedia('(prefers-color-scheme: dark)').matches);
      meta.setAttribute('content', isDark ? '#171614' : '#faf9f6');
    }
  }

  function switchTab(name) {
    if (!state.tabs.includes(name)) return;
    state.activeTab = name;
    document.querySelectorAll('.tab').forEach((t) => {
      const active = t.dataset.tab === name;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    for (const tab of state.tabs) $('panel-' + tab).classList.toggle('hidden', tab !== name);
  }

  function renderHostGrid(status) {
    const box = $('hostGrid');
    box.textContent = '';
    if (!status) {
      const p = document.createElement('div');
      p.className = 'host-pill';
      p.innerHTML = '<div class="k">Mode</div><div class="v">Offline cached view</div>';
      box.appendChild(p);
      return;
    }
    const items = [
      ['Host', `${status.host?.platform || '?'} / ${status.host?.arch || '?'}`],
      ['Default target', `${status.host?.target || '?'}`],
      ['Node', status.tools?.node?.version || 'ready'],
      ['Cargo', status.tools?.cargo?.installed ? status.tools.cargo.version : 'not found'],
      ['Git', status.tools?.git?.installed ? status.tools.git.version : 'not found'],
      ['Rustup', status.tools?.rustup?.installed ? status.tools.rustup.version : 'not found'],
    ];
    for (const [k, v] of items) {
      const pill = document.createElement('div');
      pill.className = 'host-pill';
      const kEl = document.createElement('div');
      kEl.className = 'k';
      kEl.textContent = k;
      const vEl = document.createElement('div');
      vEl.className = 'v';
      vEl.textContent = String(v || '');
      pill.append(kEl, vEl);
      box.appendChild(pill);
    }
  }

  function renderTargets(status) {
    const select = $('targetSelect');
    const prev = select.value;
    select.textContent = '';
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = `Auto (${status?.host?.target || 'host architecture'})`;
    select.appendChild(auto);
    const list = Array.isArray(status?.targets) ? status.targets : [];
    for (const t of list) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = `${t.label} (${t.id})`;
      select.appendChild(opt);
    }
    select.value = prev && [...select.options].some((o) => o.value === prev) ? prev : 'auto';
  }

  function renderPlan(plan) {
    const box = $('planBox');
    box.textContent = '';
    if (!plan) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const head = document.createElement('div');
    head.className = 'plan-step';
    head.textContent = `Target: ${plan.target}, branch: ${plan.sourceRef}`;
    box.appendChild(head);
    for (const step of plan.steps || []) {
      const el = document.createElement('div');
      el.className = 'plan-step';
      const label = document.createElement('div');
      label.className = 'label';
      label.textContent = step.label || step.id;
      const code = document.createElement('code');
      code.textContent = step.command || '';
      el.append(label, code);
      if (step.note) {
        const note = document.createElement('div');
        note.className = 'plan-note';
        note.textContent = step.note;
        el.appendChild(note);
      }
      box.appendChild(el);
    }
    for (const note of plan.notes || []) {
      const n = document.createElement('div');
      n.className = 'plan-note';
      n.textContent = note;
      box.appendChild(n);
    }
  }

  async function loadServerStatus() {
    try {
      const data = await api('/api/status', { timeout: 5000 });
      state.server = true;
      state.status = data;
      state.tgStatus = data.telegram || null;
      renderHostGrid(data);
      renderTargets(data);
      renderRemotePanel();
      $('runBtn').disabled = !data.tools?.cargo?.installed && !data.sourceDir;
      const hostLine = $('hostLine');
      if (hostLine) hostLine.textContent = `${data.host.platform} / ${data.host.arch}, local sessions, native builds`;
      if (data.authorized && !state.token) {
        // loopback browser is authorized automatically
      }
      return true;
    } catch {
      state.server = false;
      state.status = null;
      renderHostGrid(null);
      renderTargets(null);
      $('runBtn').disabled = true;
      setBanner('Wizard host is not reachable. Cached sessions remain available offline.', 'error');
      return false;
    }
  }

  function renderSessions() {
    const list = $('sessionList');
    list.textContent = '';
    const query = state.query.trim().toLowerCase();
    const items = state.sessions.filter((s) => {
      if (!query) return true;
      return `${s.id || ''} ${s.project || ''}`.toLowerCase().includes(query);
    });
    $('sessionSummary').textContent = state.sessions.length
      ? `${state.sessions.length} session${state.sessions.length === 1 ? '' : 's'} cached, ${state.lastSync ? 'last sync ' + fmtDate(state.lastSync) : 'not synced yet'}`
      : 'Local browser cache awaits the first session sync.';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = query ? 'No sessions match this search.' : 'No cached sessions yet. Run the wizard host on Windows/Linux, then generate a pairing QR.';
      list.appendChild(empty);
      return;
    }
    for (const s of items) {
      const card = document.createElement('article');
      card.className = 'session';
      const head = document.createElement('div');
      head.className = 'session-head';
      const title = document.createElement('div');
      title.className = 'session-title';
      title.textContent = s.project || 'local session';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'cached';
      head.append(title, badge);
      const meta = document.createElement('div');
      meta.className = 'session-meta';
      meta.textContent = `${s.id}, updated ${fmtDate(s.updatedAt)}, ${fmtBytes(s.sizeBytes)}`;
      card.append(head, meta);

      const noteBox = document.createElement('div');
      noteBox.className = 'note-box';
      const textarea = document.createElement('textarea');
      textarea.placeholder = 'Local note for this session (cached; syncs when paired)';
      textarea.maxLength = 500;
      textarea.setAttribute('aria-label', `Note for ${s.id}`);
      textarea.value = state.notes[s.id]?.text || '';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn small';
      saveBtn.textContent = 'Save note';
      saveBtn.addEventListener('click', () => {
        const text = textarea.value.slice(0, 500);
        state.notes[s.id] = { text, updatedAt: Date.now() };
        saveCache();
        setStatus('sessionSummary', 'Note saved locally. Use Sync now when paired to sync it.', 'ok');
        $('sessionSummary').textContent = `${state.sessions.length} sessions cached, note saved locally`;
      });
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn small';
      openBtn.textContent = 'Open in Remote';
      openBtn.addEventListener('click', () => {
        if ($('remoteSessionIdInput')) $('remoteSessionIdInput').value = s.id;
        switchTab('remote');
        loadSessionTranscript(s.id);
      });
      noteBox.append(textarea, saveBtn, openBtn);
      card.appendChild(noteBox);
      list.appendChild(card);
    }
  }

  async function syncNow() {
    if (!state.server) {
      setBanner('Sync needs the local wizard host. Offline cache is unchanged.', 'error');
      return;
    }
    const btn = $('syncBtn');
    btn.disabled = true;
    try {
      const res = await api('/api/sync', {
        method: 'POST',
        body: { deviceId: deviceId(), notes: state.notes },
      });
      state.notes = mergeNotes(state.notes, res.notes || {});
      const snap = await api('/api/sessions');
      state.sessions = mergeSessions(state.sessions, snap.items || []);
      state.revision = snap.revision || state.revision;
      state.lastSync = new Date().toISOString();
      saveCache();
      renderSessions();
      setBanner('Sessions and local notes synced.', 'ok');
      setTimeout(() => setBanner(''), 3500);
    } catch (err) {
      setBanner(`Sync failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function base64urlToBytes(value) {
    const pad = value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4));
    const b64 = value.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function decodeBundle(encoded) {
    if (!encoded) throw new Error('empty bundle');
    const bytes = base64urlToBytes(encoded);
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('this browser cannot decode compressed bundles');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    const data = safeParse(text, null);
    if (!data || data.v !== 1 || !Array.isArray(data.sessions)) throw new Error('invalid bundle format');
    return data;
  }

  async function importBundleLink(link) {
    const raw = String(link || '').trim();
    const idx = raw.indexOf('#b=');
    const encoded = idx >= 0 ? raw.slice(idx + 3) : raw;
    if (!encoded || encoded.length > 4096) throw new Error('paste a wizard bundle link with #b=');
    const bundle = await decodeBundle(encoded);
    state.sessions = mergeSessions(state.sessions, bundle.sessions || []);
    state.revision = bundle.revision || state.revision;
    state.lastSync = new Date().toISOString();
    saveCache();
    renderSessions();
    setBanner(`Imported ${bundle.sessions.length} sessions from bundle.`, 'ok');
    switchTab('sessions');
  }

  function buildPairResult(data) {
    state.pair = data;
    const box = $('pairBox');
    box.classList.remove('hidden');
    $('revokeBtn').classList.remove('hidden');
    const bundleQr = $('bundleQr');
    const pairQr = $('pairQr');
    bundleQr.textContent = '';
    pairQr.textContent = '';
    if (data.bundleSvg) {
      bundleQr.innerHTML = data.bundleSvg;
    } else {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.textContent = 'Session list is too large for one QR; use the live pairing link.';
      bundleQr.appendChild(p);
    }
    if (data.pairSvg) pairQr.innerHTML = data.pairSvg;
    setStatus('pairStatus', `Pairing ready, ${data.sessionCount} sessions, expires ${fmtDate(data.expiresAt)}`, 'ok');
  }

  async function createPair() {
    if (!state.server) { setBanner('Start the wizard host on the local machine to generate QR codes.', 'error'); return; }
    const btn = $('pairBtn');
    btn.disabled = true;
    try {
      const data = await api('/api/pair/new', { method: 'POST', body: {} });
      state.token = data.token;
      try { localStorage.setItem(TOKEN_KEY, data.token); } catch { /* ignore */ }
      buildPairResult(data);
    } catch (err) {
      setStatus('pairStatus', `Pairing failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function revokePair() {
    try {
      await api('/api/pair/revoke', { method: 'POST', body: {} });
      state.token = '';
      state.pair = null;
      try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
      $('pairBox').classList.add('hidden');
      $('revokeBtn').classList.add('hidden');
      setStatus('pairStatus', 'Pairing revoked on this host.', 'ok');
    } catch (err) {
      setStatus('pairStatus', `Revoke failed: ${err.message}`, 'error');
    }
  }

  async function planBuild() {
    if (!state.server) return;
    const target = $('targetSelect').value || 'auto';
    const sourceRef = $('sourceRef').value.trim() || 'main';
    setStatus('setupStatus', 'Planning…');
    try {
      const plan = await api('/api/install/plan', { method: 'POST', body: { target, sourceRef } });
      state.plan = plan;
      renderPlan(plan);
      $('runBtn').disabled = !plan.canBuild;
      setStatus('setupStatus', plan.canBuild ? 'Plan ready. Review the steps, then fetch and compile.' : 'Missing prerequisites. Install git and Rust (cargo) first.', plan.canBuild ? 'ok' : 'error');
    } catch (err) {
      setStatus('setupStatus', `Plan failed: ${err.message}`, 'error');
    }
  }

  async function startBuild() {
    if (!state.server) return;
    const target = $('targetSelect').value || 'auto';
    const sourceRef = $('sourceRef').value.trim() || 'main';
    const btn = $('runBtn');
    btn.disabled = true;
    $('cancelBtn').classList.remove('hidden');
    $('jobBox').classList.remove('hidden');
    $('artifactBox').classList.add('hidden');
    $('jobLog').textContent = '';
    $('jobState').textContent = 'starting';
    $('jobStage').textContent = 'Preparing';
    try {
      const res = await api('/api/install/run', { method: 'POST', body: { target, sourceRef } });
      state.jobId = res.job.id;
      pollJob();
    } catch (err) {
      setStatus('setupStatus', `Build failed to start: ${err.message}`, 'error');
      btn.disabled = false;
      $('cancelBtn').classList.add('hidden');
    }
  }

  function renderArtifacts(job) {
    const box = $('artifactBox');
    box.textContent = '';
    if (!job.artifactDir) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const title = document.createElement('div');
    title.textContent = `Artifacts for ${job.target} (${job.artifactDir})`;
    box.appendChild(title);
    for (const a of job.artifacts || []) {
      const row = document.createElement('div');
      row.textContent = `${a.name}, ${fmtBytes(a.bytes)}, ${a.sha256.slice(0, 16)}...`;
      box.appendChild(row);
    }
  }

  async function pollJob() {
    if (!state.jobId || !state.server) return;
    try {
      const res = await api(`/api/install/job/${state.jobId}`);
      const job = res.job;
      $('jobState').textContent = job.status;
      $('jobStage').textContent = `Stage: ${job.stage}`;
      const log = $('jobLog');
      log.textContent = job.logs || '';
      log.scrollTop = log.scrollHeight;
      if (job.status === 'running') {
        state.jobTimer = setTimeout(pollJob, 900);
        return;
      }
      $('cancelBtn').classList.add('hidden');
      $('runBtn').disabled = false;
      if (job.status === 'succeeded') {
        setStatus('setupStatus', `Build complete for ${job.target}.`, 'ok');
        renderArtifacts(job);
      } else {
        setStatus('setupStatus', `Build ${job.status}: ${job.error || 'see log'}`, 'error');
      }
    } catch (err) {
      $('jobState').textContent = 'error';
      setStatus('setupStatus', `Job status failed: ${err.message}`, 'error');
      $('cancelBtn').classList.add('hidden');
      $('runBtn').disabled = false;
    }
  }

  function renderRemotePanel() {
    const rem = state.remote;
    const tg = state.tgStatus;
    const revEl = $('remRevVal');
    const artexEl = $('remArtexVal');
    const boostEl = $('remBoostVal');
    const tgEl = $('remTgVal');
    if (revEl) revEl.textContent = rem?.revision || state.revision || 'offline';
    const artexOn = rem?.artex ? rem.artex.enabled : true;
    if (artexEl) artexEl.textContent = artexOn ? 'enabled (--artex)' : 'disabled (--no-artex)';
    const boostOn = Boolean(rem?.boost?.active);
    if (boostEl) boostEl.textContent = boostOn ? `active (${rem.boost.crossFamily}, max)` : 'standby';
    if (tgEl) {
      tgEl.textContent = tg?.configured
        ? `paired (${tg.allowedUserCount} user${tg.allowedUserCount === 1 ? '' : 's'})`
        : tg?.hasBotToken
          ? 'token set (add user ID)'
          : 'awaiting host config';
    }
    if (tg && Array.isArray(tg.allowedUserIds) && $('tgAllowedUsers') && !$('tgAllowedUsers').value) {
      $('tgAllowedUsers').value = tg.allowedUserIds.join(', ');
    }
    if (tg?.publicUrl && $('tgPublicUrl') && !$('tgPublicUrl').value) {
      $('tgPublicUrl').value = tg.publicUrl;
    }

    const goalSummary = $('activeGoalSummary');
    const goalList = $('activeGoalCriteria');
    if (goalList) goalList.textContent = '';
    const g = rem?.activeGoal;
    if (goalSummary) {
      if (g && g.active) {
        goalSummary.textContent = `${g.goalId}: ${g.objective} (ARTEX: ${g.artexPlatform ? 'on' : 'off'})`;
        for (const c of g.acceptanceCriteria || []) {
          const li = document.createElement('li');
          li.textContent = c;
          goalList.appendChild(li);
        }
      } else {
        goalSummary.textContent = 'Goal contract slot is ready. Enter measurable checkpoints below to lock the active workspace boundary.';
      }
    }

    const qList = $('remoteQueueList');
    if (qList) {
      qList.textContent = '';
      const queue = Array.isArray(rem?.remoteQueue) ? [...rem.remoteQueue].reverse() : [];
      if (!queue.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'Remote command queue is ready. Dispatch a slash command or prompt above to record the first run.';
        qList.appendChild(empty);
      } else {
        for (const item of queue.slice(0, 12)) {
          const row = document.createElement('article');
          row.className = 'session';
          const head = document.createElement('div');
          head.className = 'session-head';
          const title = document.createElement('div');
          title.className = 'session-title';
          title.textContent = item.prompt || item.action || 'command';
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = item.source || 'remote';
          head.append(title, badge);
          const meta = document.createElement('div');
          meta.className = 'session-meta';
          meta.textContent = `${item.summary || ''} (${fmtDate(item.at)})`;
          row.append(head, meta);
          qList.appendChild(row);
        }
      }
    }
  }

  async function syncRemoteWorkspace() {
    if (!state.server) {
      setStatus('remoteStatus', 'Host unreachable. Displaying cached mobile state.', 'error');
      return;
    }
    const btn = $('remoteSyncBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/remote/sync', {
        method: 'POST',
        body: { deviceId: deviceId(), notes: state.notes },
      });
      state.remote = res.state;
      state.notes = mergeNotes(state.notes, res.state.notes || {});
      state.sessions = mergeSessions(state.sessions, res.state.sessions?.items || []);
      state.revision = res.state.revision || state.revision;
      state.lastSync = res.syncedAt || new Date().toISOString();
      saveCache();
      renderSessions();
      renderRemotePanel();
      setStatus('remoteStatus', `Workspace synced (revision ${state.revision}).`, 'ok');
      try { window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred?.('success'); } catch { /* ignore */ }
    } catch (err) {
      setStatus('remoteStatus', `Workspace sync failed: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runRemoteCommand(payload, okMsg) {
    if (!state.server) {
      setStatus('remoteStatus', 'Connect to the Arc Harness host to dispatch remote commands.', 'error');
      return;
    }
    try {
      await api('/api/remote/command', { method: 'POST', body: payload });
      const fresh = await api('/api/remote/state');
      state.remote = fresh;
      state.sessions = mergeSessions(state.sessions, fresh.sessions?.items || []);
      state.revision = fresh.revision || state.revision;
      saveCache();
      renderSessions();
      renderRemotePanel();
      setStatus('remoteStatus', okMsg || 'Command applied and synchronized.', 'ok');
    } catch (err) {
      setStatus('remoteStatus', `Command failed: ${err.message}`, 'error');
    }
  }

  async function loadSessionTranscript(explicitId) {
    const sid = String(explicitId || $('remoteSessionIdInput')?.value || 'arc-mobile-telegram').trim();
    const box = $('remoteTranscriptBox');
    if (!box) return;
    if (!state.server) {
      setStatus('remoteStatus', 'Connect to the Arc Harness host to load session transcripts.', 'error');
      return;
    }
    try {
      const res = await api(`/api/remote/session/${encodeURIComponent(sid)}`);
      box.textContent = '';
      box.classList.remove('hidden');
      const msgs = Array.isArray(res.session?.messages) ? res.session.messages : [];
      if (!msgs.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = `Session ${sid} has zero messages recorded yet.`;
        box.appendChild(empty);
      } else {
        for (const m of msgs.slice(-12)) {
          const item = document.createElement('article');
          item.className = 'session';
          const head = document.createElement('div');
          head.className = 'session-head';
          const role = document.createElement('div');
          role.className = 'session-title';
          role.textContent = m.role === 'user' ? 'Operator' : 'Arc Harness';
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = sid;
          head.append(role, badge);
          const body = document.createElement('div');
          body.className = 'session-meta';
          body.textContent = String(m.text || '');
          item.append(head, body);
          box.appendChild(item);
        }
      }
      setStatus('remoteStatus', `Loaded transcript for ${sid} (${msgs.length} messages).`, 'ok');
    } catch (err) {
      box.classList.add('hidden');
      setStatus('remoteStatus', `Transcript lookup: ${err.message}`, 'error');
    }
  }

  async function saveTelegramHostConfig() {
    const allowedUserIds = ($('tgAllowedUsers')?.value || '').trim();
    const publicUrl = ($('tgPublicUrl')?.value || '').trim();
    const botToken = ($('tgBotToken')?.value || '').trim();
    const webhookSecret = ($('tgWebhookSecret')?.value || '').trim();
    try {
      const res = await api('/api/telegram/config', {
        method: 'POST',
        body: { allowedUserIds, publicUrl, botToken, webhookSecret },
      });
      state.tgStatus = res.status;
      if ($('tgBotToken')) $('tgBotToken').value = '';
      if ($('tgWebhookSecret')) $('tgWebhookSecret').value = '';
      renderRemotePanel();
      setStatus('tgConfigStatus', 'Telegram host configuration saved.', 'ok');
    } catch (err) {
      setStatus('tgConfigStatus', `Save failed: ${err.message}`, 'error');
    }
  }

  async function cancelBuild() {
    if (!state.jobId) return;
    try {
      await api('/api/install/cancel', { method: 'POST', body: { jobId: state.jobId } });
      setStatus('setupStatus', 'Cancelling build…');
    } catch (err) {
      setStatus('setupStatus', `Cancel failed: ${err.message}`, 'error');
    }
  }

  function wire() {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });
    const themeBtn = $('themeBtn');
    const savedTheme = localStorage.getItem(THEME_KEY) || '';
    applyTheme(savedTheme);
    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.dataset.theme || '';
      const next = current === '' ? 'dark' : current === 'dark' ? 'paper' : '';
      applyTheme(next);
    });
    $('planBtn').addEventListener('click', planBuild);
    $('runBtn').addEventListener('click', startBuild);
    $('cancelBtn').addEventListener('click', cancelBuild);
    $('syncBtn').addEventListener('click', syncNow);
    $('sessionSearch').addEventListener('input', (e) => {
      state.query = e.target.value || '';
      renderSessions();
    });
    $('importBtn').addEventListener('click', async () => {
      try { await importBundleLink($('bundleInput').value); $('bundleInput').value = ''; }
      catch (err) { setBanner(`Import failed: ${err.message}`, 'error'); }
    });
    $('pairBtn').addEventListener('click', createPair);
    $('revokeBtn').addEventListener('click', revokePair);
    $('copyPairBtn').addEventListener('click', async () => {
      if (!state.pair?.pairUrl) return;
      try { await navigator.clipboard.writeText(state.pair.pairUrl); setStatus('pairStatus', 'Pairing link copied.'); }
      catch { setStatus('pairStatus', state.pair.pairUrl); }
    });
    $('copyBundleBtn').addEventListener('click', async () => {
      if (!state.pair?.bundleUrl) return;
      try { await navigator.clipboard.writeText(state.pair.bundleUrl); setStatus('pairStatus', 'Bundle link copied.'); }
      catch { setStatus('pairStatus', state.pair.bundleUrl); }
    });
    $('remoteSyncBtn')?.addEventListener('click', syncRemoteWorkspace);
    $('toggleArtexBtn')?.addEventListener('click', () => {
      const cur = state.remote?.artex ? state.remote.artex.enabled : true;
      runRemoteCommand({ action: 'artex_toggle', enabled: !cur }, `ARTEX platform set to ${!cur ? '--artex' : '--no-artex'}.`);
    });
    $('toggleBoostBtn')?.addEventListener('click', () => {
      const cur = Boolean(state.remote?.boost?.active);
      runRemoteCommand({ action: 'boost_toggle', enabled: !cur }, !cur ? 'Boost max-effort cross-family escalation enabled.' : 'Boost escalation disabled.');
    });
    $('lockGoalBtn')?.addEventListener('click', () => {
      const objective = ($('goalInput')?.value || '').trim();
      if (!objective) { setStatus('remoteStatus', 'Enter a measurable Goal objective first.', 'error'); return; }
      runRemoteCommand({ action: 'goal_set', objective }, 'Goal Contract locked and synced.');
      $('goalInput').value = '';
    });
    $('clearGoalBtn')?.addEventListener('click', () => {
      runRemoteCommand({ action: 'goal_clear' }, 'Active Goal Contract cleared.');
    });
    document.querySelectorAll('[data-remote-slash]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const box = $('remotePromptInput');
        if (!box) return;
        const tok = btn.getAttribute('data-remote-slash') || '';
        const cur = box.value.trim();
        box.value = cur ? `${tok} ${cur}` : `${tok} `;
        box.focus();
      });
    });
    $('sendPromptBtn')?.addEventListener('click', async () => {
      const prompt = ($('remotePromptInput')?.value || '').trim();
      const sessionId = ($('remoteSessionIdInput')?.value || 'arc-mobile-telegram').trim();
      if (!prompt) { setStatus('remoteStatus', 'Enter a remote slash command or prompt.', 'error'); return; }
      $('remotePromptInput').value = '';
      await runRemoteCommand({ action: 'prompt_dispatch', sessionId, prompt }, 'Remote prompt dispatched and recorded.');
      await loadSessionTranscript(sessionId);
    });
    $('loadTranscriptBtn')?.addEventListener('click', () => loadSessionTranscript());
    $('saveTgConfigBtn')?.addEventListener('click', saveTelegramHostConfig);
  }

  async function boot() {
    loadCache();
    wire();
    const params = new URLSearchParams(location.search);
    if (params.get('pair')) {
      state.token = params.get('pair');
      try { localStorage.setItem(TOKEN_KEY, state.token); } catch { /* ignore */ }
    }
    const hash = location.hash || '';
    if (hash.startsWith('#b=')) {
      try {
        const bundle = await decodeBundle(hash.slice(3));
        state.sessions = mergeSessions(state.sessions, bundle.sessions || []);
        state.revision = bundle.revision || state.revision;
        state.lastSync = new Date().toISOString();
        state.cacheSource = 'bundle';
        saveCache();
        setBanner(`Loaded ${bundle.sessions.length} sessions from QR bundle. Cached locally; sync later with a live pairing.`, 'ok');
      } catch (err) {
        setBanner(`Bundle QR could not be decoded: ${err.message}`, 'error');
      }
    }
    const extractTelegramInitData = () => {
      if (typeof window.Telegram?.WebApp?.initData === 'string' && window.Telegram.WebApp.initData.length > 10) {
        return window.Telegram.WebApp.initData;
      }
      const rawHash = (location.hash || '').replace(/^#/, '');
      if (rawHash.includes('tgWebAppData=')) {
        try {
          const hp = new URLSearchParams(rawHash);
          const d = hp.get('tgWebAppData');
          if (d && d.length > 10) return d;
        } catch { /* ignore */ }
      }
      try {
        const sp = new URLSearchParams(location.search || '');
        const d = sp.get('tgWebAppData');
        if (d && d.length > 10) return d;
      } catch { /* ignore */ }
      return '';
    };

    const isTelegramMiniApp =
      Boolean(extractTelegramInitData()) ||
      (location.hash || '').includes('tgWebAppPlatform=') ||
      Boolean(window.Telegram && window.Telegram.WebApp) ||
      Boolean(window.TelegramWebviewProxy || window.TelegramWebview) ||
      /Telegram/i.test(navigator.userAgent);

    if (isTelegramMiniApp) {
      switchTab('remote');
      if (!window.Telegram?.WebApp) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1800);
          const s = document.createElement('script');
          s.src = 'https://telegram.org/js/telegram-web-app.js';
          s.onload = () => { clearTimeout(timer); resolve(); };
          s.onerror = () => { clearTimeout(timer); resolve(); };
          document.head.appendChild(s);
        });
      }
      try {
        const wa = window.Telegram && window.Telegram.WebApp;
        if (wa) {
          wa.ready();
          wa.expand();
          if (!localStorage.getItem(THEME_KEY) && (wa.colorScheme === 'dark' || wa.colorScheme === 'light')) {
            applyTheme(wa.colorScheme === 'dark' ? 'dark' : 'paper');
          }
        }
        const initData = extractTelegramInitData();
        if (initData) {
          const auth = await api('/api/telegram/auth', {
            method: 'POST',
            body: { initData },
          });
          if (auth && auth.token) {
            state.token = auth.token;
            try { localStorage.setItem(TOKEN_KEY, auth.token); } catch { /* ignore */ }
            setBanner(`Authenticated via Telegram Mini App (${auth.user?.firstName || auth.user?.id || 'operator'}).`, 'ok');
          }
        }
      } catch (err) {
        setBanner(`Telegram Mini App auth note: ${err.message}`, 'error');
      }
    }
    await loadServerStatus();
    if (state.server && (state.token || state.status?.authorized)) {
      try {
        const rem = await api('/api/remote/state');
        state.remote = rem;
        state.sessions = mergeSessions(state.sessions, rem.sessions?.items || []);
        state.notes = mergeNotes(state.notes, rem.notes || {});
        state.revision = rem.revision || state.revision;
        state.lastSync = new Date().toISOString();
        saveCache();
      } catch { /* cached view still works */ }
    }
    renderSessions();
    renderRemotePanel();
    if (!state.server) $('setupStatus').textContent = 'Start the wizard host locally to enable native builds and QR pairing.';
    const version = $('versionLine');
    if (version && state.status?.version) version.textContent = state.status.version;
  }

  boot();
})();
