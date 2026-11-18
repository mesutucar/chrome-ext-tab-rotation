// background.js

// Global state
let fullscreenEnabled = false;
let overlayEnabled = true;
let startAtStartupEnabled = false;
let running = false;
let paused = false;
let pendingReloadTabId = null;
let currentTabDuration = 10;
let countdownEndsAt = 0; // absolute ms deadline the overlay counts down to

// Tracks whether the persisted running/paused state has been rehydrated after
// a service-worker restart. MV3 service workers are terminated when idle, which
// wipes the in-memory globals above; we restore them from chrome.storage.session.
let stateLoaded = false;
const RUNTIME_STATE_KEY = 'runtimeState';

// --- Timing core ---------------------------------------------------------
// chrome.alarms cannot be the primary timer here: in packed / Web-Store builds
// (this manifest has an update_url) Chrome clamps alarm delays to a 30 second
// minimum, so a 10s tab duration would never fire on time. Instead:
//   * setTimeout drives the actual rotation (accurate, sub-second),
//   * a keepalive ping stops Chrome idling the worker out from under it,
//   * the absolute due-time is persisted, and
//   * a periodic 'watchdog' alarm recovers the schedule if the worker is
//     terminated regardless (worst case: rotation resumes within ~30s).
let rotateTimeout = null;
let reloadTimeout = null;
let keepAliveInterval = null;
let nextRotateAt = 0;          // absolute ms timestamp the next rotation is due
let reloadAt = 0;              // absolute ms timestamp the pending reload is due
let pausedRemaining = null;    // seconds left on the current tab when paused
let rotationInFlight = false;  // guards against overlapping rotateTabs() runs
let startPending = false;      // guards against a double start while settings load
let currentNextTitle = 'Next';
let currentRotationTabId = null; // tab the overlay/countdown currently belongs to

const WATCHDOG_ALARM = 'watchdog';
const WATCHDOG_PERIOD_MINUTES = 0.5; // 30s — the shortest period Chrome honours

// --- Helper: extract the hostname key used for per-tab settings ---
// Per-tab settings are stored (in options.js) keyed by hostname, e.g. "example.com".
// Every lookup must use the same key or configuration silently defaults.
function getHostKey(url) {
    if (!url) return undefined;
    return url.split("/")[2];
}

// --- Path restrictions ---------------------------------------------------
// Some hosts serve many pages but only specific ones belong in the rotation.
// For a host listed here, a tab is rotated only if its path matches.
const PATH_RESTRICTED_HOSTS = {
    // ecospend OpenSearch: dashboards only
    'logs.ecospend.com': path => path.includes('_dashboards/app/dashboards'),
    'os.ecospend.com': path => path.includes('_dashboards/app/dashboards'),
    // ecospend Grafana: the PIS & AIS submissions dashboard only
    'grafana.apps.int.infra.ecospend.cloud': path => path.includes('/d/pis-ais-all-envs/pis-and-ais-submissions'),
};

// Single source of truth for "does this URL belong in the rotation?".
function isRotationEligible(url, tabSettings) {
    if (!url || !url.startsWith('https://')) return false;
    const config = tabSettings[getHostKey(url)];
    if (!config || config.include !== true) return false;

    let parsed;
    try {
        parsed = new URL(url);
    } catch (error) {
        return false;
    }
    const pathRule = PATH_RESTRICTED_HOSTS[parsed.hostname];
    return pathRule ? pathRule(parsed.pathname) : true;
}

// --- Persist/restore runtime state so rotation survives service-worker restarts ---
function persistRuntimeState() {
    // Fire-and-forget: callers must not have to await bookkeeping.
    return chrome.storage.session.set({
        [RUNTIME_STATE_KEY]: {
            running,
            paused,
            nextRotateAt,
            reloadAt,
            pausedRemaining,
            pendingReloadTabId,
            currentTabDuration,
            countdownEndsAt,
            currentNextTitle,
            currentRotationTabId
        }
    }).catch(error => {
        console.warn(`[Background] Failed to persist runtime state: ${error?.message || error}`);
    });
}

