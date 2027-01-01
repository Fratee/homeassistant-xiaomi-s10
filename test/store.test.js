const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RobotStore, OFFLINE_WARN_MS } = require('../src/store');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's10-store-test-'));

function makeState(overrides = {}) {
  return {
    online: true,
    status: 4,
    statusText: 'Charging',
    fault: 2105,
    faultIsError: false,
    faultText: 'Fully Charged',
    battery: 100,
    mode: 0,
    modeText: 'Sweep',
    sweepType: 0,
    sweepTypeText: 'Global',
    suction: 2,
    suctionText: 'Medium',
    waterLevel: 1,
    waterLevelText: 'Medium',
    doorState: 3,
    cleaningArea: 0,
    cleaningTime: 0,
    consumables: {
      mainBrush: { life: 80, hours: 288 },
      sideBrush: { life: 70, hours: 126 },
      hepa: { life: 60, hours: 108 },
      mop: { life: 90, hours: 162 },
    },
    map: { curMapId: 1760890149 },
    ...overrides,
  };
}

try {
  const emitted = [];
  const store = new RobotStore({
    dataDir: tmpDir,
    onNotification: (n) => emitted.push(n),
  });

  // 1. Healthy idle state -> no alerts, no history
  store.processState(makeState());
  assert.strictEqual(store.getNotifications().unreadCount, 0);
  assert.strictEqual(store.getHistory().summary.totalRuns, 0);

  // 2. Start room clean -> active session recorded
  store.noteCommandTrigger('rooms', { roomIds: [10, 12], roomNames: ['Toilet', 'Kitchen'] });
  store.processState(
    makeState({ status: 5, statusText: 'Sweeping', battery: 98, cleaningArea: 2, cleaningTime: 1 }),
    [{ x: 0, y: 0, update: 1 }, { x: 1, y: 0, update: 1 }]
  );
  let hist = store.getHistory();
  assert.strictEqual(hist.summary.totalRuns, 1);
  assert.strictEqual(hist.items[0].status, 'in_progress');
  assert.strictEqual(hist.items[0].trigger, 'rooms');
  assert.deepStrictEqual(hist.items[0].triggerMeta.roomNames, ['Toilet', 'Kitchen']);

  // 3. Hardware fault during clean -> fires ONCE (deduplicated)
  store.processState(
    makeState({
      status: 2,
      statusText: 'Paused',
      fault: 515,
      faultIsError: true,
      faultText: 'Main brush entangled',
      battery: 90,
      cleaningArea: 14,
      cleaningTime: 12,
    }),
    [{ x: 0, y: 0, update: 1 }, { x: 1, y: 0, update: 1 }, { x: 2, y: 1, update: 1 }]
  );
  // Repeat same fault poll -> must NOT emit duplicate
  store.processState(
    makeState({
      status: 2,
      statusText: 'Paused',
      fault: 515,
      faultIsError: true,
      faultText: 'Main brush entangled',
      battery: 90,
      cleaningArea: 14,
      cleaningTime: 12,
    })
  );
  const faultNotes = store.getNotifications().items.filter((n) => n.key === 'fault:515');
  assert.strictEqual(faultNotes.length, 1, 'Fault notification must be deduplicated');
  assert.strictEqual(faultNotes[0].severity, 'error');

  // 4. Fault cleared and robot docks -> resolves fault, closes session, emits cleaning alert
  store.processState(makeState({ status: 4, statusText: 'Charging', battery: 82 }));
  const afterDock = store.getNotifications();
  const resolvedFault = afterDock.items.find((n) => n.key === 'fault:515');
  assert.strictEqual(resolvedFault.resolved, true, 'Fault should auto-resolve');

  hist = store.getHistory();
  assert.strictEqual(hist.summary.totalRuns, 1);
  assert.strictEqual(hist.items[0].areaM2, 14);
  assert.strictEqual(hist.items[0].durationMin, 12);
  assert.strictEqual(hist.items[0].batteryStart, 98);
  assert.strictEqual(hist.items[0].batteryEnd, 82);
  assert.strictEqual(hist.items[0].status, 'error'); // had fault during run

  const fullRec = store.getHistoryRecord(hist.items[0].id);
  assert.strictEqual(fullRec.path.length, 3, 'Saved path points should persist');

  // 5. Consumable low + persistence across store reload (no duplicate spam on restart)
  store.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 0, hours: 0 },
        hepa: { life: 5, hours: 9 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  const sideAlerts = store.getNotifications().items.filter((n) => n.key === 'consumable:side');
  assert.strictEqual(sideAlerts.length, 1);

  const reloaded = new RobotStore({ dataDir: tmpDir });
  assert.strictEqual(reloaded.getHistory().summary.totalRuns, 1, 'History persists across reload');
  reloaded.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 0, hours: 0 },
        hepa: { life: 5, hours: 9 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  const sideAlertsAfterReload = reloaded.getNotifications().items.filter((n) => n.key === 'consumable:side');
  assert.strictEqual(sideAlertsAfterReload.length, 1, 'Consumable alert must not re-spam after reload');

  // Clearing notifications must NOT cause ongoing 0% consumables to re-trigger on next poll or restart
  reloaded.clearNotifications();
  assert.strictEqual(reloaded.getNotifications().items.length, 0);
  reloaded.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 0, hours: 0 },
        hepa: { life: 0, hours: 0 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  assert.strictEqual(
    reloaded.getNotifications().items.length,
    0,
    'Consumable alerts must stay silent after Clear'
  );

  const reloadedAfterClear = new RobotStore({ dataDir: tmpDir });
  reloadedAfterClear.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 0, hours: 0 },
        hepa: { life: 0, hours: 0 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  assert.strictEqual(
    reloadedAfterClear.getNotifications().items.length,
    0,
    'Consumable alerts must stay silent after Clear + restart'
  );

  // Resetting a consumable back to 100% resolves it, so a future drop to 0% alerts again
  reloadedAfterClear.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 100, hours: 180 },
        hepa: { life: 0, hours: 0 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  reloadedAfterClear.processState(
    makeState({
      consumables: {
        mainBrush: { life: 80, hours: 288 },
        sideBrush: { life: 0, hours: 0 },
        hepa: { life: 0, hours: 0 },
        mop: { life: 90, hours: 162 },
      },
    })
  );
  assert.strictEqual(
    reloadedAfterClear.getNotifications().items.filter((n) => n.key === 'consumable:side').length,
    1,
    'Consumable alert should trigger again after reset and subsequent depletion'
  );

  // 6. Offline alert only triggers after > 5 minutes continuous offline
  assert.strictEqual(OFFLINE_WARN_MS, 5 * 60 * 1000, 'Offline warn threshold should be 5 minutes');
  reloaded.processState({ online: false, error: 'timeout' });
  assert.strictEqual(
    reloaded.getNotifications().items.filter((n) => n.key === 'connectivity:offline').length,
    0,
    'Offline alert must not fire immediately'
  );
  reloaded.offlineSince = Date.now() - (OFFLINE_WARN_MS - 1000);
  reloaded.processState({ online: false, error: 'timeout' });
  assert.strictEqual(
    reloaded.getNotifications().items.filter((n) => n.key === 'connectivity:offline').length,
    0,
    'Offline alert must not fire before 5 minutes'
  );
  reloaded.offlineSince = Date.now() - OFFLINE_WARN_MS - 1000;
  reloaded.processState({ online: false, error: 'timeout' });
  assert.strictEqual(
    reloaded.getNotifications().items.filter((n) => n.key === 'connectivity:offline').length,
    1,
    'Offline alert must fire after > 5 minutes'
  );

  // Acknowledge all
  reloaded.acknowledgeNotification(null);
  assert.strictEqual(reloaded.getNotifications().unreadCount, 0);

  console.log('ALL STORE (HISTORY & NOTIFICATIONS) TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
