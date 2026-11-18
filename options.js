// Per-tab settings are stored keyed by host (e.g. "example.com"). This must
// match getHostKey() in background.js, or configuration silently defaults.
function getHostKey(url) {
    return url.split("/")[2];
}

document.addEventListener('DOMContentLoaded', () => {
    // Load global settings
    chrome.storage.sync.get({
        fullscreenEnabled: false,
        overlayEnabled: true,
        startAtStartupEnabled: false
    }, (data) => {
        document.getElementById('fullscreenEnabled').checked = data.fullscreenEnabled;
        document.getElementById('overlayEnabled').checked = data.overlayEnabled;
        document.getElementById('startAtStartupEnabled').checked = data.startAtStartupEnabled;
    });
    loadTabList();
});

document.getElementById('saveGlobalSettings').addEventListener('click', () => {
    const fullscreenEnabled = document.getElementById('fullscreenEnabled').checked;
    const overlayEnabled = document.getElementById('overlayEnabled').checked;
    const startAtStartupEnabled = document.getElementById('startAtStartupEnabled').checked;

    chrome.storage.sync.set({
        fullscreenEnabled,
        overlayEnabled,
        startAtStartupEnabled
    }, () => {
        alert('Global settings saved!');
        // Tell the background script to re-read all settings.
        chrome.runtime.sendMessage({ action: 'updateSettings' });
    });
});

// One row per host. Settings are per host, so one row per tab would let two rows
// for the same host contradict each other, with the last one silently winning.
//
// Hosts that are saved as included but have no open tab are listed too, so they
// can still be edited or removed from the rotation.
function loadTabList() {
    chrome.tabs.query({}, (tabs) => {
        chrome.storage.sync.get({ tabSettings: {} }, (data) => {
            const storedSettings = data.tabSettings || {};

            const hosts = new Map(); // host -> titles of its open tabs
            tabs.forEach(tab => {
                // Only https pages take part in the rotation.
                if (!tab.url || !tab.url.startsWith('https://')) return;
                const host = getHostKey(tab.url);
                if (!hosts.has(host)) hosts.set(host, []);
                hosts.get(host).push(tab.title || tab.url);
            });
            Object.keys(storedSettings).forEach(host => {
                if (!hosts.has(host) && storedSettings[host]?.include === true) {
                    hosts.set(host, []);
                }
            });

            const tbody = document.querySelector('#tabSettingsTable tbody');
            tbody.innerHTML = ''; // Remove existing rows
            hosts.forEach((titles, host) => {
                tbody.appendChild(buildRow(host, titles, storedSettings[host]));
            });
        });
    });
}

function buildRow(host, titles, settings) {
    const tr = document.createElement('tr');
    tr.dataset.host = host;

    const titleTd = document.createElement('td');
    if (titles.length === 0) {
        titleTd.textContent = '(no open tab)';
        titleTd.style.fontStyle = 'italic';
    } else {
        titleTd.textContent = titles.length > 1
            ? `${titles[0]} (+${titles.length - 1} more)`
            : titles[0];
        titleTd.title = titles.join('\n');
    }

    const hostTd = document.createElement('td');
    hostTd.textContent = host.length > 50 ? host.substring(0, 47) + '...' : host;
    hostTd.title = host;

    const refreshTd = document.createElement('td');
    const refreshCheckbox = document.createElement('input');
    refreshCheckbox.type = 'checkbox';
    refreshCheckbox.className = 'refreshCheckbox';
    refreshCheckbox.checked = settings?.refresh ?? false;
    refreshTd.appendChild(refreshCheckbox);

    const durationTd = document.createElement('td');
    const durationInput = document.createElement('input');
    durationInput.type = 'number';
    durationInput.min = '1';
    durationInput.className = 'displayDurationInput';
    durationInput.value = settings?.displayDuration ?? 10;
    durationTd.appendChild(durationInput);

    const includeTd = document.createElement('td');
    const includeCheckbox = document.createElement('input');
    includeCheckbox.type = 'checkbox';
    includeCheckbox.className = 'includeCheckbox';
    includeCheckbox.checked = settings?.include ?? false;
    includeTd.appendChild(includeCheckbox);

    tr.append(titleTd, hostTd, refreshTd, durationTd, includeTd);
    return tr;
}

document.getElementById('refreshTabList').addEventListener('click', loadTabList);

document.getElementById('saveTabSettings').addEventListener('click', () => {
    // Merge into the stored settings rather than replacing them: the table only
    // shows hosts with an open tab, and saving must not wipe the rest.
    chrome.storage.sync.get({ tabSettings: {} }, (data) => {
        const tabSettings = data.tabSettings || {};

        document.querySelectorAll('#tabSettingsTable tbody tr').forEach(row => {
            const host = row.dataset.host;
            if (!host) return;

            let displayDuration = parseInt(row.querySelector('.displayDurationInput').value, 10);
            if (isNaN(displayDuration) || displayDuration < 1) {
                displayDuration = 10;
            }

            tabSettings[host] = {
                refresh: row.querySelector('.refreshCheckbox').checked,
                displayDuration,
                include: row.querySelector('.includeCheckbox').checked
            };
        });

        chrome.storage.sync.set({ tabSettings }, () => {
            if (chrome.runtime.lastError) {
                alert(`Saving failed: ${chrome.runtime.lastError.message}`);
                return;
            }
            alert('Per-tab settings saved!');
        });
    });
});