async function ensureStateLoaded() {
    if (stateLoaded) return;
    try {
        const data = await chrome.storage.session.get({ [RUNTIME_STATE_KEY]: null });
        const persisted = data[RUNTIME_STATE_KEY];
        if (persisted) {
            running = !!persisted.running;
            paused = !!persisted.paused;
            nextRotateAt = persisted.nextRotateAt || 0;
            reloadAt = persisted.reloadAt || 0;
            pausedRemaining = persisted.pausedRemaining ?? null;
            countdownEndsAt = persisted.countdownEndsAt || 0;
            pendingReloadTabId = persisted.pendingReloadTabId ?? null;
            currentTabDuration = persisted.currentTabDuration ?? 10;
            currentNextTitle = persisted.currentNextTitle || 'Next';
            currentRotationTabId = persisted.currentRotationTabId ?? null;
        }
    } catch (error) {
        console.warn(`[Background] Failed to load runtime state: ${error?.message || error}`);
    }
    stateLoaded = true;
}

// --- Timer helpers -------------------------------------------------------
function startKeepAlive() {
    if (keepAliveInterval) return;
    // Touching an extension API resets the worker's idle timer. Without this the
    // worker is killed mid-countdown and the setTimeout below dies with it.
    keepAliveInterval = setInterval(() => {
        try {
            // Callback form works on every Chrome version and never rejects.
            chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
        } catch (error) {
            /* keepalive ping is best-effort */
        }
    }, 20000);
}

function stopKeepAlive() {
    if (keepAliveInterval) {
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
    }
}

async function ensureWatchdog() {
    try {
        const existing = await chrome.alarms.get(WATCHDOG_ALARM);
        if (!existing) {
            await chrome.alarms.create(WATCHDOG_ALARM, {
                delayInMinutes: WATCHDOG_PERIOD_MINUTES,
                periodInMinutes: WATCHDOG_PERIOD_MINUTES
            });
        }
    } catch (error) {
        console.warn(`[Background] Failed to create watchdog alarm: ${error?.message || error}`);
    }
}

function clearRotateTimer() {
    if (rotateTimeout) {
        clearTimeout(rotateTimeout);
        rotateTimeout = null;
    }
}

function clearReloadTimer() {
    if (reloadTimeout) {
        clearTimeout(reloadTimeout);
        reloadTimeout = null;
    }
}

// Schedule the next rotation `delaySeconds` from now.
function scheduleRotation(delaySeconds) {
    clearRotateTimer();
    const delayMs = Math.max(0, delaySeconds * 1000);
    nextRotateAt = Date.now() + delayMs;
    persistRuntimeState();
    ensureWatchdog();
    startKeepAlive();
    rotateTimeout = setTimeout(() => {
        rotateTimeout = null;
        if (running && !paused) rotateTabs();
    }, delayMs);
}

function cancelReload() {
    clearReloadTimer();
    pendingReloadTabId = null;
    reloadAt = 0;
}

// Schedule a pre-emptive reload of `tabId` in `delaySeconds`.
function scheduleReload(tabId, delaySeconds) {
    clearReloadTimer();
    const delayMs = Math.max(0, delaySeconds * 1000);
    pendingReloadTabId = tabId;
    reloadAt = Date.now() + delayMs;
    persistRuntimeState();
    reloadTimeout = setTimeout(() => {
        reloadTimeout = null;
        performPendingReload();
    }, delayMs);
}

async function performPendingReload() {
    if (!running || paused || pendingReloadTabId === null) {
        cancelReload();
        return;
    }
    const tabId = pendingReloadTabId;
    try {
        const tabDetails = await chrome.tabs.get(tabId);
        // Only reload if the tab is still part of the rotation (it may have been
        // navigated to a non-rotated page on the same host since scheduling).
        const data = await chrome.storage.sync.get({ tabSettings: {} });
        if (isRotationEligible(tabDetails.url, data.tabSettings || {})) {
            await chrome.tabs.reload(tabId);
        }
    } catch (error) {
        console.warn(`[Background] Pending reload of tab ${tabId} failed: ${error?.message || error}`);
    }
    cancelReload();
    persistRuntimeState();
}

