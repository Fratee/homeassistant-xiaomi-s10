let currentState = null;
let selectedRooms = new Set();
let toastTimer = null;
let mapViewer = null;
let loadedMapId = null;
let cloudHasSession = false;
let pending2FAId = null;
let qrPollingActive = false;
let activeTab = 'control';

function switchTab(tabName) {
  const valid = ['control', 'history', 'alerts', 'settings'];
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
  $('roomList')
    .querySelectorAll('[data-room-id]')
    .forEach((btn) => {
      const id = Number(btn.dataset.roomId);
      btn.classList.toggle('active', selectedRooms.has(id));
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
  $('rememberMapToggle').checked = !!s.map?.remember;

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
  } catch (err) {
    $('mapMeta').textContent = `Map load error: ${err.message}`;
  }
}

async function loadMapsAndRooms() {
  try {
    const data = await api('/api/maps');
    const mapList = $('mapList');
    if (!data.maps || data.maps.length === 0) {
      mapList.innerHTML = '<span class="muted">No saved maps found on robot.</span>';
    } else {
      mapList.innerHTML = data.maps
        .map(
          (m) => `
          <button class="pill-btn ${m.cur ? 'active' : ''}" data-map-id="${escapeHtml(m.id)}">
            ${escapeHtml(m.name || `Map ${m.id}`)}${m.cur ? ' (Active)' : ''}${m.cached ? ' • Cached' : ''}
          </button>`
        )
        .join('');
    }

    const roomList = $('roomList');
    selectedRooms.clear();
    if (!data.rooms || data.rooms.length === 0) {
      roomList.innerHTML = '<span class="muted">No named rooms on this map.</span>';
    } else {
      roomList.innerHTML = data.rooms
        .map(
          (r) => `
          <button class="pill-btn" data-room-id="${escapeHtml(r.id)}">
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

  $('fitMapBtn').addEventListener('click', () => mapViewer.fitToView());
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
wireEvents();
const savedTab = (() => {
  try { return localStorage.getItem('s10_active_tab'); } catch (_) { return null; }
})();
switchTab(savedTab || 'control');
refreshCloudStatus();
loadAlertSettings();
startStream();
loadMapsAndRooms();
