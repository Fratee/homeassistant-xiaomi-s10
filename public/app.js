let currentState = null;
let selectedRooms = new Set();
let toastTimer = null;
let mapViewer = null;
let editorViewer = null;
let loadedMapId = null;
let loadedMapData = null;
let savedMapsList = [];
let editorMode = 'restricted'; // 'restricted' | 'rooms'
let editorRestrictedTool = 'select';
let editorRoomSubMode = 'rename'; // 'rename' | 'merge' | 'split'
let editorMergeSelection = new Set();
let editorSplitRoomId = null;
let editorSplitLine = null;
let editorFocusRoomId = null;
let cloudHasSession = false;
let pending2FAId = null;
let qrPollingActive = false;
let activeTab = 'control';

function switchTab(tabName) {
  const valid = ['control', 'editor', 'history', 'alerts', 'settings'];
  const target = valid.includes(tabName) ? tabName : 'control';
  activeTab = target;

  $('tabBar')
    .querySelectorAll('.tab-btn')
    .forEach((btn) => {
      const isMatch = btn.dataset.tab === target;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
    });

  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.dataset.pane === target);
  });

  try {
    localStorage.setItem('s10_active_tab', target);
  } catch (_) {}

  if (target === 'control' && mapViewer) {
    requestAnimationFrame(() => {
      mapViewer.resize();
      if (mapViewer.map && !mapViewer._fittedOnce) {
        mapViewer.fitToView();
        mapViewer._fittedOnce = true;
      }
    });
  }

  if (target === 'editor' && editorViewer) {
    requestAnimationFrame(() => {
      editorViewer.resize();
      if (editorViewer.map && !editorViewer._fittedOnce) {
        editorViewer.fitToView();
        editorViewer._fittedOnce = true;
      }
    });
  }

  if (target === 'settings' && !$('voicePackStatus').dataset.loadedPack) {
    loadVoiceStatus(false);
  }
}

function $(id) {
  return document.getElementById(id);
}

function showToast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.style.borderColor = isError ? 'rgba(239, 68, 68, 0.6)' : 'rgba(59, 130, 246, 0.5)';
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

function apiUrl(p) {
  return String(p || '').replace(/^\/+/, '');
}

async function api(path, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl(path), opts);
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