// Re-arm in-memory timers from the persisted due-times after a worker restart.
function restoreTimersAfterWake() {
    if (!running || paused) return;
    startKeepAlive();
    ensureWatchdog();

    const now = Date.now();

    if (reloadAt && pendingReloadTabId !== null && !reloadTimeout) {
        if (now >= reloadAt) performPendingReload();
        else scheduleReload(pendingReloadTabId, (reloadAt - now) / 1000);
    }

    if (!rotateTimeout) {
        if (!nextRotateAt || now >= nextRotateAt) {
            // Overdue (the worker was asleep past the due time). Go through
            // scheduleRotation(0) rather than calling rotateTabs() directly: it
            // sets rotateTimeout synchronously, so a second waker arriving in the
            // same tick sees the timer as armed and won't rotate a second time.
            scheduleRotation(0);
        } else {
            const remaining = Math.ceil((nextRotateAt - now) / 1000);
            scheduleRotation(remaining);
            startCountdown(currentNextTitle, remaining); // Resync the overlay.
        }
    }
}

// --- Helper: ensure overlay content script is present before messaging ---
async function sendOverlayMessage(tabId, message) {
    const attemptSend = () => chrome.tabs.sendMessage(tabId, message);

    try {
        await attemptSend();
    } catch (error) {
        if (error?.message?.includes('Receiving end does not exist')) {
            try {
                await chrome.scripting.executeScript({
                    target: { tabId },
                    files: ['overlay.js']
                });
                await attemptSend();
            } catch (retryError) {
                console.warn(`[Background] Overlay message retry failed for tab ${tabId}: ${retryError?.message || retryError}`);
            }
        } else {
            console.warn(`[Background] Error sending message to tab ${tabId}: ${error?.message || error}`);
        }
    }
}

async function sendOverlayMessageToActiveTab(message) {
    try {
        // Prefer the tab the rotation actually activated. Deriving the target from
        // a fresh tabs.query() is both slower (it re-reads storage on every 1s
        // countdown tick) and wrong when tabs span multiple windows.
        if (currentRotationTabId !== null) {
            try {
                const tab = await chrome.tabs.get(currentRotationTabId);
                if (tab?.active) {
                    await sendOverlayMessage(currentRotationTabId, message);
                    return;
                }
            } catch (error) {
                currentRotationTabId = null; // Tab is gone; fall through to query.
            }
        }

        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const targetTab = tabs.find(tab => typeof tab.id === 'number');
        if (targetTab?.id !== undefined) {
            await sendOverlayMessage(targetTab.id, message);
        }
    } catch (error) {
        console.warn(`[Background] Error determining active tab for overlay message: ${error?.message || error}`);
    }
}

// --- Help function to get valid, included tabs ---
async function getValidRotationTabs() {
    try {
        const tabs = await chrome.tabs.query({}); // All tabs across all windows
        const settingsData = await chrome.storage.sync.get({ tabSettings: {} });
        const tabSettings = settingsData.tabSettings || {};
        return tabs.filter(tab => isRotationEligible(tab.url, tabSettings));
    } catch (error) {
        console.warn("[Background] Error when fetching valid tabs:", error);
        return [];
    }
}

// Index (in validTabs) of the tab the rotation is currently on, or -1.
//
// The rotation's own cursor (currentRotationTabId) is authoritative. Looking only
// at "the active tab of the first tab's window" breaks with several windows: once
// the rotation moves to another window, that first window's active tab never
// changes, so the same "next" tab gets picked forever.
//
// preferredTabId lets a caller name the tab explicitly (e.g. the tab whose overlay
// button was clicked).
async function findCurrentRotationIndex(validTabs, preferredTabId = null) {
    if (preferredTabId !== null) {
        const idx = validTabs.findIndex(t => t.id === preferredTabId);
        if (idx !== -1) return idx;
    }

    const current = validTabs.find(t => t.id === currentRotationTabId);
    if (current) {
        // If the user switched to another rotated tab by hand in the same window,
        // continue from the tab they are looking at.
        const activeInWindow = validTabs.find(t => t.windowId === current.windowId && t.active);
        return validTabs.indexOf(activeInWindow ?? current);
    }

    // No cursor yet (first run, or the tab was closed): start from what the user sees.
    try {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (active) return validTabs.findIndex(t => t.id === active.id);
    } catch (error) {
        console.warn("[Background] Error querying active tab:", error);
    }
    return -1;
}

function truncateTitle(title) {
    return title.length > 30 ? title.substring(0, 27) + '...' : title;
}


