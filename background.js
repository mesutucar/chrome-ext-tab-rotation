// background.js 

// Globale variabler
let fullscreenEnabled = false;
let overlayEnabled = true;
let startAtStartupEnabled = false;
let running = false;
let paused = false;
let pendingReloadTabId = null;
let countdownInterval = null;
let currentTabDuration = 10;

// Tracks whether the persisted running/paused state has been rehydrated after
// a service-worker restart. MV3 service workers are terminated when idle, which
// wipes the in-memory globals above; we restore them from chrome.storage.session.
let stateLoaded = false;
const RUNTIME_STATE_KEY = 'runtimeState';

// --- Helper: extract the hostname key used for per-tab settings ---
// Per-tab settings are stored (in options.js) keyed by hostname, e.g. "example.com".
// Every lookup must use the same key or configuration silently defaults.
function getHostKey(url) {
    if (!url) return undefined;
    return url.split("/")[2];
}

// --- Persist/restore runtime state so rotation survives service-worker restarts ---
async function persistRuntimeState() {
    try {
        await chrome.storage.session.set({ [RUNTIME_STATE_KEY]: { running, paused } });
    } catch (error) {
        console.warn(`[Background] Failed to persist runtime state: ${error?.message || error}`);
    }
}

async function ensureStateLoaded() {
    if (stateLoaded) return;
    try {
        const data = await chrome.storage.session.get({
            [RUNTIME_STATE_KEY]: { running: false, paused: false }
        });
        const persisted = data[RUNTIME_STATE_KEY] || { running: false, paused: false };
        running = !!persisted.running;
        paused = !!persisted.paused;
    } catch (error) {
        console.warn(`[Background] Failed to load runtime state: ${error?.message || error}`);
    }
    stateLoaded = true;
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
        // Try to get valid tabs first to determine the correct window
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
                if (tab.url.indexOf("logs.ecospend.com") == -1 && tab.url.indexOf("os.ecospend.com") == -1) {
                    return true;
                }
                else if (tab.url.indexOf("_dashboards/app/dashboards") != -1) { // this is ecospend dashboard url and it is dashboard
                    return true;
                }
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

// Start count-down in overlay
function startCountdown(nextTitle, duration) {
    console.log("[Background] Starting countdown:", nextTitle, duration);
    if (!overlayEnabled) {
        console.warn("[Background] Overlay is disabled. Countdown will not be shown.");
        if (countdownInterval) clearInterval(countdownInterval);
        countdownInterval = null;
        sendOverlayMessageToActiveTab({
            action: 'hideCountdown'
        });
        return;
    }

    if (countdownInterval) clearInterval(countdownInterval);

    let remainingTime = duration;
    currentTabDuration = duration; // Store the duration for the current tab

    function sendUpdate() {
        const message = {
            action: 'updateCountdown',
            timeRemaining: remainingTime,
            nextTabTitle: nextTitle || 'Næste Faneblad',
            isPaused: paused
        };
        sendOverlayMessageToActiveTab(message);
    }

    sendUpdate(); // Send initial update immediately

    countdownInterval = setInterval(() => {
        if (!paused) {
            remainingTime--;
        }
        sendUpdate();

        if (remainingTime <= 0 && !paused) {
            clearInterval(countdownInterval);
            countdownInterval = null;
            // Hiding countdown is now primarily handled by new tab activation or stopRotation
        }
    }, 1000);
}

// Function to rotate between tabs - NOW USING getValidRotationTabs
async function rotateTabs() {
    console.log("[Background] Rotating tabs...");
    if (paused || !running) return;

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
            chrome.alarms.create('rotate', { delayInMinutes: 0.1 }); // Retry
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
                chrome.alarms.create('rotate', {
                    when: Date.now() + 10 * 1000
                });
            }
            return;
        }
        const tabSettings = storageData.tabSettings || {};
        const configCurrent = tabSettings[getHostKey(tabToActivate.url)];
        const displayDurationCurrent = configCurrent?.displayDuration ?? 10;

        // Hide countdown on previous tab before switching (if interval exists)
        if (countdownInterval) {
            // No need to query, background script doesn't know which tab *had* the overlay.
            // overlay.js on the *new* tab will handle showing its own countdown.
            // And stopRotation or a new startCountdown will clear old interval.
        }

        chrome.tabs.update(tabToActivate.id, {
            active: true
        }, (activatedTab) => {
            if (chrome.runtime.lastError || !activatedTab) {
                // console.warn(`[Background] Error activating tab ${tabToActivate.id}: ${chrome.runtime.lastError?.message || 'Unknown error'}`); // For debugging
                if (running && !paused) {
                    chrome.alarms.create('rotate', {
                        when: Date.now() + 10 * 1000
                    }); // Attempt to reschedule
                }
                return;
            }

            // Clear any previous alarms before setting new ones to be safe
            chrome.alarms.clear('rotate');
            chrome.alarms.clear('reload');
            pendingReloadTabId = null; // Ensure it's reset

            if (running && !paused) {
                chrome.alarms.create('rotate', {
                    when: Date.now() + displayDurationCurrent * 1000
                });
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
                        pendingReloadTabId = nextPotentialTab.id;
                        chrome.alarms.create('reload', {
                            when: Date.now() + (displayDurationCurrent - 3) * 1000
                        }); // Reload 3s before switch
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


// Listen for alarms
chrome.alarms.onAlarm.addListener((alarm) => {
    // The service worker may have been terminated since the alarm was scheduled,
    // which resets the in-memory `running`/`paused` globals. Rehydrate them from
    // session storage before deciding whether to act, otherwise a woken worker
    // would incorrectly treat an active rotation as stopped and bail out here.
    (async () => {
        await ensureStateLoaded();
        if (!running) return; // Ignore alarms if not running

        if (alarm.name === 'reload') {
            if (pendingReloadTabId && !paused) { // Only reload if not paused
                chrome.tabs.get(pendingReloadTabId, (tabDetails) => {
                    if (chrome.runtime.lastError || !tabDetails) {
                        // console.warn(`[Background] Reload: Tab ${pendingReloadTabId} not found or error: ${chrome.runtime.lastError?.message}`); // For debugging
                        pendingReloadTabId = null;
                        return;
                    }
                    // Check if tab is still part of rotation (included)
                    chrome.storage.sync.get({
                        tabSettings: {}
                    }, (data) => {
                        const tabSettings = data.tabSettings || {};
                        const config = tabSettings[getHostKey(tabDetails.url)];
                        if (config && config.include === true) {
                            chrome.tabs.reload(pendingReloadTabId).catch(err => {
                                /* console.warn('Tab reload error:', err) */ });
                        }
                        pendingReloadTabId = null; // Clear after attempting reload
                    });
                });
            } else {
                pendingReloadTabId = null; // Clear if paused or ID was already null
            }
        } else if (alarm.name === 'rotate') {
            // pendingReloadTabId should have been cleared by the reload alarm handler or by new tab activation.
            // However, as a safeguard:
            pendingReloadTabId = null;
            if (!paused) {
                rotateTabs();
            }
        }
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
        persistRuntimeState();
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
    persistRuntimeState();
    chrome.alarms.clearAll(() => {}); // Clear all alarms set by this extension
    pendingReloadTabId = null;

    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }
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
        persistRuntimeState();
        // console.log("[Background] Pausing rotation..."); // For debugging
        // Clear specific alarms related to rotation and reload
        chrome.alarms.clear('rotate');
        chrome.alarms.clear('reload');
        pendingReloadTabId = null; // No pending reload when paused

        // Update countdown display to show paused state
        if (countdownInterval && overlayEnabled) {
            (async () => {
                try {
                    const validTabs = await getValidRotationTabs();
                    if (validTabs.length === 0) return;

                    const tabs = await chrome.tabs.query({
                        active: true,
                        windowId: validTabs[0].windowId
                    });

                    if (tabs.length > 0 && tabs[0]?.id) {
                        const activeTab = tabs[0];
                        const storageData = await chrome.storage.sync.get({ tabSettings: {} });
                        const tabSettings = storageData.tabSettings || {};
                        const config = tabSettings[getHostKey(activeTab.url)];
                        const duration = config?.displayDuration ?? currentTabDuration;

                        let nextTitle = "Næste";
                        if (validTabs.length > 1) {
                            const currentIndex = validTabs.findIndex(t => t.id === activeTab.id);
                            if (currentIndex !== -1) {
                                const nextIndex = (currentIndex + 1) % validTabs.length;
                                const nextTab = validTabs[nextIndex];
                                nextTitle = nextTab ? (nextTab.title || nextTab.url) : "Næste";
                                if (nextTitle.length > 30) nextTitle = nextTitle.substring(0, 27) + '...';
                            }
                        } else {
                            nextTitle = activeTab.title || activeTab.url;
                            if (nextTitle.length > 30) nextTitle = nextTitle.substring(0, 27) + '...';
                        }
                        // The existing countdownInterval will pick up the 'paused' state in its sendUpdate call
                    }
                } catch (error) {
                    console.warn("[Background] Error updating countdown in pauseRotation:", error);
                }
            })();
        }
        updateIcon();
    }
}

// Resume rotation
function resumeRotation() {
    console.log("[Background] Resuming rotation...");
    if (running && paused) {
        paused = false;
        persistRuntimeState();
        // console.log("[Background] Resuming rotation..."); // For debugging
        updateIcon();
        // Reactivate the current tab and schedule a fresh cycle for it, so resuming
        // continues on the current tab rather than immediately jumping to the next.
        (async () => {
            try {
                const validTabs = await getValidRotationTabs();
                if (validTabs.length === 0) {
                    rotateTabs();
                    return;
                }

                const activeTabs = await chrome.tabs.query({
                    active: true,
                    windowId: validTabs[0].windowId
                });

                const currentActiveTab = activeTabs[0];
                const tabToResume = currentActiveTab
                    ? validTabs.find(t => t.id === currentActiveTab.id)
                    : undefined;
                console.warn("[Background] resumeRotation...", tabToResume);

                if (tabToResume) {
                    // Re-arm the alarm + countdown for the current tab (full duration).
                    activateTabAndScheduleNext(tabToResume, validTabs);
                } else {
                    // Current tab is no longer part of rotation; advance normally.
                    rotateTabs();
                }
            } catch (error) {
                console.warn("[Background] Error in resumeRotation:", error);
                rotateTabs();
            }
        })();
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
                    if (running && !paused) {
                        (async () => {
                            try {
                                const validTabs = await getValidRotationTabs();
                                if (validTabs.length === 0) return;

                                const tabs = await chrome.tabs.query({
                                    active: true,
                                    windowId: validTabs[0].windowId
                                });

                                if (tabs.length > 0) {
                                    const activeTab = tabs[0];
                                    const tabToUpdate = validTabs.find(t => t.id === activeTab.id);
                                    if (tabToUpdate) {
                                        if (!overlayEnabled && countdownInterval) {
                                            clearInterval(countdownInterval);
                                            countdownInterval = null;
                                            sendOverlayMessage(activeTab.id, {
                                                action: 'hideCountdown'
                                            });
                                        } else if (overlayEnabled && running && !paused) {
                                            const storageData = await chrome.storage.sync.get({ tabSettings: {} });
                                            const config = storageData.tabSettings[getHostKey(activeTab.url)];
                                            const duration = config?.displayDuration ?? currentTabDuration;
                                            const nextTitle = '';
                                            startCountdown(nextTitle, duration);
                                        }
                                    }
                                }
                            } catch (error) {
                                console.warn("[Background] Error updating settings overlay:", error);
                            }
                        })();
                    }
                    sendResponse({
                        status: 'settingsUpdated'
                    });
                });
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
        chrome.alarms.clear('rotate');
        chrome.alarms.clear('reload');
        pendingReloadTabId = null;
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
            // Immediately hide countdown on current tab before switch
            sendOverlayMessageToActiveTab({
                action: 'hideCountdown'
            });
        }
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
    loadAllSettings(() => {
        updateIcon();
        // Only auto-start if we're genuinely not already running (guards against
        // re-triggering a fresh rotation every time the worker wakes mid-session).
        if (startAtStartupEnabled && !running) {
            // console.log("[Background] Initial load: Start at startup enabled. Starting rotation with delay..."); // For debugging
            setTimeout(startRotation, 1500);
        } else {
            // console.log("[Background] Initial load: Start at startup disabled or rotation already running."); // For debugging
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
