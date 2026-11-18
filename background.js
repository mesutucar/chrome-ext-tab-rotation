// background.js 

// Globale variabler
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
let currentNextTitle = 'Næste';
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
            currentNextTitle = persisted.currentNextTitle || 'Næste';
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
        // Only reload if the tab is still part of the rotation.
        const data = await chrome.storage.sync.get({ tabSettings: {} });
        const config = (data.tabSettings || {})[getHostKey(tabDetails.url)];
        if (config && config.include === true) {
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

        const validTabs = await getValidRotationTabs();
        const windowId = validTabs.length > 0 ? validTabs[0].windowId : undefined;

        const queryParams = { active: true };
        if (windowId !== undefined) {
            queryParams.windowId = windowId;
        }

        const tabs = await chrome.tabs.query(queryParams);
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
    // Intentionally simplified error handling for production
    try {
        // const tabs = await chrome.tabs.query({
        //     // currentWindow: true
        //     currentWindow: false // Consider all windows for rotation
        // });
        const tabs = await chrome.tabs.query({}); // Get all tabs across all windows
        const settingsData = await chrome.storage.sync.get({
            tabSettings: {}
        });
        const tabSettings = settingsData.tabSettings || {};

        console.log("[Background] tabs:", tabs);

        const validTabs = tabs.filter(tab => {
            // if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('about:')) {
            if (!tab.url || !tab.url.startsWith('https://')) {
                return false;
            }
            const config = tabSettings[getHostKey(tab.url)];
            if (config && config.include === true) {
                if (tab.url.indexOf("logs.ecospend.com") != -1 || tab.url.indexOf("os.ecospend.com") != -1) {
                    // ecospend logs: only dashboard pages are rotated
                    return tab.url.indexOf("_dashboards/app/dashboards") != -1;
                }
                if (tab.url.indexOf("grafana.apps.int.infra.ecospend.cloud") != -1) {
                    // ecospend grafana: only the PIS & AIS submissions dashboard is rotated
                    return tab.url.indexOf("/d/pis-ais-all-envs/pis-and-ais-submissions") != -1;
                }
                return true;
            }
            return false;
        });
        console.log("[Background] Valid tabs for rotation:", validTabs); // Log valid tabs for debugging
        return validTabs;
    } catch (error) {
        console.warn("[Background] Error when fetching valid tabs:", error); // Log warning instead of error for less noise
        return [];
    }
}


// Read global settings
function loadAllSettings(callback) {
    console.log("[Background] Loading all settings...");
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
    console.log("[Background] Updating icon...");
    let iconPath = "red.png"; // Default to red
    if (running) {
        iconPath = paused ? "yellow.png" : "green.png";
    }
    chrome.action.setIcon({
        path: iconPath
    }, () => {
        if (chrome.runtime.lastError) {
            // console.warn(`[Background] updateIcon Error: ${chrome.runtime.lastError.message}`); // Optional: for debugging
        }
    });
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
    console.log("[Background] Starting countdown:", nextTitle, duration);
    currentTabDuration = duration; // Store the duration for the current tab
    currentNextTitle = nextTitle || 'Næste'; // Remembered so a woken worker can resync
    countdownEndsAt = Date.now() + duration * 1000;
    persistRuntimeState();

    if (!overlayEnabled) {
        console.warn("[Background] Overlay is disabled. Countdown will not be shown.");
        sendOverlayMessageToActiveTab({
            action: 'hideCountdown'
        });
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
            nextTabTitle: currentNextTitle || 'Næste',
            isPaused: true
        };
    }
    return {
        action: 'updateCountdown',
        endsAt: countdownEndsAt,
        nextTabTitle: currentNextTitle || 'Næste',
        isPaused: false
    };
}

// Push the current countdown state to the active rotation tab (used when a tab
// finishes (re)loading and its freshly-created overlay has nothing to show yet).
function resendCountdownState() {
    if (!running || !overlayEnabled) return;
    sendOverlayMessageToActiveTab(buildCountdownMessage());
}