// Read global settings
function loadAllSettings(callback) {
    chrome.storage.sync.get({
        fullscreenEnabled: false,
        overlayEnabled: true,
        startAtStartupEnabled: false
    }, (data) => {
        if (chrome.runtime.lastError) {
            console.error("[Background] Error loading global settings:", chrome.runtime.lastError.message);
            // Use defaults if error occurs
            fullscreenEnabled = false;
            overlayEnabled = true;
            startAtStartupEnabled = false;
        } else {
            fullscreenEnabled = data.fullscreenEnabled;
            overlayEnabled = data.overlayEnabled;
            startAtStartupEnabled = data.startAtStartupEnabled;
        }
        if (callback) callback(data);
    });
}

// Update icon based on state
function updateIcon() {
    let iconPath = "red.png"; // Stopped
    if (running) {
        iconPath = paused ? "yellow.png" : "green.png";
    }
    chrome.action.setIcon({ path: iconPath }, () => void chrome.runtime.lastError);
}

// Start count-down in overlay.
//
// The background sends the countdown's absolute DEADLINE once, and overlay.js
// derives the displayed seconds from the clock. There is deliberately no
// per-second ticker here: when both sides counted independently they drifted
// against each other and the display raced to 0 while rotation stayed correct.
// One authoritative deadline also means the display survives the service worker
// being terminated, and costs one message per tab instead of one per second.
function startCountdown(nextTitle, duration) {
    // Never paint a countdown once rotation has been stopped (e.g. a manual
    // navigation that left fewer than two tabs).
    if (!running) return;

    currentTabDuration = duration; // Store the duration for the current tab
    currentNextTitle = nextTitle || 'Next'; // Remembered so a woken worker can resync
    countdownEndsAt = Date.now() + duration * 1000;
    persistRuntimeState();

    if (!overlayEnabled) {
        sendOverlayMessageToActiveTab({ action: 'hideCountdown' });
        return;
    }

    sendOverlayMessageToActiveTab(buildCountdownMessage());
}

// Snapshot of countdown state for the overlay. While paused we send the frozen
// number of seconds instead of a deadline, so the overlay holds it steady.
function buildCountdownMessage() {
    if (paused) {
        return {
            action: 'updateCountdown',
            pausedSeconds: pausedRemaining ?? currentTabDuration,
            nextTabTitle: currentNextTitle || 'Next',
            isPaused: true
        };
    }
    return {
        action: 'updateCountdown',
        endsAt: countdownEndsAt,
        nextTabTitle: currentNextTitle || 'Next',
        isPaused: false
    };
}

// Push the current countdown state to the active rotation tab (used when a tab
// finishes (re)loading and its freshly-created overlay has nothing to show yet).
function resendCountdownState() {
    if (!running || !overlayEnabled) return;
    sendOverlayMessageToActiveTab(buildCountdownMessage());
}

// Advance the rotation to the next tab.
async function rotateTabs() {
    if (paused || !running) return;

    // The startup path and the watchdog alarm can both decide a rotation is
    // overdue in the same worker instance. Without this guard the two async runs
    // interleave and advance two tabs at once (skipping one).
    if (rotationInFlight) return;
    rotationInFlight = true;
    try {
        await performRotation();
    } finally {
        rotationInFlight = false;
    }
}

async function performRotation() {
    const validTabs = await getValidRotationTabs();

    if (validTabs.length < 2) {
        console.log("[Background] Fewer than 2 tabs in rotation; stopping.");
        stopRotation();
        return;
    }

    const currentValidIndex = await findCurrentRotationIndex(validTabs);
    // Not in the list (first run, or the current tab left the rotation): start at the first tab.
    const nextIndex = currentValidIndex === -1 ? 0 : (currentValidIndex + 1) % validTabs.length;

    await activateTabAndScheduleNext(validTabs[nextIndex], validTabs);
}

