// overlay.js
//
// IMPORTANT: everything in this file lives inside one IIFE.
//
// This script can be injected into the same page more than once:
//   1. by the manifest `content_scripts` entry (matches https://*/*), and
//   2. by background.js's chrome.scripting.executeScript() fallback, used when a
//      message send reports "Receiving end does not exist" — which happens for
//      tabs that were already open before the extension loaded, and for tabs
//      whose previous content script was orphaned by an extension reload/update.
//
// Top-level `let`/`const` would make that second injection a *compile-time*
// SyntaxError ("Identifier 'countdownOverlay' has already been declared"), which
// kills the whole script before a single line runs. The tab is then left with no
// working overlay until the page is manually reloaded. Keeping all declarations
// function-scoped makes re-injection harmless.
(() => {
    'use strict';

    const INSTANCE_KEY = '__tabRotationOverlay';

    // If an earlier instance is still attached to this page (typically orphaned by
    // an extension reload — its chrome.* context is dead, so it no longer receives
    // messages), dispose of it before installing this one.
    const previous = window[INSTANCE_KEY];
    if (previous && typeof previous.teardown === 'function') {
        try {
            previous.teardown();
        } catch (error) {
            /* The old context may already be invalidated; nothing to salvage. */
        }
    }

    // Then remove any overlay node still in the DOM, whoever put it there.
    //
    // This is deliberately unconditional, because orphans from versions that
    // predate the teardown hook cannot be shut down: an old instance keeps its own
    // interval running and keeps writing into whatever node it captured. If we
    // adopted that node we would share it with the orphan and the display would
    // flicker between our value and its stale one (typically "0s"). Detaching it
    // sends the orphan's writes to a node that is no longer on the page.
    document.querySelectorAll('#countdown-overlay').forEach(node => node.remove());

    // References to elements
    let countdownOverlay = null;
    let prevArrow = null;
    let nextArrow = null;
    let countdownText = null;
    let pauseResumeButton = null;

    // Countdown state.
    //
    // The background sends an absolute DEADLINE (`endsAt`) once per tab, and we
    // derive the displayed seconds from the clock. The deadline is the single
    // source of truth: nothing here decrements a counter, so the display cannot
    // drift against the background's rotation timer. (An earlier version had both
    // sides counting down independently, which made the number race to 0 while
    // rotation itself stayed correct.)
    //
    // Deriving from the clock also means the display stays accurate while the MV3
    // service worker is asleep and sending nothing at all.
    let endsAt = 0;          // absolute ms timestamp, 0 when unknown
    let frozenSeconds = null; // set while paused; overrides the deadline
    let localTitle = '';
    let localPaused = false;
    let localTicker = null;
    let hideTimer = null;

    function remainingSeconds() {
        if (localPaused) return Math.max(0, frozenSeconds ?? 0);
        if (!endsAt) return 0;
        return Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    }

    function renderCountdown() {
        if (!countdownText) return;
        const title = localTitle || 'Next Tab';
        countdownText.textContent = `Next: ${title} - ${remainingSeconds()}s`;
    }

    // Repaint a few times a second so the number turns over promptly; the value
    // always comes from the deadline, so extra ticks cannot skew it.
    function startLocalTicker() {
        if (localTicker) return;
        localTicker = setInterval(renderCountdown, 250);
    }

    function stopLocalTicker() {
        if (localTicker) {
            clearInterval(localTicker);
            localTicker = null;
        }
    }

    // Help function for styling of buttons/arrows
    function styleArrowButton(element) {
        element.style.cursor = 'pointer';
        element.style.fontSize = '18px';
        element.style.color = 'white';
        element.style.userSelect = 'none';
        element.style.pointerEvents = 'auto';
        element.style.padding = '0 5px';
    }

    // Event Handlers
    function handlePrevClick(e) {
        e.stopPropagation();
        sendToBackground({ action: 'goToPreviousTab' });
    }

    function handleNextClick(e) {
        e.stopPropagation();
        sendToBackground({ action: 'goToNextTab' });
    }

    function handlePauseResumeClick(e) {
        e.stopPropagation();
        const isCurrentlyPaused = pauseResumeButton.textContent === '▶';
        sendToBackground({ action: isCurrentlyPaused ? 'resume' : 'pause' });
    }

    // Sending from an orphaned content script throws "Extension context
    // invalidated"; swallow it so a dead instance can't spam the page console.
    function sendToBackground(message) {
        try {
            chrome.runtime.sendMessage(message);
        } catch (error) {
            console.warn(`[Overlay] Could not reach background: ${error?.message || error}`);
        }
    }

    // Function to create overlay, if it is not existing.
    //
    // Note this checks OUR OWN node reference rather than looking the id up in the
    // document. Adopting whatever node happens to carry the id is what let an
    // orphaned instance share (and corrupt) our display.
    function ensureOverlayExists() {
        if (countdownOverlay && countdownOverlay.isConnected) return true;

        // Injection can land before <body> exists; retry on the next message/tick
        // instead of throwing on appendChild(null).
        if (!document.body) return false;

        // Drop anything stale still carrying our id before building a fresh node.
        document.querySelectorAll('#countdown-overlay').forEach(node => node.remove());

        // Create overlay element
        countdownOverlay = document.createElement('div');
        countdownOverlay.id = 'countdown-overlay';
        // Styling
        countdownOverlay.style.position = 'fixed';
        countdownOverlay.style.bottom = '50px';
        countdownOverlay.style.left = '50%';
        countdownOverlay.style.transform = 'translateX(-50%)';
        countdownOverlay.style.padding = '5px 10px';
        countdownOverlay.style.backgroundColor = 'rgba(0, 0, 0, 0.7)';
        countdownOverlay.style.borderRadius = '15px';
        countdownOverlay.style.color = 'white';
        countdownOverlay.style.fontSize = '14px';
        countdownOverlay.style.fontFamily = 'Arial, sans-serif';
        countdownOverlay.style.zIndex = '9999';
        countdownOverlay.style.visibility = 'hidden';
        countdownOverlay.style.display = 'flex';
        countdownOverlay.style.alignItems = 'center';
        countdownOverlay.style.gap = '12px';
        countdownOverlay.style.transition = 'opacity 0.3s ease-in-out';
        countdownOverlay.style.opacity = '0';

        // Create Previous Arrow
        prevArrow = document.createElement('div');
        prevArrow.id = 'prev-arrow';
        prevArrow.textContent = '⏮';
        prevArrow.title = 'Previous tab';
        styleArrowButton(prevArrow);

        // Create Pause/Start button
        pauseResumeButton = document.createElement('div');
        pauseResumeButton.id = 'pause-resume-button';
        pauseResumeButton.textContent = '⏸'; // Start with pause-icon
        pauseResumeButton.title = 'Pause/Start rotation';
        styleArrowButton(pauseResumeButton);

        // Create Countdown text
        countdownText = document.createElement('div');
        countdownText.id = 'countdown-text';
        countdownText.style.pointerEvents = 'none';
        countdownText.style.minWidth = '150px';
        countdownText.style.textAlign = 'center';

        // Create Next Arrow
        nextArrow = document.createElement('div');
        nextArrow.id = 'next-arrow';
        nextArrow.textContent = '⏭';
        nextArrow.title = 'Next tab';
        styleArrowButton(nextArrow);

        // Add event listeners
        prevArrow.addEventListener('click', handlePrevClick);
        nextArrow.addEventListener('click', handleNextClick);
        pauseResumeButton.addEventListener('click', handlePauseResumeClick);

        // Add elements to overlay
        countdownOverlay.appendChild(prevArrow);
        countdownOverlay.appendChild(pauseResumeButton);
        countdownOverlay.appendChild(countdownText);
        countdownOverlay.appendChild(nextArrow);

        // Add overlay to body
        document.body.appendChild(countdownOverlay);
        return true;
    }

    // Listen for messages from background.js
    function handleMessage(message) {
        if (!ensureOverlayExists()) return; // <body> not ready yet
        if (!countdownOverlay || !countdownText || !pauseResumeButton) {
            console.error("[Overlay] Necessary overlay elements not found.");
            return;
        }

        if (message.action === 'updateCountdown') {
            // Adopt the authoritative state from the background.
            localTitle = message.nextTabTitle || 'Next Tab';
            localPaused = !!message.isPaused;

            if (localPaused) {
                frozenSeconds = typeof message.pausedSeconds === 'number'
                    ? message.pausedSeconds
                    : remainingSeconds();
                pauseResumeButton.textContent = '▶';
                pauseResumeButton.title = 'Resume rotation';
                stopLocalTicker(); // Nothing to animate while frozen.
            } else {
                if (typeof message.endsAt === 'number') endsAt = message.endsAt;
                frozenSeconds = null;
                pauseResumeButton.textContent = '⏸';
                pauseResumeButton.title = 'Pause rotation';
                startLocalTicker();
            }

            renderCountdown();

            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            countdownOverlay.style.visibility = 'visible';
            countdownOverlay.style.opacity = '1';
        } else if (message.action === 'hideCountdown') {
            stopLocalTicker();
            endsAt = 0;
            frozenSeconds = null;
            countdownOverlay.style.opacity = '0';
            if (hideTimer) clearTimeout(hideTimer);
            hideTimer = setTimeout(() => {
                hideTimer = null;
                if (countdownOverlay && countdownOverlay.style.opacity === '0') {
                    countdownOverlay.style.visibility = 'hidden';
                }
            }, 300);
        }
    }

    // Guarded because an injection can race an extension reload, in which case
    // chrome.runtime is already gone and an unguarded access throws uncaught.
    try {
        chrome.runtime.onMessage.addListener(handleMessage);
    } catch (error) {
        console.warn(`[Overlay] Could not subscribe to messages: ${error?.message || error}`);
    }

    // Expose a teardown hook so a later injection can cleanly replace this
    // instance instead of leaving two sets of timers and listeners behind.
    window[INSTANCE_KEY] = {
        teardown() {
            stopLocalTicker();
            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            try {
                chrome.runtime.onMessage.removeListener(handleMessage);
            } catch (error) {
                /* Context already invalidated — the listener is dead anyway. */
            }
            if (countdownOverlay) countdownOverlay.remove();
            countdownOverlay = null;
            prevArrow = null;
            nextArrow = null;
            countdownText = null;
            pauseResumeButton = null;
        }
    };

    // Create the overlay up front when possible; if <body> isn't ready yet the
    // first incoming message will create it.
    ensureOverlayExists();

    // The background only pushes countdown state when it activates a tab, so a
    // page that just loaded (or reloaded, e.g. a 'refresh'-enabled tab) would sit
    // blank until the next switch. Ask for the current state instead. The
    // background answers only if this tab is the one being rotated to.
    sendToBackground({ action: 'requestCountdownState' });
})();