// Function to rotate between tabs - NOW USING getValidRotationTabs
async function rotateTabs() {
    console.log("[Background] Rotating tabs...");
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
        // console.log("[Background] Less than 2 valid tabs. Stopping rotation."); // For debugging
        stopRotation();
        return;
    }

    // Get the window ID of the first valid tab to ensure we query the correct window
    const targetWindowId = validTabs[0].windowId;

    // Use promises instead of callbacks for consistency
    let activeTabs;
    try {
        activeTabs = await chrome.tabs.query({
            active: true,
            windowId: targetWindowId
        });
    } catch (error) {
        console.warn("[Background] Error querying active tabs in rotateTabs:", error);
        if (running && !paused) {
            scheduleRotation(5); // Retry shortly
        }
        return;
    }

    console.warn("[Background] Active tabs:", activeTabs);

    let currentValidIndex = -1;
    if (activeTabs && activeTabs.length > 0 && activeTabs[0].url) {
        currentValidIndex = validTabs.findIndex(tab => tab.id === activeTabs[0].id);
    }

    console.warn("[Background] Current active tab index in validTabs:", currentValidIndex);

    let nextIndex;
    if (currentValidIndex === -1) { // If current tab is not in the list (e.g., new tab or first run)
        nextIndex = 0; // Start with the first valid tab
    } else {
        nextIndex = (currentValidIndex + 1) % validTabs.length;
    }

    const nextTab = validTabs[nextIndex];

    if (!nextTab) {
        // console.warn("[Background] Could not find next valid tab in rotateTabs. Stopping."); // For debugging
        stopRotation();
        return;
    }

    activateTabAndScheduleNext(nextTab, validTabs);
}

// Help function to activate a tab and plan next rotation/refresh
function activateTabAndScheduleNext(tabToActivate, allValidTabs) {
    console.log("[Background] Activating tab:", tabToActivate.title, tabToActivate);
    chrome.storage.sync.get({
        tabSettings: {}
    }, (storageData) => {
        if (chrome.runtime.lastError) {
            // console.warn(`[Background] Error getting tabSettings: ${chrome.runtime.lastError.message}`); // For debugging
            // Potentially try to reschedule with default duration if running
            if (running && !paused) {
                scheduleRotation(10);
            }
            return;
        }
        const tabSettings = storageData.tabSettings || {};
        const configCurrent = tabSettings[getHostKey(tabToActivate.url)];
        const displayDurationCurrent = configCurrent?.displayDuration ?? 10;

        chrome.tabs.update(tabToActivate.id, {
            active: true
        }, (activatedTab) => {
            if (chrome.runtime.lastError || !activatedTab) {
                // console.warn(`[Background] Error activating tab ${tabToActivate.id}: ${chrome.runtime.lastError?.message || 'Unknown error'}`); // For debugging
                if (running && !paused) {
                    scheduleRotation(10); // Attempt to reschedule
                }
                return;
            }

            // Drop any pending pre-emptive reload from the previous tab. Note we do
            // NOT clear the rotate timer separately: scheduleRotation() replaces it
            // atomically. (The old code called chrome.alarms.clear('rotate') without
            // awaiting it and then immediately re-created the alarm — the late clear
            // could delete the new alarm and stall rotation permanently.)
            cancelReload();
            currentRotationTabId = activatedTab.id;

            if (running && !paused) {
                scheduleRotation(displayDurationCurrent);
            }

            const currentIndexInAllValid = allValidTabs.findIndex(t => t.id === activatedTab.id);
            let nextUpTitle = "Næste";

            if (currentIndexInAllValid !== -1 && allValidTabs.length > 1) {
                const nextPotentialIndex = (currentIndexInAllValid + 1) % allValidTabs.length;
                const nextPotentialTab = allValidTabs[nextPotentialIndex];
                if (nextPotentialTab) {
                    nextUpTitle = nextPotentialTab.title || nextPotentialTab.url;
                    if (nextUpTitle.length > 30) {
                        nextUpTitle = nextUpTitle.substring(0, 27) + '...';
                    }

                    // Pre-emptive reload logic for the *next* tab
                    const configNext = tabSettings[getHostKey(nextPotentialTab.url)];
                    const refreshNextTab = configNext?.refresh ?? false;
                    if (refreshNextTab && displayDurationCurrent > 5 && running && !paused) { // Ensure current tab shows for a bit before reloading next
                        scheduleReload(nextPotentialTab.id, displayDurationCurrent - 3); // Reload 3s before switch
                    }
                }
            } else if (allValidTabs.length <= 1 && running) {
                // If only one tab is left in rotation, it won't rotate, so indicate it will loop or stop.
                nextUpTitle = activatedTab.title || activatedTab.url; // Points to itself or can be "Sidste faneblad"
                if (nextUpTitle.length > 30) nextUpTitle = nextUpTitle.substring(0, 27) + '...';
            }

            startCountdown(nextUpTitle, displayDurationCurrent);

            if (fullscreenEnabled) {
                chrome.windows.get(activatedTab.windowId, (win) => {
                    if (win && !chrome.runtime.lastError) {
                        chrome.windows.update(win.id, {
                            state: "fullscreen"
                        }).catch(err => {
                            /* console.warn('Fullscreen update error:', err) */ });
                    } else if (chrome.runtime.lastError) {
                        // console.warn(`[Background] Error getting window ${activatedTab.windowId}: ${chrome.runtime.lastError.message}`); // For debugging
                    }
                });
            }
        });
    });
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
    if (running) return;
    loadAllSettings(() => { // Ensure settings are fresh
        running = true;
        paused = false;
        stateLoaded = true;
        nextRotateAt = 0;
        cancelReload();
        persistRuntimeState();
        startKeepAlive();
        ensureWatchdog();
        updateIcon();
        // console.log("[Background] Starting rotation..."); // For debugging
        rotateTabs(); // Initial call to start the cycle
    });
}

