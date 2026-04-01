// ============================================================
// script.js — Smart Traffic Light Control System
// UPDATED v3: Vehicle drain during green + proportional time
//
// New behaviour:
//   • Active green road loses 1 vehicle per second (drain)
//   • Drain is written to Firebase every DRAIN_SYNC_INTERVAL secs
//     to avoid hammering the database on every tick
//   • When the green road hits 0 vehicles mid-phase the timer
//     ends early, the road is removed, and the queue rebuilds
//   • All other proportional + skip-zero logic is preserved
// ============================================================

import { auth } from './firebase.js';
import { db } from './firebase.js';
import {
    onAuthStateChanged,
    signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
    ref,
    set,
    onValue
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

// ── Tuneable Constants ────────────────────────────────────
const ROADS = ['A', 'B', 'C', 'D']; // All road IDs
const DB_PATH = 'trafficData'; // Firebase root path
const MIN_GREEN = 5; // Min green seconds
const MAX_GREEN = 60; // Max green seconds
const TOTAL_CYCLE = 120; // Cycle budget (secs) shared proportionally
const DRAIN_RATE = 1; // Vehicles removed per second during green
const DRAIN_SYNC_INTERVAL = 3; // Write updated count to Firebase every N seconds
// (keeps DB writes ~20/min instead of ~60/min)

// ── Runtime State ─────────────────────────────────────────
let trafficData = { A: 0, B: 0, C: 0, D: 0 }; // Live local copy of vehicle counts
let activeQueue = []; // [{road, count, greenTime}] – only roads with count > 0
let currentIndex = 0; // Which entry in activeQueue is currently GREEN
let timerCount = 0; // Seconds remaining in current green phase
let timerInterval = null; // Main setInterval handle
let cycleCount = 0; // Total number of phase switches
let drainAccum = 0; // Seconds elapsed since last Firebase sync of drain
let isTransitioning = false; // Guard: prevents double-switch during yellow phase

// ── Auth Guard ────────────────────────────────────────────
onAuthStateChanged(auth, (user) => {
    if (!user) {
        window.location.href = 'index.html';
        return;
    }
    document.getElementById('adminEmail').textContent = user.email;
    listenToDatabase(); // Subscribe to Firebase counts
});

// ── Logout ────────────────────────────────────────────────
document.getElementById('logoutBtn').addEventListener('click', async() => {
    stopTimer();
    await signOut(auth);
    window.location.href = 'index.html';
});

// ── Admin: Save New Counts to Firebase ───────────────────
document.getElementById('updateBtn').addEventListener('click', async() => {
    const values = {
        A: Math.max(0, parseInt(document.getElementById('countA').value) || 0),
        B: Math.max(0, parseInt(document.getElementById('countB').value) || 0),
        C: Math.max(0, parseInt(document.getElementById('countC').value) || 0),
        D: Math.max(0, parseInt(document.getElementById('countD').value) || 0),
    };

    try {
        await set(ref(db, DB_PATH + '/counts'), values);
        await set(ref(db, DB_PATH + '/lastUpdated'), new Date().toISOString());
        showStatus('✓ Counts saved — smart cycle restarted.', 'success');
        // Apply new counts locally and rebuild simulation
        trafficData = {...values };
        rebuildQueue(trafficData);
    } catch (err) {
        console.error('Firebase write error:', err);
        showStatus('✕ Save failed: ' + err.message, 'error');
    }
});

// ── Firebase Listener ─────────────────────────────────────
// Keeps trafficData in sync and refreshes the UI labels.
// NOTE: We intentionally do NOT call rebuildQueue() here —
// the simulation manages its own drain and only rebuilds on
// an explicit admin "Update" or when a phase ends naturally.
function listenToDatabase() {
    onValue(ref(db, DB_PATH + '/counts'), (snapshot) => {
        if (!snapshot.exists()) return;

        const incoming = snapshot.val();

        // Only sync roads that the simulation isn't currently draining
        // (avoids a Firebase echo overwriting our local drain progress)
        const activeRoad = activeQueue[currentIndex]?.road;
        ROADS.forEach((road) => {
            if (road !== activeRoad) {
                // Safe to accept remote value for non-active roads
                trafficData[road] = incoming[road] ?? 0;
            }
        });

        refreshCountUI();
    });
}

// ── Build Active Queue ────────────────────────────────────
// Filters zeros, sorts descending, assigns proportional green time.
function buildActiveQueue(data) {
    const active = ROADS
        .filter(r => (data[r] || 0) > 0)
        .map(r => ({ road: r, count: data[r] }));

    if (active.length === 0) return [];

    // Highest count first
    active.sort((a, b) => b.count - a.count);

    const total = active.reduce((s, e) => s + e.count, 0);

    active.forEach(entry => {
        const proportion = entry.count / total;
        const raw = Math.round(proportion * TOTAL_CYCLE);
        entry.greenTime = Math.min(MAX_GREEN, Math.max(MIN_GREEN, raw));
    });

    return active;
}

// ── Rebuild Queue & Restart ───────────────────────────────
function rebuildQueue(data) {
    stopTimer();
    isTransitioning = false;
    activeQueue = buildActiveQueue(data);
    currentIndex = 0;
    drainAccum = 0;

    if (activeQueue.length === 0) {
        setAllRed();
        updateStatsBar(null, totalVehicles(), cycleCount, 'IDLE');
        setTimerDisplay('--');
        return;
    }

    startGreenPhase();
}

// ── Start Green Phase ─────────────────────────────────────
function startGreenPhase() {
    if (activeQueue.length === 0 || isTransitioning) return;

    const entry = activeQueue[currentIndex];
    timerCount = entry.greenTime;
    drainAccum = 0;

    // Light up this road
    activateGreen(entry.road);

    // Tell Firebase (and display.html) which road is green
    set(ref(db, DB_PATH + '/activeGreen'), entry.road)
        .catch(e => console.warn('activeGreen write failed:', e));

    updateStatsBar(entry.road, totalVehicles(), cycleCount, 'RUNNING');
    setTimerDisplay(timerCount);

    // ── Main tick: runs every second ────────────────────────
    timerInterval = setInterval(() => {
        // 1. Drain one vehicle from the active road
        drainActiveRoad(entry.road);

        // 2. Decrement phase timer
        timerCount--;
        setTimerDisplay(timerCount);

        // 3. Update stats total
        updateStatsBar(entry.road, totalVehicles(), cycleCount, 'RUNNING');

        // 4. Check if this road's vehicles hit zero mid-phase
        if (trafficData[entry.road] <= 0) {
            trafficData[entry.road] = 0; // Clamp
            flushCountToFirebase(); // Final sync before moving on
            stopTimer();
            handleEarlyEmpty(entry.road);
            return;
        }

        // 5. Check if the phase timer expired
        if (timerCount <= 0) {
            flushCountToFirebase(); // Sync before switching
            stopTimer();
            switchToNextRoad(entry.road);
        }
    }, 1000);
}

// ── Drain One Vehicle Per Second ─────────────────────────
function drainActiveRoad(road) {
    // Decrement local copy
    trafficData[road] = Math.max(0, (trafficData[road] || 0) - DRAIN_RATE);

    // Update the vehicle count label immediately (smooth live UI)
    const el = document.getElementById(`count-${road}`);
    if (el) el.textContent = `${trafficData[road]} vehicles`;

    // Accumulate drain ticks; write to Firebase every N seconds
    drainAccum++;
    if (drainAccum >= DRAIN_SYNC_INTERVAL) {
        drainAccum = 0;
        flushCountToFirebase();
    }
}

// ── Write Current trafficData Counts to Firebase ─────────
// Called periodically during drain and always at phase end.
function flushCountToFirebase() {
    const snapshot = {...trafficData };
    // Clamp all to >= 0 before writing
    ROADS.forEach(r => { snapshot[r] = Math.max(0, snapshot[r] || 0); });

    set(ref(db, DB_PATH + '/counts'), snapshot)
        .catch(e => console.warn('Count flush failed:', e));
    set(ref(db, DB_PATH + '/lastUpdated'), new Date().toISOString())
        .catch(() => {});
}

// ── Handle Road Emptying Mid-Phase ───────────────────────
// Called when the active road's count hits 0 before timer ends.
function handleEarlyEmpty(emptyRoad) {
    cycleCount++;
    updateCycleDisplay();

    // Remove this road from the queue since it's now empty
    activeQueue = activeQueue.filter(e => e.road !== emptyRoad);

    if (activeQueue.length === 0) {
        // Every road is now empty
        setAllRed();
        updateStatsBar(null, 0, cycleCount, 'IDLE');
        setTimerDisplay('--');
        set(ref(db, DB_PATH + '/activeGreen'), null).catch(() => {});
        return;
    }

    // Wrap currentIndex if it overshot after removal
    if (currentIndex >= activeQueue.length) currentIndex = 0;

    // Yellow flash on the road that just emptied, then continue
    showYellowTransition(emptyRoad, () => {
        startGreenPhase();
    });
}

// ── Normal Phase End: Switch to Next Road ────────────────
function switchToNextRoad(prevRoad) {
    cycleCount++;
    updateCycleDisplay();

    // Rebuild fresh queue from current counts so proportions stay accurate
    activeQueue = buildActiveQueue(trafficData);
    currentIndex = 0; // Always start from highest-traffic road after a rebuild

    if (activeQueue.length === 0) {
        setAllRed();
        updateStatsBar(null, 0, cycleCount, 'IDLE');
        setTimerDisplay('--');
        set(ref(db, DB_PATH + '/activeGreen'), null).catch(() => {});
        return;
    }

    showYellowTransition(prevRoad, () => {
        startGreenPhase();
    });
}

// ── Stop Timer Safely ────────────────────────────────────
function stopTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

// ── Total Vehicles Across All Roads ──────────────────────
function totalVehicles() {
    return ROADS.reduce((s, r) => s + (trafficData[r] || 0), 0);
}

// ── Refresh All Count Labels from trafficData ────────────
function refreshCountUI() {
    ROADS.forEach(road => {
        const el = document.getElementById(`count-${road}`);
        if (el) el.textContent = `${trafficData[road] || 0} vehicles`;
    });
    const totalEl = document.getElementById('totalVehicles');
    if (totalEl) totalEl.textContent = totalVehicles();
}

// ── Activate Green on One Road, Red on All Others ────────
function activateGreen(greenRoad) {
    ROADS.forEach(road => {
        const isGreen = road === greenRoad;
        const card = document.getElementById(`card-${road}`);
        const label = document.getElementById(`label-${road}`);
        const redBulb = document.getElementById(`red-${road}`);
        const ylwBulb = document.getElementById(`yellow-${road}`);
        const grnBulb = document.getElementById(`green-${road}`);
        if (!card) return;

        if (isGreen) {
            card.className = 'light-card green-active';
            label.className = 'status-label go';
            label.textContent = 'GO';
            redBulb.classList.remove('on');
            ylwBulb.classList.remove('on');
            grnBulb.classList.add('on');
        } else {
            card.className = 'light-card red-active';
            label.className = 'status-label stop';
            label.textContent = 'STOP';
            redBulb.classList.add('on');
            ylwBulb.classList.remove('on');
            grnBulb.classList.remove('on');
        }
    });
}

// ── Set All Roads to Red / Idle ───────────────────────────
function setAllRed() {
    ROADS.forEach(road => {
        const card = document.getElementById(`card-${road}`);
        const label = document.getElementById(`label-${road}`);
        const redBulb = document.getElementById(`red-${road}`);
        const ylwBulb = document.getElementById(`yellow-${road}`);
        const grnBulb = document.getElementById(`green-${road}`);
        if (!card) return;

        card.className = 'light-card';
        label.className = 'status-label stop';
        label.textContent = 'NO TRAFFIC';
        if (redBulb) redBulb.classList.remove('on');
        if (ylwBulb) ylwBulb.classList.remove('on');
        if (grnBulb) grnBulb.classList.remove('on');
    });
    set(ref(db, DB_PATH + '/activeGreen'), null).catch(() => {});
}

// ── Yellow Transition (2 s) ───────────────────────────────
function showYellowTransition(road, callback) {
    isTransitioning = true;
    const redBulb = document.getElementById(`red-${road}`);
    const ylwBulb = document.getElementById(`yellow-${road}`);
    const grnBulb = document.getElementById(`green-${road}`);

    if (!ylwBulb) { isTransitioning = false;
        callback(); return; }

    if (grnBulb) grnBulb.classList.remove('on');
    ylwBulb.classList.add('on');

    setTimeout(() => {
        ylwBulb.classList.remove('on');
        if (redBulb) redBulb.classList.add('on');
        setTimeout(() => {
            isTransitioning = false;
            callback();
        }, 400);
    }, 2000);
}

// ── Stats Bar Update ──────────────────────────────────────
function updateStatsBar(greenRoad, total, cycles, status) {
    const el = (id) => document.getElementById(id);
    if (el('activeGreen')) el('activeGreen').textContent = greenRoad ? `Road ${greenRoad}` : '—';
    if (el('totalVehicles')) el('totalVehicles').textContent = total;
    if (el('cycleCount')) el('cycleCount').textContent = cycles;
    if (el('sysStatus')) {
        el('sysStatus').textContent = status;
        el('sysStatus').style.color = status === 'RUNNING' ? 'var(--green)' : 'var(--yellow)';
    }
}

function updateCycleDisplay() {
    const el = document.getElementById('cycleCount');
    if (el) el.textContent = cycleCount;
}

function setTimerDisplay(val) {
    const el = document.getElementById('timerDisplay');
    if (el) el.textContent = val;
}

// ── Sidebar Status Toast ──────────────────────────────────
function showStatus(message, type) {
    const el = document.getElementById('statusMsg');
    if (!el) return;
    el.textContent = message;
    el.className = `status-msg status-${type}`;
    el.style.display = 'block';
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 3500);
}