// Activate a tab, make it the rotation's current tab, and plan the next
// rotation/refresh. While paused, the tab becomes current but stays frozen on
// its full duration so resuming gives it its whole display time.
async function activateTabAndScheduleNext(tabToActivate, allValidTabs) {
    let tabSettings;
    try {
        const storageData = await chrome.storage.sync.get({ tabSettings: {} });
        tabSettings = storageData.tabSettings || {};
    } catch (error) {
        console.warn(`[Background] Error reading tab settings: ${error?.message || error}`);
        if (running && !paused) scheduleRotation(10);
        return;
    }
    const displayDurationCurrent = tabSettings[getHostKey(tabToActivate.url)]?.displayDuration ?? 10;

    let activatedTab;
    try {
        activatedTab = await chrome.tabs.update(tabToActivate.id, { active: true });
    } catch (error) {
        console.warn(`[Background] Error activating tab ${tabToActivate.id}: ${error?.message || error}`);
    }
    if (!activatedTab) {
        if (running && !paused) scheduleRotation(10); // Attempt to recover
        return;
    }

    // Rotation may have been stopped while we were switching.
    if (!running) return;

    // Drop any pending pre-emptive reload from the previous tab. Note we do
    // NOT clear the rotate timer separately: scheduleRotation() replaces it
    // atomically.
    cancelReload();
    currentRotationTabId = activatedTab.id;

    if (paused) {
        pausedRemaining = displayDurationCurrent;
    } else {
        scheduleRotation(displayDurationCurrent);
    }

    const currentIndexInAllValid = allValidTabs.findIndex(t => t.id === activatedTab.id);
    let nextUpTitle = 'Next';

    if (currentIndexInAllValid !== -1 && allValidTabs.length > 1) {
        const nextPotentialTab = allValidTabs[(currentIndexInAllValid + 1) % allValidTabs.length];
        nextUpTitle = truncateTitle(nextPotentialTab.title || nextPotentialTab.url);

        // Pre-emptive reload of the *next* tab, 3s before the switch, provided the
        // current tab is shown long enough for that to make sense.
        const refreshNextTab = tabSettings[getHostKey(nextPotentialTab.url)]?.refresh ?? false;
        if (refreshNextTab && displayDurationCurrent > 5 && !paused) {
            scheduleReload(nextPotentialTab.id, displayDurationCurrent - 3);
        }
    } else if (allValidTabs.length <= 1) {
        // Only one tab left: it won't rotate, so "next" is itself.
        nextUpTitle = truncateTitle(activatedTab.title || activatedTab.url);
    }

    startCountdown(nextUpTitle, displayDurationCurrent);

    if (fullscreenEnabled) {
        chrome.windows.update(activatedTab.windowId, { state: "fullscreen" }).catch(error => {
            console.warn(`[Background] Fullscreen update failed: ${error?.message || error}`);
        });
    }
}


// Listen for alarms. The only alarm we schedule now is the periodic watchdog:
// it exists purely to recover the schedule if Chrome terminated the worker (and
// with it the setTimeout that normally drives rotation).
chrome.alarms.onAlarm.addListener((alarm) => {
    (async () => {
        // The worker may have just been started by this alarm, so the in-memory
        // running/paused/due-time globals are blank until rehydrated.
        await ensureStateLoaded();

        if (alarm.name !== WATCHDOG_ALARM) return; // Ignore legacy 'rotate'/'reload' alarms
        if (!running || paused) return;

        restoreTimersAfterWake();
    })();
});


// Start rotation
function startRotation() {
    console.log("[Background] Starting rotation...");
    // `running` only flips once settings have loaded, so a second start in the
    // meantime (double click, startup + onStartup) must be caught separately.
    if (running || startPending) return;
    startPending = true;
    loadAllSettings(() => { // Ensure settings are fresh
        startPending = false;
        if (running) return;
        running = true;
        paused = false;
        stateLoaded = true;
        nextRotateAt = 0;
        cancelReload();
        persistRuntimeState();
        startKeepAlive();
        ensureWatchdog();
        updateIcon();
        rotateTabs(); // Initial call to start the cycle
    });
}

// Stop rotation
function stopRotation() {
    console.log("[Background] Stopping rotation...");
    if (!running) return;
    running = false;
    paused = false; // Ensure paused is also false
    stateLoaded = true;
    nextRotateAt = 0;
    clearRotateTimer();
    cancelReload();
    stopKeepAlive();
    persistRuntimeState();
    chrome.alarms.clearAll(() => {}); // Clear all alarms set by this extension
    countdownEndsAt = 0;

    // Send message to hide countdown on the currently active tab
    sendOverlayMessageToActiveTab({
        action: 'hideCountdown'
    });
    updateIcon();
}