function pad2(n) {
  return String(n ?? 0).padStart(2, '0');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateTime(ts) {
  if (!ts) return '--';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(mins) {
  const m = Math.round(Number(mins || 0));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return `${h}h ${rem}m`;
}

function barClass(pct) {
  if (pct <= 15) return 'danger';
  if (pct <= 35) return 'warn';
  return '';
}

function syncRoomSelectionUI() {
  const orderList = Array.from(selectedRooms);
  $('roomList')
    .querySelectorAll('[data-room-id]')
    .forEach((btn) => {
      const id = Number(btn.dataset.roomId);
      const order = orderList.indexOf(id) + 1;
      const isSel = order > 0;
      btn.classList.toggle('active', isSel);
      const nameEsc = escapeHtml(btn.dataset.roomName || `Room ${id}`);
      const badge = isSel ? `<span class="order-badge">${order}</span>` : '';
      btn.innerHTML = `${badge}${nameEsc} <span class="muted">#${escapeHtml(id)}</span>`;
    });
  if (mapViewer) mapViewer.setSelectedRooms(selectedRooms);
  updateRoomButtons();
}

function toggleRoomId(id) {
  if (selectedRooms.has(id)) selectedRooms.delete(id);
  else selectedRooms.add(id);
  syncRoomSelectionUI();
}

function renderState(s) {
  const prevMapId = currentState?.map?.curMapId;
  currentState = s;

  const badge = $('connBadge');
  if (s.online) {
    badge.textContent = 'Online (LAN)';
    badge.className = 'badge badge-ok';
  } else {
    badge.textContent = 'Offline';
    badge.className = 'badge badge-err';
  }

  if (s.info) {
    const rssi = s.info.wifiRssi !== null ? ` • Wi-Fi ${s.info.wifiRssi} dBm` : '';
    $('deviceMeta').textContent = `${s.info.model} • ${s.info.ip} • FW ${s.info.fw_ver}${rssi}`;
  }

  const banner = $('errorBanner');
  if (!s.online && s.error) {
    banner.textContent = `Connection issue: ${s.error}`;
    banner.classList.remove('hidden');
  } else if (s.faultIsError) {
    banner.textContent = `Robot Fault (${s.fault}): ${s.faultText}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  if (!s.online) return;

  // Reload cached floorplan if active map changed
  if (s.map?.curMapId && s.map.curMapId !== loadedMapId && s.map.curMapId !== prevMapId) {
    loadFloorplan(s.map.curMapId);
  }

  if (mapViewer) {
    mapViewer.setCharging(s.status === 4);
  }

  $('statusText').textContent = s.statusText || '--';
  const parts = [];
  if (s.activeTask) parts.push(s.activeTask);
  else if (s.faultText && !s.faultIsError) parts.push(s.faultText);
  if (!s.activeTask && s.sweepTypeText && s.sweepType !== 0) parts.push(`Type: ${s.sweepTypeText}`);
  if (s.modeText) parts.push(`Mode: ${s.modeText}`);
  $('subStatusText').textContent = parts.join(' • ');

  const bat = s.battery ?? 0;
  $('batteryText').textContent = `${bat}%`;
  const batBar = $('batteryBar');
  batBar.style.width = `${Math.max(0, Math.min(100, bat))}%`;
  batBar.className = `bar-fill ${barClass(bat)}`;

  $('areaText').innerHTML = `${s.cleaningArea ?? 0} m&sup2;`;
  $('timeText').textContent = `${s.cleaningTime ?? 0} min`;

  $('doorChip').textContent = `Tank: ${s.doorStateText || '--'}`;
  $('clothChip').textContent = `Mop: ${s.clothStateText || '--'}`;

  const setActive = (setting, val) => {
    const group = document.querySelector(`.segmented[data-setting="${setting}"]`);
    if (!group) return;
    group.querySelectorAll('button').forEach((btn) => {
      btn.classList.toggle('active', String(btn.dataset.value) === String(val));
    });
  };
  setActive('mode', s.mode);
  setActive('suction', s.suction);
  setActive('waterLevel', s.waterLevel);
  setActive('mopRoute', s.mopRoute);

  $('repeatToggle').checked = !!s.repeatClean;
  $('carpetToggle').checked = !!s.carpetBoost;
  if (typeof s.carpetAvoid === 'boolean') {
    $('carpetAvoidToggle').checked = s.carpetAvoid;
  }
  $('rememberMapToggle').checked = !!s.map?.remember;

  if (s.curLang) {
    const langSel = $('voiceLangSelect');
    if (document.activeElement !== langSel) {
      if (!Array.from(langSel.options).some((o) => o.value === s.curLang)) {
        const opt = document.createElement('option');
        opt.value = s.curLang;
        opt.textContent = s.curLang;
        langSel.appendChild(opt);
      }
      langSel.value = s.curLang;
    }
    if (!$('voicePackStatus').dataset.loadedPack) {
      $('voicePackStatus').textContent = `Active Voice Pack: -- • System Language: ${s.curLang}`;
    }
  }

  const volSlider = $('volumeSlider');
  if (document.activeElement !== volSlider && s.volume !== null) {
    volSlider.value = s.volume;
    $('volumeValue').textContent = `${s.volume} / 10`;
  }

  if (s.dnd && document.activeElement !== $('dndStart') && document.activeElement !== $('dndEnd')) {
    $('dndToggle').checked = !!s.dnd.enabled;
    $('dndStart').value = `${pad2(s.dnd.startHour)}:${pad2(s.dnd.startMinute)}`;
    $('dndEnd').value = `${pad2(s.dnd.endHour)}:${pad2(s.dnd.endMinute)}`;
  }

  if (s.consumables) {
    const items = [
      { key: 'main', label: 'Main Brush', ...s.consumables.mainBrush },
      { key: 'side', label: 'Side Brush', ...s.consumables.sideBrush },
      { key: 'hepa', label: 'HEPA Filter', ...s.consumables.hepa },
      { key: 'mop', label: 'Mop Pad', ...s.consumables.mop },
    ];
    $('consumablesList').innerHTML = items
      .map((item) => {
        const pct = item.life ?? 0;
        const hrs = item.hours ?? 0;
        return `
          <div class="consumable-item">
            <div class="consumable-head">
              <div>
                <strong>${item.label}</strong>
                <span class="consumable-meta"> ${pct}% (${hrs}h / ${item.maxHours}h left)</span>
              </div>
              <button class="btn btn-ghost btn-sm" data-reset="${item.key}">Reset</button>
            </div>
            <div class="bar"><div class="bar-fill ${barClass(pct)}" style="width: ${Math.max(0, Math.min(100, pct))}%"></div></div>
          </div>
        `;
      })
      .join('');
  }
}

async function refreshCloudStatus() {
  try {
    const data = await api('/api/cloud/status');
    cloudHasSession = !!data.hasSession;
    const chip = $('cloudSessionChip');
    if (cloudHasSession) {
      chip.textContent = `Cloud Ready (${data.server})`;
      $('cloudLogoutBtn').classList.remove('hidden');
    } else {
      chip.textContent = '100% LAN';
      $('cloudLogoutBtn').classList.add('hidden');
    }
  } catch (_) {}
}

async function loadFloorplan(mapId = null) {
  try {
    const qs = mapId ? `?mapId=${encodeURIComponent(mapId)}` : '';
    const data = await api(`/api/map/data${qs}`);
    loadedMapId = data.mapId;
    loadedMapData = data.cached && data.map ? data.map : null;

    if (data.cached && data.map) {
      $('mapEmpty').classList.add('hidden');
      const h = data.map.head;
      const dt = data.map.parsedAt ? new Date(data.map.parsedAt).toLocaleString() : 'cached';
      $('mapMeta').textContent = `Map #${data.mapId} • ${h.sizeX}×${h.sizeY} • ${data.map.rooms.length} room(s) • Cached ${dt}`;
      mapViewer.setMapData(data.map, data.livePath || [], data.latestPose || null);
      mapViewer.setCharging(currentState?.status === 4);
      mapViewer.setSelectedRooms(selectedRooms);
      mapViewer._fittedOnce = activeTab === 'control';
    } else {
      $('mapEmpty').classList.remove('hidden');
      $('mapMeta').textContent = data.mapId
        ? `Map #${data.mapId} not cached locally yet`
        : 'No cached map found';
      mapViewer.setMapData(null);
    }

    syncEditorWithMap(data.mapId, loadedMapData);
  } catch (err) {
    $('mapMeta').textContent = `Map load error: ${err.message}`;
  }
}

async function loadMapsAndRooms() {
  try {
    const data = await api('/api/maps');
    savedMapsList = data.maps || [];
    const mapList = $('mapList');
    if (!savedMapsList.length) {
      mapList.innerHTML = '<span class="muted">No saved maps found on robot.</span>';
    } else {
      mapList.innerHTML = savedMapsList
        .map(
          (m) => `
          <button class="pill-btn ${m.cur ? 'active' : ''}" data-map-id="${escapeHtml(m.id)}">
            ${escapeHtml(m.name || `Map ${m.id}`)}${m.cur ? ' (Active)' : ''}${m.cached ? ' • Cached' : ''}
          </button>`
        )
        .join('');
    }
    renderEditorMapSelect(data.curMapId);

    const roomList = $('roomList');
    selectedRooms.clear();
    if (!data.rooms || data.rooms.length === 0) {
      roomList.innerHTML = '<span class="muted">No named rooms on this map.</span>';
    } else {
      roomList.innerHTML = data.rooms
        .map(
          (r) => `
          <button class="pill-btn" data-room-id="${escapeHtml(r.id)}" data-room-name="${escapeHtml(r.name || `Room ${r.id}`)}">
            ${escapeHtml(r.name || `Room ${r.id}`)} <span class="muted">#${escapeHtml(r.id)}</span>
          </button>`
        )
        .join('');
    }
    syncRoomSelectionUI();
    if (data.curMapId) {
      await loadFloorplan(data.curMapId);
    }
  } catch (err) {
    $('mapList').innerHTML = `<span class="muted">Could not load maps: ${escapeHtml(err.message)}</span>`;
    $('roomList').innerHTML = '';
  }
}

function updateRoomButtons() {
  const btn = $('cleanRoomsBtn');
  const clearBtn = $('clearRoomsBtn');
  const has = selectedRooms.size > 0;
  btn.disabled = !has;
  btn.classList.toggle('hidden', !has);
  clearBtn.classList.toggle('hidden', !has);
  btn.textContent = has
    ? `Clean ${selectedRooms.size} Selected Room${selectedRooms.size > 1 ? 's' : ''}`
    : 'Clean Selected Rooms';
}

function setCloudTab(tab) {
  $('cloudAuthTabs')
    .querySelectorAll('button')
    .forEach((b) => b.classList.toggle('active', b.dataset.authTab === tab));
  $('cloudQrTab').classList.toggle('hidden', tab !== 'qr');
  $('cloudPassTab').classList.toggle('hidden', tab !== 'password');
  $('cloudModalError').classList.add('hidden');
  if (tab !== 'qr') qrPollingActive = false;
}

function openCloudModal() {
  pending2FAId = null;
  qrPollingActive = false;
  $('cloudModalError').classList.add('hidden');
  $('cloudLoginStep').classList.remove('hidden');
  $('cloudCaptchaStep').classList.add('hidden');
  $('cloud2FAStep').classList.add('hidden');
  $('submitCloudSync').classList.remove('hidden');
  $('submitCaptchaBtn').classList.add('hidden');
  $('submit2FABtn').classList.add('hidden');
  $('cloudCaptchaCode').value = '';
  $('cloud2FACode').value = '';
  $('qrImg').classList.add('hidden');
  $('qrLink').classList.add('hidden');
  $('qrStatus').textContent = 'Generating Xiaomi login QR code...';
  setCloudTab('qr');
  $('cloudModal').classList.remove('hidden');
  startQrLoginFlow();
}

function closeCloudModal() {
  pending2FAId = null;
  qrPollingActive = false;
  $('cloudModal').classList.add('hidden');
}

async function startQrLoginFlow() {
  qrPollingActive = false;
  const errEl = $('cloudModalError');
  errEl.classList.add('hidden');
  $('qrImg').classList.add('hidden');
  $('qrLink').classList.add('hidden');
  $('qrStatus').textContent = 'Generating Xiaomi login QR code...';
  $('startQrBtn').disabled = true;

  try {
    const res = await api('/api/cloud/qr/start', 'POST', {
      server: $('cloudServer').value,
      saveSession: $('cloudSaveSession').checked,
      syncNow: true,
    });
    pending2FAId = res.pendingId;
    $('qrImg').src = res.qrDataUrl;
    $('qrImg').classList.remove('hidden');
    if (res.loginUrl) {
      $('qrLink').href = res.loginUrl;
      $('qrLink').classList.remove('hidden');
    }
    $('qrStatus').textContent = 'Scan with Xiaomi Home app (or tap the link on your phone) and approve login...';
    $('startQrBtn').disabled = false;
    $('startQrBtn').textContent = 'Refresh QR Code';

    qrPollingActive = true;
    const myPendingId = pending2FAId;
    while (qrPollingActive && pending2FAId === myPendingId) {
      const pollResp = await fetch(apiUrl('/api/cloud/qr/poll'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pendingId: myPendingId,
          saveSession: $('cloudSaveSession').checked,
          server: $('cloudServer').value,
        }),
      });
      const poll = await pollResp.json();
      if (!qrPollingActive || pending2FAId !== myPendingId) break;

      if (poll.status === 'pending') {
        continue;
      }
      qrPollingActive = false;
      if (poll.status === 'done') {
        closeCloudModal();
        await refreshCloudStatus();
        const count = poll.syncResult?.synced?.length || 0;
        if (count > 0) {
          showToast(`Signed in via QR! Synced ${count} map(s) locally!`);
          await loadMapsAndRooms();
        } else {
          const errMsg = poll.syncResult?.errors?.[0]?.error || 'Signed in via QR, but no map blob returned';
          showToast(errMsg, true);
        }
        return;
      }
      $('qrStatus').textContent = poll.error || 'QR code expired. Click Refresh QR Code.';
      return;
    }
  } catch (err) {
    $('startQrBtn').disabled = false;
    $('qrStatus').textContent = 'Could not generate QR code.';
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function handleCloudSyncClick() {
  if (cloudHasSession) {
    showToast('Syncing maps from Xiaomi Cloud...');
    try {
      const res = await api('/api/map/sync', 'POST', {});
      if (res.synced?.length) {
        showToast(`Synced ${res.synced.length} map(s) to local cache!`);
        await loadMapsAndRooms();
      } else {
        const msg = res.errors?.[0]?.error || 'No maps synced';
        showToast(msg, true);
      }
    } catch (err) {
      if (err.data?.needsLogin) {
        openCloudModal();
      } else {
        showToast(err.message, true);
      }
    }
  } else {
    openCloudModal();
  }
}

async function importBinFile(file) {
  if (!file) return;
  try {
    showToast(`Importing ${file.name}...`);
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    const dataBase64 = btoa(binary);
    const res = await api('/api/map/import', 'POST', {
      mapId: currentState?.map?.curMapId || undefined,
      dataBase64,
    });
    showToast(`Imported & parsed map #${res.mapId}!`);
    await loadMapsAndRooms();
  } catch (err) {
    showToast(`Import failed: ${err.message}`, true);
  }
}

function renderNotifications(data) {
  if (!data) return;
  const pill = $('alertsCountPill');
  const unread = data.unreadCount || 0;
  if (unread > 0) {
    pill.textContent = unread > 99 ? '99+' : String(unread);
    pill.classList.remove('hidden');
    pill.classList.toggle('warn', (data.activeIssuesCount || 0) === 0);
  } else {
    pill.classList.add('hidden');
  }

  const list = $('alertsList');
  if (!data.items || data.items.length === 0) {
    list.innerHTML = '<div class="muted small">No alerts yet. Everything looks good.</div>';
    return;
  }

  list.innerHTML = data.items
    .map((n) => {
      const classes = [
        'alert-item',
        `sev-${n.severity || 'info'}`,
        n.acknowledged ? '' : 'unread',
        n.resolved ? 'resolved' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `
        <div class="${classes}">
          <div class="item-top">
            <span class="item-title">${escapeHtml(n.title)}</span>
            <span class="sev-tag ${escapeHtml(n.severity || 'info')}">${escapeHtml(n.resolved ? 'Resolved' : n.severity)}</span>
          </div>
          <div class="item-msg">${escapeHtml(n.message)}</div>
          <div class="item-meta">
            <span>${formatDateTime(n.timestamp)} • ${escapeHtml(n.category || 'robot')}</span>
            ${n.acknowledged ? '<span>Read</span>' : `<button class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px;" data-ack-id="${escapeHtml(n.id)}">Dismiss</button>`}
          </div>
        </div>
      `;
    })
    .join('');
}

function maybeSendBrowserPush(note) {
  if (!note) return;
  const enabled = localStorage.getItem('s10_browser_push') === '1';
  if (!enabled || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(`Xiaomi S10: ${note.title}`, {
      body: note.message,
      tag: note.key || note.id,
    });
  } catch (_) {}
}

function renderHistory(data) {
  if (!data) return;
  const sum = data.summary || {};
  const totalRuns = sum.totalRuns || 0;
  $('histRuns').textContent = String(totalRuns);
  if ($('histCompleted')) $('histCompleted').textContent = String(sum.completedRuns || 0);
  $('histArea').innerHTML = `${sum.totalAreaM2 || 0} m&sup2;`;
  $('histTime').textContent = formatDuration(sum.totalDurationMin || 0);

  const tabCount = $('historyTabCount');
  if (tabCount) {
    tabCount.textContent = String(totalRuns);
    tabCount.classList.toggle('hidden', totalRuns === 0);
  }

  const list = $('historyList');
  if (!data.items || data.items.length === 0) {
    list.innerHTML = '<div class="muted small">No cleaning runs recorded yet. Start a clean and it will appear here automatically.</div>';
    return;
  }

  list.innerHTML = data.items
    .map((r) => {
      let triggerLabel = r.trigger || r.sweepTypeText || 'Clean';
      if (r.trigger === 'rooms' && r.triggerMeta?.roomNames?.length) {
        triggerLabel = `Rooms: ${r.triggerMeta.roomNames.join(', ')}`;
      } else if (r.trigger === 'zone') {
        triggerLabel = `Zone Clean (${r.triggerMeta?.zoneCount || 1})`;
      } else if (r.trigger === 'goto') {
        triggerLabel = 'Go-To Spot Clean';
      } else if (r.trigger === 'full') {
        triggerLabel = 'Full Clean';
      }

      const bat =
        r.batteryStart !== null && r.batteryEnd !== null
          ? ` • Bat ${r.batteryStart}%→${r.batteryEnd}%`
          : '';
      const hasPath = (r.pathPointCount || 0) > 1;
      const errLine = r.faultText ? `<div class="item-msg" style="color:#fca5a5;">Error: ${escapeHtml(r.faultText)}</div>` : '';

      return `
        <div class="history-item">
          <div class="item-top">
            <span class="item-title">${escapeHtml(triggerLabel)}</span>
            <span class="sev-tag ${escapeHtml(r.status)}">${escapeHtml(r.status.replace('_', ' '))}</span>
          </div>
          <div class="item-msg">
            ${r.areaM2 ?? 0} m&sup2; • ${r.durationMin ?? 0} min • ${escapeHtml(r.modeText || '')} (${escapeHtml(r.suctionText || '')})${bat}
          </div>
          ${errLine}
          <div class="item-meta">
            <span>${formatDateTime(r.startedAt)}</span>
            <div style="display:flex;gap:6px;">
              ${hasPath ? `<button class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px;" data-replay-id="${escapeHtml(r.id)}">View Path</button>` : ''}
              <button class="btn btn-ghost btn-sm" style="padding:2px 8px;font-size:11px;" data-del-history="${escapeHtml(r.id)}">Delete</button>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

let voicePollTimer = null;

async function loadVoiceStatus(showToastMsg = false) {
  try {
    const res = await api('/api/voice/status');
    const packLabel = res.curVoice || '--';
    const langLabel = res.curLang || currentState?.curLang || '--';
    const parts = [`Active Voice Pack: ${packLabel}`, `System Language: ${langLabel}`];
    const pct = Number(res.downloadProgress);
    const downloading =
      (Number.isFinite(pct) && pct > 0 && pct < 100) ||
      (res.targetVoice && res.curVoice && res.targetVoice !== res.curVoice && res.downloadStatus > 0);
    const barWrap = $('voiceProgressBarWrap');
    const barFill = $('voiceProgressBar');

    if (downloading) {
      const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
      parts.push(`Downloading ${res.targetVoice || ''}: ${clamped}%`);
      $('voiceDownloadProgress').textContent = `Installing ${res.targetVoice || 'voice pack'}: ${clamped}%...`;
      barWrap?.classList.remove('hidden');
      if (barFill) barFill.style.width = `${clamped}%`;
    } else if (pct === 100 && res.targetVoice) {
      $('voiceDownloadProgress').textContent = `Voice pack "${res.targetVoice}" installed.`;
      barWrap?.classList.add('hidden');
      if (voicePollTimer) {
        clearInterval(voicePollTimer);
        voicePollTimer = null;
      }
    } else {
      $('voiceDownloadProgress').textContent = '';
      barWrap?.classList.add('hidden');
    }
    $('voicePackStatus').textContent = parts.join(' • ');
    $('voicePackStatus').dataset.loadedPack = '1';
    if (res.curVoice && document.activeElement !== $('voicePackLocaleSelect')) {
      const sel = $('voicePackLocaleSelect');
      if (sel && Array.from(sel.options).some((o) => o.value === res.curVoice)) {
        sel.value = res.curVoice;
      }
    }
    if (showToastMsg) showToast('Voice status updated');
  } catch (err) {
    if (showToastMsg) showToast(`Voice status error: ${err.message}`, true);
  }
}

function startVoiceProgressPolling() {
  if (voicePollTimer) clearInterval(voicePollTimer);
  let ticks = 0;
  voicePollTimer = setInterval(() => {
    ticks++;
    loadVoiceStatus(false);
    if (ticks >= 40) {
      clearInterval(voicePollTimer);
      voicePollTimer = null;
    }
  }, 1500);
}

async function loadAlertSettings() {
  try {
    const res = await api('/api/alerts/settings');
    if (res.settings?.webhookUrl) {
      $('webhookUrlInput').value = res.settings.webhookUrl;
    }
  } catch (_) {}
  const pushToggle = $('browserPushToggle');
  if (pushToggle) {
    pushToggle.checked =
      localStorage.getItem('s10_browser_push') === '1' &&
      'Notification' in window &&
      Notification.permission === 'granted';
  }
}

function initMapViewer() {
  mapViewer = new window.MapViewer($('mapCanvas'), {
    onRoomToggle: (roomId) => toggleRoomId(roomId),
    onHover: (w) => {
      $('mapCoords').textContent = `x: ${w.x.toFixed(2)}m, y: ${w.y.toFixed(2)}m`;
    },
    onZonesChange: (zones) => {
      const has = zones.length > 0;
      $('startZoneBtn').classList.toggle('hidden', !has);
      $('clearZoneBtn').classList.toggle('hidden', !has);
      if (has) {
        $('startZoneBtn').textContent = `Clean ${zones.length} Drawn Zone${zones.length > 1 ? 's' : ''}`;
      }
    },
    onGotoChange: (pin) => {
      const has = !!pin;
      $('startGotoBtn').classList.toggle('hidden', !has);
      $('clearGotoBtn').classList.toggle('hidden', !has);
      if (has) {
        $('startGotoBtn').textContent = `Send Robot to (${pin.x.toFixed(2)}, ${pin.y.toFixed(2)})`;
      }
    },
  });

  // Tool mode buttons
  $('mapToolPicker')
    .querySelectorAll('button')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        $('mapToolPicker')
          .querySelectorAll('button')
          .forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const tool = btn.dataset.tool;
        mapViewer.setTool(tool);

        const hints = {
          rooms: 'Tap rooms on the floorplan to select them. Drag to pan, scroll/pinch to zoom.',
          zone: 'Drag across the floorplan to draw a cleaning zone rectangle. Hold Shift + drag to pan.',
          goto: 'Click any walkable spot on the floorplan to drop a Go-To target pin.',
        };
        $('mapHint').textContent = hints[tool] || '';
      });
    });

  $('mapZoomInBtn').addEventListener('click', () => mapViewer.zoomBy(1.35));
  $('mapZoomOutBtn').addEventListener('click', () => mapViewer.zoomBy(1 / 1.35));
  $('mapZoomFitBtn').addEventListener('click', () => mapViewer.fitToView());
  $('clearReplayBtn').addEventListener('click', () => {
    mapViewer.setReplayPath(null);
    $('clearReplayBtn').classList.add('hidden');
  });

  $('startZoneBtn').addEventListener('click', async () => {
    try {
      await api('/api/map/zone', 'POST', { zones: mapViewer.zones });
      showToast(`Started zone cleaning (${mapViewer.zones.length} zone${mapViewer.zones.length > 1 ? 's' : ''})`);
      mapViewer.clearZones();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('clearZoneBtn').addEventListener('click', () => mapViewer.clearZones());

  $('startGotoBtn').addEventListener('click', async () => {
    if (!mapViewer.gotoPin) return;
    try {
      await api('/api/map/goto', 'POST', mapViewer.gotoPin);
      showToast(`Sent robot to (${mapViewer.gotoPin.x.toFixed(2)}, ${mapViewer.gotoPin.y.toFixed(2)})`);
      mapViewer.clearGoto();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('clearGotoBtn').addEventListener('click', () => mapViewer.clearGoto());

  // Drag & drop .bin directly onto map stage
  const stage = $('mapStage');
  stage.addEventListener('dragover', (e) => {
    e.preventDefault();
    stage.classList.add('drag-over');
  });
  stage.addEventListener('dragleave', () => stage.classList.remove('drag-over'));
  stage.addEventListener('drop', (e) => {
    e.preventDefault();
    stage.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) importBinFile(file);
  });
}

// ===================== MAP EDITOR STUDIO =====================
const EDITOR_ROOM_COLORS = [
  '#03a9f4', '#26a69a', '#5c6bc0', '#ffa726', '#66bb6a',
  '#ab47bc', '#ec407a', '#26c6da', '#ff7043', '#9ccc65',
];

function renderEditorMapSelect(activeMapId) {
  const sel = $('editorMapSelect');
  if (!sel) return;
  if (!savedMapsList.length) {
    sel.innerHTML = '<option value="">No maps</option>';
    return;
  }
  const cur = activeMapId ?? loadedMapId;
  sel.innerHTML = savedMapsList
    .map((m) => {
      const label = `${m.name || `Map ${m.id}`}${m.cur ? ' (Active)' : ''}`;
      return `<option value="${escapeHtml(m.id)}" ${String(m.id) === String(cur) ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    })
    .join('');

  const curEntry = savedMapsList.find((m) => String(m.id) === String(cur));
  if (curEntry && $('renameMapInput') && document.activeElement !== $('renameMapInput')) {
    $('renameMapInput').value = curEntry.name || '';
  }
}

function updateEditorMeta(mapId, map) {
  if (!map) {
    $('editorMeta').textContent = mapId
      ? `Map #${mapId} not cached locally yet`
      : 'No cached map found';
    return;
  }
  const walls = editorViewer ? editorViewer.editWalls.length : (map.virtualWalls || []).length;
  const nogo = editorViewer ? editorViewer.editNoGo.length : (map.noGoAreas || []).length;
  const nomop = editorViewer ? editorViewer.editNoMop.length : (map.noMopAreas || []).length;
  const rooms = (map.rooms || []).length;
  $('editorMeta').textContent = `Map #${mapId} • ${walls} wall${walls === 1 ? '' : 's'} • ${nogo} no-go • ${nomop} no-mop • ${rooms} room${rooms === 1 ? '' : 's'}`;
}

function syncEditorWithMap(mapId, map) {
  if (!editorViewer) return;
  const preserveEdits = !!(
    editorViewer.dirty &&
    editorViewer._lastMapId !== undefined &&
    String(editorViewer._lastMapId) === String(mapId)
  );
  editorViewer._lastMapId = mapId;

  if (map) {
    $('editorEmpty').classList.add('hidden');
    editorViewer.setMapData(map, [], null, preserveEdits);
    editorViewer._fittedOnce = activeTab === 'editor';
  } else {
    $('editorEmpty').classList.remove('hidden');
    editorViewer.setMapData(null);
  }
  editorMergeSelection.clear();
  editorSplitLine = null;
  editorFocusRoomId = null;
  if (map?.rooms?.length) {
    if (!map.rooms.some((r) => Number(r.id) === Number(editorSplitRoomId))) {
      editorSplitRoomId = Number(map.rooms[0].id);
    }
  } else {
    editorSplitRoomId = null;
  }
  renderEditorMapSelect(mapId);
  renderEditorRoomsUI();
  updateEditorSplitUI();
  updateEditorCanvasRoomHighlight();
  updateEditorMeta(mapId, map);
}

function setEditorMode(mode) {
  editorMode = mode === 'rooms' ? 'rooms' : 'restricted';
  $('editorModeTabs')
    .querySelectorAll('button')
    .forEach((b) => b.classList.toggle('active', b.dataset.editorMode === editorMode));
  $('editorRestrictedPanel').classList.toggle('hidden', editorMode !== 'restricted');
  $('editorRoomsPanel').classList.toggle('hidden', editorMode !== 'rooms');
  applyEditorActiveTool();
}

function setEditorRestrictedTool(tool) {
  editorRestrictedTool = tool;
  $('editorToolGrid')
    .querySelectorAll('[data-ed-tool]')
    .forEach((b) => b.classList.toggle('active', b.dataset.edTool === tool));
  if (editorMode === 'restricted') applyEditorActiveTool();
}

function setEditorRoomSubMode(sub) {
  editorRoomSubMode = sub;
  $('roomEditSubTabs')
    .querySelectorAll('button')
    .forEach((b) => b.classList.toggle('active', b.dataset.roomSub === sub));
  $('roomRenameBox').classList.toggle('hidden', sub !== 'rename');
  $('roomMergeBox').classList.toggle('hidden', sub !== 'merge');
  $('roomSplitBox').classList.toggle('hidden', sub !== 'split');
  if (editorMode === 'rooms') applyEditorActiveTool();
  updateEditorCanvasRoomHighlight();
}

function applyEditorActiveTool() {
  if (!editorViewer) return;
  let tool = 'select';
  let hint = '';

  if (editorMode === 'restricted') {
    tool = editorRestrictedTool;
    const hints = {
      select: 'Click any barrier to select it. Drag white handles to resize or drag its body to move. Drag empty space to pan.',
      'draw-wall': 'Drag on the floorplan to draw a red Virtual Wall line. Hold Shift + drag to pan.',
      'draw-nogo': 'Drag on the floorplan to draw a red No-Go Zone rectangle. Hold Shift + drag to pan.',
      'draw-nomop': 'Drag on the floorplan to draw a cyan No-Mop Zone rectangle. Hold Shift + drag to pan.',
    };
    hint = hints[tool] || '';
  } else if (editorRoomSubMode === 'split') {
    tool = 'room-split';
    hint = 'Tap a room to choose it, then drag a golden dividing line across it to split. Hold Shift + drag to pan.';
  } else {
    tool = 'room-select';
    hint =
      editorRoomSubMode === 'merge'
        ? 'Tap 2 or more adjacent rooms on the floorplan to select them for merging.'
        : 'Tap any room on the floorplan to jump to its name input.';
  }

  editorViewer.setTool(tool);
  $('editorHint').textContent = hint;
}

function updateEditorCanvasRoomHighlight() {
  if (!editorViewer) return;
  if (editorMode !== 'rooms') {
    editorViewer.setSelectedRooms(new Set());
    return;
  }
  if (editorRoomSubMode === 'merge') {
    editorViewer.setSelectedRooms(editorMergeSelection);
  } else if (editorRoomSubMode === 'split' && editorSplitRoomId !== null) {
    editorViewer.setSelectedRooms(new Set([Number(editorSplitRoomId)]));
  } else if (editorRoomSubMode === 'rename' && editorFocusRoomId !== null) {
    editorViewer.setSelectedRooms(new Set([Number(editorFocusRoomId)]));
  } else {
    editorViewer.setSelectedRooms(new Set());
  }
}

function polygonDimensions(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return '0m × 0m';
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return `${(maxX - minX).toFixed(1)}m × ${(maxY - minY).toFixed(1)}m`;
}

function renderRestrictionsUI(state) {
  const walls = state.virtualWalls || [];
  const noGo = state.noGoAreas || [];
  const noMop = state.noMopAreas || [];
  const total = walls.length + noGo.length + noMop.length;

  $('saveRestrictedBtn').disabled = !state.dirty;
  $('revertRestrictedBtn').disabled = !state.dirty;
  $('undoRestrictedBtn').disabled = !state.canUndo;
  $('editorUnsavedBadge').classList.toggle('hidden', !state.dirty);
  $('editorUnsavedDot').classList.toggle('hidden', !state.dirty);
  $('restrictionsCountLabel').textContent = `Restrictions (${total})`;
  updateEditorMeta(loadedMapId, loadedMapData);

  const sel = state.selectedItem;
  const selBar = $('selectedRestrictionBar');
  if (sel) {
    const labelMap = { wall: 'Virtual Wall', nogo: 'No-Go Zone', nomop: 'No-Mop Zone' };
    $('selectedRestrictionLabel').textContent = `${labelMap[sel.kind] || 'Item'} #${sel.index + 1} selected`;
    selBar.classList.remove('hidden');
  } else {
    selBar.classList.add('hidden');
  }

  const list = $('restrictionsList');
  if (total === 0) {
    list.innerHTML = '<div class="muted small">No virtual walls or restricted zones on this map.</div>';
    return;
  }

  const rows = [];
  walls.forEach((w, i) => {
    const len = Math.hypot(w.x2 - w.x1, w.y2 - w.y1).toFixed(1);
    const isSel = sel && sel.kind === 'wall' && sel.index === i;
    rows.push(`
      <div class="restriction-row ${isSel ? 'selected' : ''}" data-restr-kind="wall" data-restr-idx="${i}">
        <div class="restriction-info">
          <span class="restr-dot wall"></span>
          <span>Virtual Wall #${i + 1} <span class="muted">• ${len}m</span></span>
        </div>
        <button class="icon-del-btn" data-del-kind="wall" data-del-idx="${i}" title="Delete">&times;</button>
      </div>
    `);
  });
  noGo.forEach((pts, i) => {
    const isSel = sel && sel.kind === 'nogo' && sel.index === i;
    rows.push(`
      <div class="restriction-row ${isSel ? 'selected' : ''}" data-restr-kind="nogo" data-restr-idx="${i}">
        <div class="restriction-info">
          <span class="restr-dot nogo"></span>
          <span>No-Go Zone #${i + 1} <span class="muted">• ${polygonDimensions(pts)}</span></span>
        </div>
        <button class="icon-del-btn" data-del-kind="nogo" data-del-idx="${i}" title="Delete">&times;</button>
      </div>
    `);
  });
  noMop.forEach((pts, i) => {
    const isSel = sel && sel.kind === 'nomop' && sel.index === i;
    rows.push(`
      <div class="restriction-row ${isSel ? 'selected' : ''}" data-restr-kind="nomop" data-restr-idx="${i}">
        <div class="restriction-info">
          <span class="restr-dot nomop"></span>
          <span>No-Mop Zone #${i + 1} <span class="muted">• ${polygonDimensions(pts)}</span></span>
        </div>
        <button class="icon-del-btn" data-del-kind="nomop" data-del-idx="${i}" title="Delete">&times;</button>
      </div>
    `);
  });

  list.innerHTML = rows.join('');
}

function renderEditorRoomsUI() {
  const rooms = loadedMapData?.rooms || [];

  // 1. Rename list
  const renameList = $('roomRenameList');
  if (!rooms.length) {
    renameList.innerHTML = '<div class="muted small">No rooms found on this map.</div>';
  } else {
    renameList.innerHTML = rooms
      .map((r) => {
        const color = EDITOR_ROOM_COLORS[Number(r.id) % EDITOR_ROOM_COLORS.length];
        const hl = Number(editorFocusRoomId) === Number(r.id) ? 'highlighted' : '';
        return `
          <div class="room-rename-row ${hl}" data-rename-room-row="${escapeHtml(r.id)}">
            <span class="room-color-dot" style="background: ${color};"></span>
            <span class="mono muted">#${escapeHtml(r.id)}</span>
            <input type="text" maxlength="40" value="${escapeHtml(r.name)}" data-rename-input="${escapeHtml(r.id)}" />
            <button class="btn btn-secondary btn-sm" style="padding:5px 9px;font-size:12px;" data-rename-save="${escapeHtml(r.id)}">Save</button>
          </div>
        `;
      })
      .join('');
  }

  // 2. Merge pills
  const mergeList = $('roomMergeList');
  if (!rooms.length) {
    mergeList.innerHTML = '<span class="muted small">No rooms found.</span>';
  } else {
    mergeList.innerHTML = rooms
      .map((r) => {
        const active = editorMergeSelection.has(Number(r.id)) ? 'active' : '';
        return `
          <button class="pill-btn ${active}" data-merge-room-id="${escapeHtml(r.id)}">
            ${escapeHtml(r.name)} <span class="muted">#${escapeHtml(r.id)}</span>
          </button>
        `;
      })
      .join('');
  }
  const mergeBtn = $('mergeRoomsBtn');
  mergeBtn.disabled = editorMergeSelection.size < 2;
  mergeBtn.textContent =
    editorMergeSelection.size >= 2
      ? `Merge ${editorMergeSelection.size} Selected Rooms`
      : 'Merge Selected Rooms';

  // 3. Split select
  const splitSel = $('splitRoomSelect');
  if (!rooms.length) {
    splitSel.innerHTML = '<option value="">No rooms</option>';
  } else {
    splitSel.innerHTML = rooms
      .map(
        (r) =>
          `<option value="${escapeHtml(r.id)}" ${Number(r.id) === Number(editorSplitRoomId) ? 'selected' : ''}>${escapeHtml(r.name)} (#${escapeHtml(r.id)})</option>`
      )
      .join('');
  }
}

function updateEditorSplitUI() {
  const box = $('splitLineStatus')?.parentElement;
  const btn = $('splitRoomBtn');
  if (editorSplitLine && editorSplitRoomId !== null) {
    const dist = Math.hypot(editorSplitLine.x2 - editorSplitLine.x1, editorSplitLine.y2 - editorSplitLine.y1).toFixed(2);
    $('splitLineStatus').textContent = `Line ready (${dist}m): (${editorSplitLine.x1.toFixed(2)}, ${editorSplitLine.y1.toFixed(2)}) → (${editorSplitLine.x2.toFixed(2)}, ${editorSplitLine.y2.toFixed(2)})`;
    box?.classList.add('ready');
    btn.disabled = false;
  } else {
    $('splitLineStatus').textContent = 'No split line drawn yet. Drag across the selected room on the map.';
    box?.classList.remove('ready');
    btn.disabled = true;
  }
}

function initEditorViewer() {
  editorViewer = new window.MapViewer($('editorCanvas'), {
    editorMode: true,
    onHover: (w) => {
      $('editorCoords').textContent = `x: ${w.x.toFixed(2)}m, y: ${w.y.toFixed(2)}m`;
    },
    onEditorChange: (state) => {
      renderRestrictionsUI(state);
    },
    onSplitLineChange: (line) => {
      editorSplitLine = line;
      updateEditorSplitUI();
    },
    onRoomToggle: (roomId) => {
      const id = Number(roomId);
      if (editorMode !== 'rooms') return;
      if (editorRoomSubMode === 'merge') {
        if (editorMergeSelection.has(id)) editorMergeSelection.delete(id);
        else editorMergeSelection.add(id);
        renderEditorRoomsUI();
        updateEditorCanvasRoomHighlight();
      } else if (editorRoomSubMode === 'split') {
        editorSplitRoomId = id;
        renderEditorRoomsUI();
        updateEditorSplitUI();
        updateEditorCanvasRoomHighlight();
      } else if (editorRoomSubMode === 'rename') {
        editorFocusRoomId = id;
        renderEditorRoomsUI();
        updateEditorCanvasRoomHighlight();
        const inp = $('roomRenameList').querySelector(`[data-rename-input="${id}"]`);
        if (inp) {
          inp.focus();
          inp.select();
        }
      }
    },
  });

  // Sub-mode tabs (Restricted Areas vs Rooms & Map)
  $('editorModeTabs')
    .querySelectorAll('button')
    .forEach((btn) => {
      btn.addEventListener('click', () => setEditorMode(btn.dataset.editorMode));
    });

  // Restricted area drawing tools
  $('editorToolGrid')
    .querySelectorAll('[data-ed-tool]')
    .forEach((btn) => {
      btn.addEventListener('click', () => setEditorRestrictedTool(btn.dataset.edTool));
    });

  // Room sub-mode tabs (Rename / Merge / Split)
  $('roomEditSubTabs')
    .querySelectorAll('button')
    .forEach((btn) => {
      btn.addEventListener('click', () => setEditorRoomSubMode(btn.dataset.roomSub));
    });

  $('editorZoomInBtn').addEventListener('click', () => editorViewer.zoomBy(1.35));
  $('editorZoomOutBtn').addEventListener('click', () => editorViewer.zoomBy(1 / 1.35));
  $('editorZoomFitBtn').addEventListener('click', () => editorViewer.fitToView());
  $('editorSyncBtn').addEventListener('click', handleCloudSyncClick);
  $('editorEmptySyncBtn').addEventListener('click', handleCloudSyncClick);

  $('editorMapSelect').addEventListener('change', async (e) => {
    const mapId = Number(e.target.value);
    if (!mapId) return;
    if (editorViewer.dirty && !confirm('You have unsaved restricted area edits. Discard them and switch map?')) {
      renderEditorMapSelect(loadedMapId);
      return;
    }
    try {
      await api('/api/maps/select', 'POST', { mapId });
      showToast(`Switched active map to #${mapId}`);
      setTimeout(loadMapsAndRooms, 600);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Save / Undo / Revert / Delete restricted areas
  $('saveRestrictedBtn').addEventListener('click', async () => {
    const btn = $('saveRestrictedBtn');
    const payload = editorViewer.getEditableRestrictions();
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      await api('/api/map/restricted', 'POST', {
        mapId: loadedMapId,
        ...payload,
      });
      editorViewer.markClean();
      showToast('Restricted areas saved to robot!');
      await loadFloorplan(loadedMapId);
    } catch (err) {
      showToast(`Save failed: ${err.message}`, true);
      btn.disabled = false;
    } finally {
      btn.textContent = 'Save to Robot';
    }
  });

  $('undoRestrictedBtn').addEventListener('click', () => editorViewer.undoRestriction());
  $('revertRestrictedBtn').addEventListener('click', () => {
    if (!confirm('Revert all unsaved restricted area changes?')) return;
    editorViewer.revertEdits();
    showToast('Reverted unsaved changes');
  });
  $('deleteSelectedRestrBtn').addEventListener('click', () => editorViewer.deleteSelectedRestriction());
  $('clearAllRestrBtn').addEventListener('click', () => {
    if (!confirm('Remove all virtual walls, no-go zones, and no-mop zones? Click "Save to Robot" afterwards to apply.')) return;
    editorViewer.clearAllRestrictions();
  });

  $('restrictionsList').addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-del-kind]');
    if (delBtn) {
      e.stopPropagation();
      editorViewer.deleteRestriction(delBtn.dataset.delKind, Number(delBtn.dataset.delIdx));
      return;
    }
    const row = e.target.closest('[data-restr-kind]');
    if (row) {
      editorViewer.selectRestriction(row.dataset.restrKind, Number(row.dataset.restrIdx));
    }
  });

  // Keyboard Delete/Backspace shortcut when editing restricted areas
  window.addEventListener('keydown', (e) => {
    if (activeTab !== 'editor' || editorMode !== 'restricted') return;
    if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && editorViewer?.selectedItem) {
      e.preventDefault();
      editorViewer.deleteSelectedRestriction();
    }
  });

  // Room Rename delegation
  $('roomRenameList').addEventListener('click', async (e) => {
    const saveBtn = e.target.closest('[data-rename-save]');
    if (saveBtn) {
      const roomId = Number(saveBtn.dataset.renameSave);
      const inp = $('roomRenameList').querySelector(`[data-rename-input="${roomId}"]`);
      const name = inp ? inp.value.trim() : '';
      if (!name) {
        showToast('Enter a room name first', true);
        return;
      }
      saveBtn.disabled = true;
      try {
        await api('/api/map/room/rename', 'POST', { mapId: loadedMapId, roomId, name });
        showToast(`Renamed room #${roomId} to "${name}"`);
        await loadMapsAndRooms();
      } catch (err) {
        showToast(`Rename failed: ${err.message}`, true);
      } finally {
        saveBtn.disabled = false;
      }
      return;
    }
    const row = e.target.closest('[data-rename-room-row]');
    if (row) {
      editorFocusRoomId = Number(row.dataset.renameRoomRow);
      updateEditorCanvasRoomHighlight();
    }
  });

  // Room Merge
  $('roomMergeList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-merge-room-id]');
    if (!btn) return;
    const id = Number(btn.dataset.mergeRoomId);
    if (editorMergeSelection.has(id)) editorMergeSelection.delete(id);
    else editorMergeSelection.add(id);
    renderEditorRoomsUI();
    updateEditorCanvasRoomHighlight();
  });

  $('clearMergeBtn').addEventListener('click', () => {
    editorMergeSelection.clear();
    renderEditorRoomsUI();
    updateEditorCanvasRoomHighlight();
  });

  $('mergeRoomsBtn').addEventListener('click', async () => {
    const ids = Array.from(editorMergeSelection);
    if (ids.length < 2) return;
    if (!confirm(`Merge ${ids.length} rooms (#${ids.join(', #')}) into a single room on the robot?`)) return;
    const btn = $('mergeRoomsBtn');
    btn.disabled = true;
    btn.textContent = 'Merging...';
    try {
      const res = await api('/api/map/room/merge', 'POST', { mapId: loadedMapId, roomIds: ids });
      editorMergeSelection.clear();
      if (res.resynced) {
        showToast('Rooms merged & floorplan synced!');
      } else {
        showToast('Rooms merged on robot! Click Sync Cloud to refresh room boundaries.');
      }
      await loadMapsAndRooms();
    } catch (err) {
      showToast(`Merge failed: ${err.message}`, true);
      renderEditorRoomsUI();
    }
  });

  // Room Split
  $('splitRoomSelect').addEventListener('change', (e) => {
    editorSplitRoomId = Number(e.target.value);
    updateEditorSplitUI();
    updateEditorCanvasRoomHighlight();
  });

  $('clearSplitLineBtn').addEventListener('click', () => {
    editorViewer.clearSplitLine();
  });

  $('splitRoomBtn').addEventListener('click', async () => {
    if (editorSplitRoomId === null || !editorSplitLine) return;
    const room = loadedMapData?.rooms?.find((r) => Number(r.id) === Number(editorSplitRoomId));
    const roomLabel = room ? `${room.name} (#${room.id})` : `Room #${editorSplitRoomId}`;
    if (!confirm(`Split ${roomLabel} along the drawn golden line?`)) return;
    const btn = $('splitRoomBtn');
    btn.disabled = true;
    btn.textContent = 'Splitting...';
    try {
      const res = await api('/api/map/room/split', 'POST', {
        mapId: loadedMapId,
        roomId: editorSplitRoomId,
        x1: editorSplitLine.x1,
        y1: editorSplitLine.y1,
        x2: editorSplitLine.x2,
        y2: editorSplitLine.y2,
      });
      editorViewer.clearSplitLine();
      if (res.resynced) {
        showToast('Room split & floorplan synced!');
      } else {
        showToast('Room split on robot! Click Sync Cloud to refresh room boundaries.');
      }
      await loadMapsAndRooms();
    } catch (err) {
      showToast(`Split failed: ${err.message}`, true);
    } finally {
      btn.textContent = 'Split Room';
      updateEditorSplitUI();
    }
  });

  // Rename & Delete Map
  $('renameMapBtn').addEventListener('click', async () => {
    const name = $('renameMapInput').value.trim();
    if (!loadedMapId || !name) {
      showToast('Enter a map name first', true);
      return;
    }
    try {
      await api('/api/map/rename', 'POST', { mapId: loadedMapId, name });
      showToast(`Renamed map to "${name}"`);
      await loadMapsAndRooms();
    } catch (err) {
      showToast(`Rename failed: ${err.message}`, true);
    }
  });

  $('deleteMapBtn').addEventListener('click', async () => {
    if (!loadedMapId) return;
    if (!confirm(`Permanently delete Map #${loadedMapId} from the robot and local cache?`)) return;
    try {
      await api('/api/map/delete', 'POST', { mapId: loadedMapId });
      showToast(`Deleted Map #${loadedMapId}`);
      await loadMapsAndRooms();
    } catch (err) {
      showToast(`Delete failed: ${err.message}`, true);
    }
  });

  $('buildNewMapBtn').addEventListener('click', async () => {
    if (!confirm('Start a quick-mapping run to build a new map without cleaning?')) return;
    try {
      await api('/api/map/build-new', 'POST', { mode: 1 });
      showToast('Started quick-mapping run');
    } catch (err) {
      showToast(`Quick map failed: ${err.message}`, true);
    }
  });

  $('cleanBuildMapBtn').addEventListener('click', async () => {
    if (!confirm('Start a full cleaning run to build a new map?')) return;
    try {
      await api('/api/map/build-new', 'POST', { mode: 2 });
      showToast('Started Clean & Build Map run');
    } catch (err) {
      showToast(`Build map failed: ${err.message}`, true);
    }
  });

  $('resetMapBtn').addEventListener('click', async () => {
    if (!confirm('Reset the active map on the robot? This clears all rooms and barriers on the current map.')) return;
    try {
      await api('/api/map/reset', 'POST', {});
      showToast('Current map reset on robot');
      await loadMapsAndRooms();
    } catch (err) {
      showToast(`Reset map failed: ${err.message}`, true);
    }
  });

  applyEditorActiveTool();
}

function wireEvents() {
  // Tab navigation
  $('tabBar')
    .querySelectorAll('.tab-btn')
    .forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

  // Alerts & Notifications controls

  $('browserPushToggle').addEventListener('change', async (e) => {
    if (e.target.checked) {
      if (!('Notification' in window)) {
        e.target.checked = false;
        showToast('Browser notifications not supported here', true);
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        e.target.checked = false;
        localStorage.setItem('s10_browser_push', '0');
        showToast('Notification permission denied', true);
        return;
      }
      localStorage.setItem('s10_browser_push', '1');
      showToast('Browser push notifications enabled');
    } else {
      localStorage.setItem('s10_browser_push', '0');
      showToast('Browser push notifications disabled');
    }
  });

  $('testAlertBtn').addEventListener('click', async () => {
    try {
      await api('/api/alerts/test', 'POST');
      showToast('Test alert triggered');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('ackAllAlertsBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/notifications/ack', 'POST', {});
      renderNotifications(res);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('clearAlertsBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/notifications', 'DELETE');
      renderNotifications(res);
      showToast('Notifications cleared');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('alertsList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ack-id]');
    if (!btn) return;
    try {
      const res = await api('/api/notifications/ack', 'POST', { id: btn.dataset.ackId });
      renderNotifications(res);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('saveWebhookBtn').addEventListener('click', async () => {
    try {
      await api('/api/alerts/settings', 'POST', { webhookUrl: $('webhookUrlInput').value.trim() });
      showToast('Webhook URL saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Cleaning History controls
  $('clearHistoryBtn').addEventListener('click', async () => {
    if (!confirm('Clear all saved cleaning history?')) return;
    try {
      await api('/api/history', 'DELETE');
      showToast('Cleaning history cleared');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('historyList').addEventListener('click', async (e) => {
    const replayBtn = e.target.closest('[data-replay-id]');
    if (replayBtn) {
      try {
        const res = await api(`/api/history/${encodeURIComponent(replayBtn.dataset.replayId)}`);
        if (res.record?.path?.length > 1) {
          if (res.record.mapId && Number(res.record.mapId) !== Number(loadedMapId)) {
            await loadFloorplan(res.record.mapId);
          }
          mapViewer.setReplayPath(res.record.path);
          $('clearReplayBtn').classList.remove('hidden');
          switchTab('control');
          requestAnimationFrame(() => {
            mapViewer.resize();
            mapViewer.fitToView();
            $('mapStage').scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          showToast(`Showing cleaning trail (${res.record.path.length} points)`);
        } else {
          showToast('No path points saved for this run', true);
        }
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    const delBtn = e.target.closest('[data-del-history]');
    if (delBtn) {
      try {
        await api(`/api/history/${encodeURIComponent(delBtn.dataset.delHistory)}`, 'DELETE');
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  // Cloud sync & .bin import controls
  $('syncCloudBtn').addEventListener('click', handleCloudSyncClick);
  $('emptySyncBtn').addEventListener('click', handleCloudSyncClick);
  $('importBinBtn').addEventListener('click', () => $('importBinInput').click());
  $('emptyImportBtn').addEventListener('click', () => $('importBinInput').click());
  $('importBinInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importBinFile(file);
    e.target.value = '';
  });

  $('closeCloudModal').addEventListener('click', closeCloudModal);
  $('cancelCloudModal').addEventListener('click', closeCloudModal);
  $('cancelCloudModalPass').addEventListener('click', closeCloudModal);
  $('startQrBtn').addEventListener('click', startQrLoginFlow);
  $('cloudAuthTabs')
    .querySelectorAll('button')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        setCloudTab(btn.dataset.authTab);
        if (btn.dataset.authTab === 'qr' && $('qrImg').classList.contains('hidden')) {
          startQrLoginFlow();
        }
      });
    });

  const handlePasswordStepResponse = async (resp, res) => {
    const errEl = $('cloudModalError');
    if (res.requiresCaptcha && res.pendingId) {
      pending2FAId = res.pendingId;
      $('cloudLoginStep').classList.add('hidden');
      $('cloud2FAStep').classList.add('hidden');
      $('cloudCaptchaStep').classList.remove('hidden');
      $('submitCloudSync').classList.add('hidden');
      $('submit2FABtn').classList.add('hidden');
      $('submitCaptchaBtn').classList.remove('hidden');
      if (res.captchaDataUrl) $('captchaImg').src = res.captchaDataUrl;
      $('cloudCaptchaCode').value = '';
      $('cloudCaptchaCode').focus();
      if (res.message && res.message.includes('Incorrect')) {
        errEl.textContent = res.message;
        errEl.classList.remove('hidden');
      }
      return;
    }

    if (res.requires2FA && res.pendingId) {
      pending2FAId = res.pendingId;
      $('cloudLoginStep').classList.add('hidden');
      $('cloudCaptchaStep').classList.add('hidden');
      $('cloud2FAStep').classList.remove('hidden');
      $('submitCloudSync').classList.add('hidden');
      $('submitCaptchaBtn').classList.add('hidden');
      $('submit2FABtn').classList.remove('hidden');
      $('cloud2FAInfo').textContent = res.message || 'Enter the 6-digit verification code sent by Xiaomi.';
      $('cloud2FACode').focus();
      return;
    }

    if (!resp.ok || res.ok === false) {
      throw new Error(res.error || `HTTP ${resp.status}`);
    }

    $('cloudPass').value = '';
    closeCloudModal();
    await refreshCloudStatus();
    const count = res.syncResult?.synced?.length || 0;
    if (count > 0) {
      showToast(`Synced ${count} map(s) locally!`);
      await loadMapsAndRooms();
    } else {
      const errMsg = res.syncResult?.errors?.[0]?.error || 'Signed in, but no map blob returned';
      showToast(errMsg, true);
    }
  };

  $('submitCloudSync').addEventListener('click', async () => {
    const btn = $('submitCloudSync');
    const errEl = $('cloudModalError');
    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const resp = await fetch(apiUrl('/api/cloud/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          server: $('cloudServer').value,
          username: $('cloudUser').value.trim(),
          password: $('cloudPass').value,
          saveSession: $('cloudSaveSession').checked,
          syncNow: true,
        }),
      });
      const res = await resp.json();
      await handlePasswordStepResponse(resp, res);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In & Sync Maps';
    }
  });

  $('submitCaptchaBtn').addEventListener('click', async () => {
    const btn = $('submitCaptchaBtn');
    const errEl = $('cloudModalError');
    errEl.classList.add('hidden');
    const captCode = $('cloudCaptchaCode').value.trim();
    if (!captCode) {
      errEl.textContent = 'Please enter the CAPTCHA characters.';
      errEl.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Submitting...';
    try {
      const resp = await fetch(apiUrl('/api/cloud/captcha'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pendingId: pending2FAId, captCode }),
      });
      const res = await resp.json();
      await handlePasswordStepResponse(resp, res);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Submit CAPTCHA';
    }
  });

  $('submit2FABtn').addEventListener('click', async () => {
    const btn = $('submit2FABtn');
    const errEl = $('cloudModalError');
    errEl.classList.add('hidden');
    const code = $('cloud2FACode').value.trim();
    if (!code) {
      errEl.textContent = 'Please enter the 6-digit verification code.';
      errEl.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Verifying & Syncing...';
    try {
      const res = await api('/api/cloud/verify-2fa', 'POST', {
        pendingId: pending2FAId,
        code,
      });
      $('cloudPass').value = '';
      closeCloudModal();
      await refreshCloudStatus();
      const count = res.syncResult?.synced?.length || 0;
      if (count > 0) {
        showToast(`2FA verified! Synced ${count} map(s) locally!`);
        await loadMapsAndRooms();
      } else {
        const errMsg = res.syncResult?.errors?.[0]?.error || '2FA verified, but no map blob returned';
        showToast(errMsg, true);
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify & Sync Maps';
    }
  });

  const resend2FA = async (method) => {
    const errEl = $('cloudModalError');
    errEl.classList.add('hidden');
    try {
      const res = await api('/api/cloud/resend-2fa', 'POST', { pendingId: pending2FAId, method });
      $('cloud2FAInfo').textContent =
        method === 'phone'
          ? 'Sent a new 6-digit code via SMS. Enter it below.'
          : 'Sent a new 6-digit code to your email. Enter it below.';
      showToast(`Code sent via ${res.method || method}`);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  };
  $('resendEmailBtn').addEventListener('click', () => resend2FA('email'));
  $('resendPhoneBtn').addEventListener('click', () => resend2FA('phone'));

  $('cloudLogoutBtn').addEventListener('click', async () => {
    try {
      await api('/api/cloud/logout', 'POST');
      await refreshCloudStatus();
      showToast('Cloud session forgotten — running 100% LAN');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Primary actions
  document.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      try {
        await api('/api/action', 'POST', { action });
        showToast(`Sent: ${action}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Segmented setting pickers
  document.querySelectorAll('.segmented[data-setting]').forEach((group) => {
    const setting = group.dataset.setting;
    group.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const value = Number(btn.dataset.value);
        try {
          await api('/api/settings', 'POST', { [setting]: value });
          showToast(`Updated ${setting}`);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  // Toggles
  $('repeatToggle').addEventListener('change', async (e) => {
    try {
      await api('/api/settings', 'POST', { repeatClean: e.target.checked });
      showToast(`Double clean ${e.target.checked ? 'enabled' : 'disabled'}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('carpetToggle').addEventListener('change', async (e) => {
    try {
      await api('/api/settings', 'POST', { carpetBoost: e.target.checked });
      showToast(`Carpet boost ${e.target.checked ? 'enabled' : 'disabled'}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('carpetAvoidToggle').addEventListener('change', async (e) => {
    try {
      await api('/api/settings', 'POST', { carpetAvoid: e.target.checked });
      showToast(`Carpet avoidance ${e.target.checked ? 'enabled' : 'disabled'}`);
    } catch (err) {
      e.target.checked = !e.target.checked;
      showToast(err.message, true);
    }
  });

  $('calibrateSensorsBtn').addEventListener('click', async () => {
    if (!confirm('Make sure the robot is placed on a flat surface before calibrating sensors. Continue?')) return;
    try {
      await api('/api/action', 'POST', { action: 'calibrate' });
      showToast('Sensor calibration started');
    } catch (err) {
      showToast(`Calibration failed: ${err.message}`, true);
    }
  });

  // Voice language & custom voice pack controls
  $('refreshVoiceStatusBtn').addEventListener('click', () => loadVoiceStatus(true));

  $('saveVoiceLangBtn').addEventListener('click', async () => {
    const lang = $('voiceLangSelect').value;
    try {
      await api('/api/voice/language', 'POST', { lang });
      showToast(`System language set to ${lang}`);
      setTimeout(() => loadVoiceStatus(false), 500);
    } catch (err) {
      showToast(`Language change failed: ${err.message}`, true);
    }
  });

  $('uploadVoiceZipBtn').addEventListener('click', () => $('voiceZipInput').click());
  $('voiceZipInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const targetVoice = $('voicePackLocaleSelect').value || 'en_US';
    if (!confirm(`Flash "${file.name}" as voice pack "${targetVoice}" to the robot over LAN?`)) return;
    const btn = $('uploadVoiceZipBtn');
    btn.disabled = true;
    btn.textContent = 'Uploading...';
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      const dataBase64 = btoa(binary);
      const res = await api('/api/voice/upload', 'POST', { targetVoice, dataBase64 });
      showToast(`Flashing voice pack "${targetVoice}" (MD5 ${res.md5.slice(0, 8)}...)`);
      $('voiceDownloadProgress').textContent = `Robot downloading ${file.name} over LAN...`;
      $('voiceProgressBarWrap').classList.remove('hidden');
      $('voiceProgressBar').style.width = '5%';
      startVoiceProgressPolling();
    } catch (err) {
      showToast(`Voice upload failed: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Choose .zip & Flash';
    }
  });

  $('installVoicePackBtn').addEventListener('click', async () => {
    const targetVoice = $('voicePackId').value.trim() || $('voicePackLocaleSelect').value;
    const url = $('voicePackUrl').value.trim();
    const md5 = $('voicePackMd5').value.trim();
    if (!targetVoice || !url || !md5) {
      showToast('Fill in Voice Pack ID, Package URL, and MD5 checksum', true);
      return;
    }
    if (!confirm(`Download and install voice pack "${targetVoice}" onto the robot?`)) return;
    const btn = $('installVoicePackBtn');
    btn.disabled = true;
    try {
      await api('/api/voice/install', 'POST', { targetVoice, url, md5 });
      showToast(`Started installing voice pack "${targetVoice}"`);
      $('voiceDownloadProgress').textContent = 'Download started...';
      startVoiceProgressPolling();
    } catch (err) {
      showToast(`Voice install failed: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('rememberMapToggle').addEventListener('change', async (e) => {
    try {
      await api('/api/settings', 'POST', { rememberMap: e.target.checked });
      showToast(`Remember maps ${e.target.checked ? 'enabled' : 'disabled'}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Volume
  const volSlider = $('volumeSlider');
  volSlider.addEventListener('input', () => {
    $('volumeValue').textContent = `${volSlider.value} / 10`;
  });
  volSlider.addEventListener('change', async () => {
    try {
      await api('/api/settings', 'POST', { volume: Number(volSlider.value) });
      showToast(`Volume set to ${volSlider.value}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Cloud map upload toggle
  $('disableMapUploadBtn').addEventListener('click', async () => {
    try {
      await api('/api/settings', 'POST', { mapUploads: false });
      showToast('Cloud map uploads disabled on robot');
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('enableMapUploadBtn').addEventListener('click', async () => {
    try {
      await api('/api/settings', 'POST', { mapUploads: true });
      showToast('Cloud map uploads re-enabled');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // DND save
  $('saveDndBtn').addEventListener('click', async () => {
    const [sh, sm] = $('dndStart').value.split(':').map(Number);
    const [eh, em] = $('dndEnd').value.split(':').map(Number);
    try {
      await api('/api/settings', 'POST', {
        dnd: {
          enabled: $('dndToggle').checked,
          startHour: sh,
          startMinute: sm,
          endHour: eh,
          endMinute: em,
        },
      });
      showToast('DND schedule saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Maps & Rooms delegation
  $('loadMapsBtn').addEventListener('click', loadMapsAndRooms);

  $('mapList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-map-id]');
    if (!btn) return;
    const mapId = Number(btn.dataset.mapId);
    try {
      await api('/api/maps/select', 'POST', { mapId });
      showToast(`Switched to map ${mapId}`);
      setTimeout(loadMapsAndRooms, 600);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('roomList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-room-id]');
    if (!btn) return;
    toggleRoomId(Number(btn.dataset.roomId));
  });

  $('clearRoomsBtn').addEventListener('click', () => {
    selectedRooms.clear();
    syncRoomSelectionUI();
  });

  $('cleanRoomsBtn').addEventListener('click', async () => {
    try {
      await api('/api/rooms/clean', 'POST', { roomIds: Array.from(selectedRooms) });
      showToast(`Started room clean (${Array.from(selectedRooms).join(', ')})`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // D-Pad
  document.querySelectorAll('[data-dir]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/direction', 'POST', { direction: btn.dataset.dir });
        showToast(`Direction: ${btn.dataset.dir}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  // Consumables reset
  $('consumablesList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-reset]');
    if (!btn) return;
    const type = btn.dataset.reset;
    if (!confirm(`Reset ${type} consumable life counter back to 100%?`)) return;
    try {
      await api('/api/consumables/reset', 'POST', { type });
      showToast(`Reset ${type} counter`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Refresh button
  $('refreshBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/state?fresh=1');
      renderState(data.state);
      showToast('State refreshed');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Raw MIoT inspector
  $('rawSendBtn').addEventListener('click', async () => {
    const type = $('rawType').value;
    const siid = Number($('rawSiid').value);
    const piid = Number($('rawPiid').value);
    const valStr = $('rawVal').value.trim();

    let payload = { type };
    if (type === 'get') {
      payload = { type, siid, piid };
    } else if (type === 'set') {
      let value = valStr;
      try {
        value = JSON.parse(valStr);
      } catch (_) {}
      payload = { type, siid, piid, value };
    } else if (type === 'action') {
      let inArgs = [];
      if (valStr) {
        try {
          inArgs = JSON.parse(valStr);
        } catch (err) {
          $('rawOut').textContent = `Invalid inArgs JSON: ${err.message}`;
          return;
        }
      }
      payload = { type, siid, aiid: piid, inArgs };
    } else if (type === 'rpc') {
      const [method, ...rest] = valStr.split(' ');
      let params = [];
      if (rest.length > 0) {
        try {
          params = JSON.parse(rest.join(' '));
        } catch (err) {
          $('rawOut').textContent = `Invalid params JSON: ${err.message}`;
          return;
        }
      }
      payload = { type, method: method || 'miIO.info', params };
    }

    $('rawOut').textContent = 'Sending...';
    try {
      const res = await api('/api/raw', 'POST', payload);
      $('rawOut').textContent = JSON.stringify(res.result, null, 2);
    } catch (err) {
      $('rawOut').textContent = `Error: ${err.message}`;
    }
  });
}

function startStream() {
  const es = new EventSource(apiUrl('/api/events'));
  es.addEventListener('state', (ev) => {
    try {
      renderState(JSON.parse(ev.data));
    } catch (_) {}
  });
  es.addEventListener('path', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (mapViewer) mapViewer.setLivePath(data.points || [], data.latestPose || null);
    } catch (_) {}
  });
  es.addEventListener('map_updated', () => {
    loadMapsAndRooms();
  });
  es.addEventListener('notifications', (ev) => {
    try {
      renderNotifications(JSON.parse(ev.data));
    } catch (_) {}
  });
  es.addEventListener('notification', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.summary) renderNotifications(payload.summary);
      if (payload.note) {
        maybeSendBrowserPush(payload.note);
        if (payload.note.severity === 'error' || payload.note.severity === 'warning') {
          showToast(`${payload.note.title}: ${payload.note.message}`, payload.note.severity === 'error');
        }
      }
    } catch (_) {}
  });
  es.addEventListener('history', (ev) => {
    try {
      renderHistory(JSON.parse(ev.data));
    } catch (_) {}
  });
  es.onerror = () => {
    const badge = $('connBadge');
    badge.textContent = 'Reconnecting...';
    badge.className = 'badge badge-muted';
  };
}

initMapViewer();
initEditorViewer();
wireEvents();
const savedTab = (() => {
  try { return localStorage.getItem('s10_active_tab'); } catch (_) { return null; }
})();
switchTab(savedTab || 'control');
refreshCloudStatus();
loadAlertSettings();
startStream();
loadMapsAndRooms();