// Stop rotation
function stopRotation() {
    console.log("[Background] Stopping rotation...");
    if (!running) return;
    // console.log("[Background] Stopping rotation..."); // For debugging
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
                await handleManualNavigation(message.action);
                // sendResponse can be tricky here if handleManualNavigation itself sends responses or takes long
                sendResponse({
                    status: 'manual_nav_initiated',
                    action: message.action
                });
                break;
            default:
                // console.warn("[Background] Received unknown message action:", message.action); // For debugging
                sendResponse({
                    status: 'unknown_action'
                });
                break;
        }
    })();

    return true; // Keep true for potential async sendResponse
});

// --- Function for manual navigation (async) ---
async function handleManualNavigation(action) {
    console.log("[Background] Manual navigation action:", action);
    const wasRunningAndNotPaused = running && !paused;

    if (wasRunningAndNotPaused) {
        // Clear existing rotation processes
        clearRotateTimer();
        cancelReload();
        // Immediately hide countdown on current tab before switch
        sendOverlayMessageToActiveTab({
            action: 'hideCountdown'
        });
    }

    const validTabs = await getValidRotationTabs();
    if (validTabs.length === 0) {
        // console.log("[Background] Manual Nav: No valid tabs to navigate to."); // For debugging
        if (wasRunningAndNotPaused) stopRotation(); // Stop if it was running with no tabs left
        return;
    }

    if (validTabs.length < 2 && wasRunningAndNotPaused) {
        // If rotation was active but now there's less than 2 tabs, stop it.
        // console.log("[Background] Manual Nav: Less than 2 valid tabs, stopping rotation."); // For debugging
        stopRotation();
    }
    // Navigation can still proceed if there's at least one tab, even if rotation stops.

    // Get the window ID of the first valid tab
    const targetWindowId = validTabs.length > 0 ? validTabs[0].windowId : undefined;

    let activeTabs = [];
    try {
        activeTabs = await chrome.tabs.query({
            active: true,
            windowId: targetWindowId
        });
    } catch (error) {
        console.warn("[Background] Error querying active tabs in handleManualNavigation:", error);
        activeTabs = [];
    }

    if (!activeTabs || activeTabs.length === 0) {
        // console.log("[Background] Manual Nav: No active tab found."); // For debugging
        if (wasRunningAndNotPaused && validTabs.length > 0) activateTabAndScheduleNext(validTabs[0], validTabs); // Try to start with first valid
        return;
    }

    const currentActiveTab = activeTabs[0];
    let currentValidIndex = validTabs.findIndex(tab => tab.id === currentActiveTab.id);

    if (currentValidIndex === -1 && validTabs.length > 0) {
        currentValidIndex = (action === 'goToPreviousTab') ? 0 : validTabs.length - 1;
    }

    let newIndex;
    if (validTabs.length === 1) {
        newIndex = 0;
    } else if (currentValidIndex === -1) {
        newIndex = (action === 'goToPreviousTab') ? validTabs.length - 1 : 0;
    } else {
        if (action === 'goToPreviousTab') {
            newIndex = (currentValidIndex - 1 + validTabs.length) % validTabs.length;
        } else { // goToNextTab
            newIndex = (currentValidIndex + 1) % validTabs.length;
        }
    }

    const newTabToActivate = validTabs[newIndex];
    if (!newTabToActivate) {
        // console.warn("[Background] Manual Nav: Could not determine new tab to activate."); // For debugging
        return;
    }

    const activatedTab = await new Promise((resolve, reject) => {
        chrome.tabs.update(newTabToActivate.id, {
            active: true
        }, (updatedTab) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else if (!updatedTab) {
                reject(new Error("Kunne ikke aktivere faneblad. Intet fanebladsobjekt returneret."));
            } else {
                resolve(updatedTab);
            }
        });
    }).catch(error => {
        console.warn(`[Background] Fejl ved aktivering af faneblad ${newTabToActivate.id} i manuel navigation: ${error.message}`);
        if (wasRunningAndNotPaused) {
            setTimeout(rotateTabs, 1000); // Try to recover by restarting rotation
        }
        return null;
    });

    if (!activatedTab) return;

    if (wasRunningAndNotPaused) {
        const currentValidTabs = await getValidRotationTabs(); // Re-fetch, list might have changed
        const newlyActivatedTabInList = currentValidTabs.find(t => t.id === newTabToActivate.id);

        if (newlyActivatedTabInList) {
            // console.log(`[Background] Manual Nav: Activating tab ${newlyActivatedTabInList.id} and scheduling next.`); // For debugging
            activateTabAndScheduleNext(newlyActivatedTabInList, currentValidTabs);
        } else {
            // console.warn("[Background] Manual Nav: Newly activated tab not found in valid list. Restarting rotation."); // For debugging
            rotateTabs();
        }
    }
}