// Pause rotation
function pauseRotation() {
    console.log("[Background] Pausing rotation...");
    if (running && !paused) {
        paused = true;

        // Capture how much of the current tab's time is left, so resuming picks up
        // where it stopped instead of restarting the tab's full duration.
        const remaining = nextRotateAt
            ? Math.max(0, Math.ceil((nextRotateAt - Date.now()) / 1000))
            : currentTabDuration;
        pausedRemaining = remaining;

        clearRotateTimer();
        cancelReload(); // No pending reload while paused
        stopKeepAlive();
        persistRuntimeState();

        // Freeze the overlay on the remaining seconds and flip the button to ▶.
        if (overlayEnabled) {
            sendOverlayMessageToActiveTab(buildCountdownMessage());
        }
        updateIcon();
    }
}

// Resume rotation
function resumeRotation() {
    console.log("[Background] Resuming rotation...");
    if (running && paused) {
        paused = false;

        // Continue the current tab with whatever time was left when it was paused,
        // rather than restarting its full duration or jumping straight to the next.
        const remaining = pausedRemaining ?? currentTabDuration;
        pausedRemaining = null;

        updateIcon();

        if (remaining > 0) {
            scheduleRotation(remaining);
            startCountdown(currentNextTitle, remaining);
        } else {
            persistRuntimeState();
            rotateTabs(); // Time was already up; advance immediately.
        }
    }
}


// Listen for messages from popup or overlay
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Make the listener async to allow await within switch cases if needed for sendResponse
    (async () => {
        // The worker may have just been woken by this message with stale in-memory
        // state; rehydrate before acting so stop/pause/status reflect reality.
        await ensureStateLoaded();
        switch (message.action) {
            case 'start':
                startRotation();
                sendResponse({
                    status: 'started',
                    running,
                    paused
                });
                break;
            case 'stop':
                stopRotation();
                sendResponse({
                    status: 'stopped',
                    running,
                    paused
                });
                break;
            case 'pause':
                pauseRotation();
                sendResponse({
                    status: 'paused',
                    running,
                    paused
                });
                break;
            case 'resume':
                resumeRotation();
                sendResponse({
                    status: 'resumed',
                    running,
                    paused
                });
                break;
            case 'status':
                let state = "Stopped";
                if (running) {
                    state = paused ? "Paused" : "Started";
                }
                sendResponse({
                    state,
                    running,
                    paused,
                    fullscreenEnabled,
                    overlayEnabled,
                    startAtStartupEnabled
                });
                break;
            case 'updateSettings':
                loadAllSettings(() => {
                    // Settings reloaded, if rotation is running, it will pick them up on next cycle.
                    // If overlay setting changed, need to potentially hide/show overlay.
                    // Reflect an overlay on/off change immediately. Note we resend the
                    // existing countdown state rather than calling startCountdown():
                    // saving settings must not restart the current tab's deadline.
                    if (running) {
                        if (!overlayEnabled) {
                            sendOverlayMessageToActiveTab({ action: 'hideCountdown' });
                        } else {
                            resendCountdownState();
                        }
                    }
                    sendResponse({
                        status: 'settingsUpdated'
                    });
                });
                break;
            case 'requestCountdownState':
                // A freshly injected overlay (new page load, tab refresh, or
                // re-injection) asks for the current state, since the background
                // only pushes it on tab activation. Answer only for the tab the
                // rotation is currently showing — otherwise every background tab
                // that loads would paint a stale countdown of its own.
                if (running && overlayEnabled &&
                    sender?.tab?.id !== undefined &&
                    sender.tab.id === currentRotationTabId) {
                    sendOverlayMessage(sender.tab.id, buildCountdownMessage());
                }
                sendResponse({ status: 'countdownStateSent', running, paused });
                break;
            case 'goToPreviousTab':
            case 'goToNextTab':
                await handleManualNavigation(message.action, sender?.tab?.id ?? null);
                sendResponse({
                    status: 'manual_nav_initiated',
                    action: message.action
                });
                break;
            default:
                sendResponse({
                    status: 'unknown_action'
                });
                break;
        }
    })();

    return true; // Keep true for potential async sendResponse
});

