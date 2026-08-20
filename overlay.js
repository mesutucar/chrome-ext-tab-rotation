// overlay.js (Cleaned - Logs Removed)

// Global references to elements
let countdownOverlay = null;
let prevArrow = null;
let nextArrow = null;
let countdownText = null;
let pauseResumeButton = null;

// Local countdown state. The background service worker (MV3) can be terminated
// while idle, which stops the per-second updates it sends. To keep the visible
// countdown moving, the overlay runs its own local ticker: each incoming
// updateCountdown message resyncs these values, and the local ticker fills the
// gaps in between (so the number never appears frozen).
let localRemaining = 0;
let localTitle = '';
let localPaused = false;
let localTicker = null;

function renderCountdown() {
    if (!countdownText) return;
    const title = localTitle || 'Next Tab';
    countdownText.textContent = `Next: ${title} - ${Math.max(0, localRemaining)}s`;
}

function startLocalTicker() {
    if (localTicker) clearInterval(localTicker);
    localTicker = setInterval(() => {
        if (!localPaused && localRemaining > 0) {
            localRemaining--;
        }
        renderCountdown();
    }, 1000);
}

function stopLocalTicker() {
    if (localTicker) {
        clearInterval(localTicker);
        localTicker = null;
    }
}

// Function to create overlay, if it is not existing
function ensureOverlayExists() {
    console.log("[Overlay] Ensuring overlay exists...");
    if (document.getElementById('countdown-overlay')) {
        // Update references if overlay already exist
        countdownOverlay = document.getElementById('countdown-overlay');
        prevArrow = document.getElementById('prev-arrow');
        nextArrow = document.getElementById('next-arrow');
        countdownText = document.getElementById('countdown-text');
        pauseResumeButton = document.getElementById('pause-resume-button');
        return;
    }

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
    chrome.runtime.sendMessage({
        action: 'goToPreviousTab'
    });
}

function handleNextClick(e) {
    e.stopPropagation();
    chrome.runtime.sendMessage({
        action: 'goToNextTab'
    });
}

function handlePauseResumeClick(e) {
    e.stopPropagation();
    const isCurrentlyPaused = pauseResumeButton.textContent === '▶';
    if (isCurrentlyPaused) {
        chrome.runtime.sendMessage({
            action: 'resume'
        });
    } else {
        chrome.runtime.sendMessage({
            action: 'pause'
        });
    }
}


// Listen for messages from background.js
chrome.runtime.onMessage.addListener((message) => {
    ensureOverlayExists();
    if (!countdownOverlay || !countdownText || !pauseResumeButton) {
        console.error("[Overlay] Necessary overlay elements not found."); // Removed log
        return;
    }

    // Message received log removed

    if (message.action === 'updateCountdown') {
        // Resync local state to the authoritative value from the background.
        localTitle = message.nextTabTitle || 'Next Tab';
        localRemaining = typeof message.timeRemaining === 'number' ? message.timeRemaining : localRemaining;
        localPaused = !!message.isPaused;

        if (localPaused) {
            pauseResumeButton.textContent = '▶';
            pauseResumeButton.title = 'Resume rotation';
        } else {
            pauseResumeButton.textContent = '⏸';
            pauseResumeButton.title = 'Pause rotation';
        }

        renderCountdown();
        startLocalTicker(); // Keep counting even if the background stops sending.

        countdownOverlay.style.visibility = 'visible';
        countdownOverlay.style.opacity = '1';
        console.log("[Overlay] Countdown updated.");
    } else if (message.action === 'hideCountdown') {
        stopLocalTicker();
        countdownOverlay.style.opacity = '0';
        setTimeout(() => {
            if (countdownOverlay.style.opacity === '0') {
                countdownOverlay.style.visibility = 'hidden';
            }
        }, 300);
        console.log("[Overlay] Countdown hidden.");
    }
});

// Call function to ensure overlay is existing at script start
ensureOverlayExists();