// A reload wipes the page (and its overlay). When the tab the rotation is
// currently showing finishes loading, push the countdown state again so the
// re-created overlay isn't left blank — this matters for tabs with 'refresh'
// enabled, which are deliberately reloaded mid-rotation.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== 'complete') return;
    if (!running || tabId !== currentRotationTabId) return;
    resendCountdownState();
});

// Listen for removal from tablist
chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
    if (running) { // Only react if rotation is active
        const validTabs = await getValidRotationTabs();
        if (validTabs.length < 2) {
            // console.log("[Background] Tab removed, less than 2 valid tabs remaining. Stopping rotation."); // For debugging
            stopRotation();
        }
        // No need to immediately advance if active tab is removed;
        // next alarm for 'rotate' will call rotateTabs(), which gets fresh list of valid tabs
        // and determines the correct next tab.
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
            // console.log("[Background] Initial load: Start at startup enabled. Starting rotation with delay..."); // For debugging
            setTimeout(startRotation, 1500);
        }
    });
});

// Listener specifically for browser startup
chrome.runtime.onStartup.addListener(() => {
    // console.log("[Background] Browser startup detected."); // For debugging
    loadAllSettings(() => { // Reread settings on browser startup
        updateIcon();
        if (startAtStartupEnabled && !running) {
            // console.log("[Background] onStartup: Start at startup enabled. Starting rotation with shorter delay..."); // For debugging
            setTimeout(startRotation, 500);
        } else {
            // console.log("[Background] onStartup: Start at startup disabled or already running."); // For debugging
        }
    });
});


// Listen for clicks on the extension icon
chrome.action.onClicked.addListener(() => {
    // Rehydrate first so a freshly-woken worker toggles based on the real state.
    ensureStateLoaded().then(() => {
        if (running) {
            // console.log("[Background] Icon clicked: Stopping rotation."); // For debugging
            stopRotation();
        } else {
            // console.log("[Background] Icon clicked: Starting rotation."); // For debugging
            startRotation();
        }
    });
});