// --- Manual navigation (overlay ⏮ / ⏭) ---
// sourceTabId is the tab whose overlay button was clicked, i.e. the tab the user
// is looking at; it is the most reliable "current" position.
async function handleManualNavigation(action, sourceTabId = null) {
    // Share the rotation's in-flight guard so a click landing mid-rotation can't
    // advance two tabs at once.
    if (rotationInFlight) return;
    rotationInFlight = true;
    try {
        await performManualNavigation(action, sourceTabId);
    } finally {
        rotationInFlight = false;
    }
}

async function performManualNavigation(action, sourceTabId) {
    const validTabs = await getValidRotationTabs();
    if (validTabs.length === 0) {
        if (running) stopRotation();
        return;
    }
    // Navigation still works with a single tab, but rotation itself can't continue.
    if (validTabs.length < 2 && running) stopRotation();

    const count = validTabs.length;
    const currentIndex = await findCurrentRotationIndex(validTabs, sourceTabId);
    let newIndex;
    if (currentIndex === -1) {
        newIndex = action === 'goToPreviousTab' ? count - 1 : 0;
    } else if (action === 'goToPreviousTab') {
        newIndex = (currentIndex - 1 + count) % count;
    } else {
        newIndex = (currentIndex + 1) % count;
    }
    const target = validTabs[newIndex];

    if (running) {
        // Running or paused: the target becomes the rotation's current tab. When
        // paused it stays paused, frozen on the new tab's full duration.
        clearRotateTimer();
        cancelReload();
        sendOverlayMessageToActiveTab({ action: 'hideCountdown' });
        await activateTabAndScheduleNext(target, validTabs);
        return;
    }

    // Rotation stopped: just switch tabs.
    try {
        await chrome.tabs.update(target.id, { active: true });
    } catch (error) {
        console.warn(`[Background] Error activating tab ${target.id} during manual navigation: ${error?.message || error}`);
    }
}


// A reload wipes the page (and its overlay). When the tab the rotation is
// currently showing finishes loading, push the countdown state again so the
// re-created overlay isn't left blank — this matters for tabs with 'refresh'
// enabled, which are deliberately reloaded mid-rotation.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (changeInfo.status !== 'complete') return;
    await ensureStateLoaded(); // The event may have just woken the worker.
    if (!running || tabId !== currentRotationTabId) return;
    resendCountdownState();
});

// Stop when closing a tab leaves too few tabs to rotate. If the closed tab was
// the current one, the pending rotation timer still fires and rotateTabs() picks
// the next tab from a fresh list.
chrome.tabs.onRemoved.addListener(async () => {
    await ensureStateLoaded(); // The event may have just woken the worker.
    if (!running) return;
    const validTabs = await getValidRotationTabs();
    if (validTabs.length < 2) {
        console.log("[Background] Tab closed; fewer than 2 tabs in rotation. Stopping.");
        stopRotation();
    }
});


// Load settings at start, and also check if rotation should start automatically.
// Also rehydrate runtime state: this top-level code runs every time the MV3
// service worker is (re)started, so restoring running/paused keeps the icon and
// any in-flight rotation consistent after the worker was idled and killed.
ensureStateLoaded().then(() => {
    // Remove alarms left behind by older versions of this extension, which used
    // 'rotate'/'reload' alarms as the primary timer.
    chrome.alarms.clear('rotate');
    chrome.alarms.clear('reload');

    loadAllSettings(() => {
        updateIcon();
        if (running) {
            // The worker was restarted mid-rotation: re-arm the timers from the
            // persisted due-time instead of leaving the countdown stuck.
            restoreTimersAfterWake();
        } else if (startAtStartupEnabled) {
            setTimeout(startRotation, 1500);
        }
    });
});

// Listener specifically for browser startup
chrome.runtime.onStartup.addListener(() => {
    loadAllSettings(() => { // Reread settings on browser startup
        updateIcon();
        if (startAtStartupEnabled && !running) {
            setTimeout(startRotation, 500);
        }
    });
});


// Listen for clicks on the extension icon
chrome.action.onClicked.addListener(() => {
    // Rehydrate first so a freshly-woken worker toggles based on the real state.
    ensureStateLoaded().then(() => {
        if (running) {
            stopRotation();
        } else {
            startRotation();
        }
    });
});
