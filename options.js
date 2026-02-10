document.addEventListener('DOMContentLoaded', () => {
    // Indlæs globale indstillinger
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

    // Save global configurations
    chrome.storage.sync.set({
        fullscreenEnabled,
        overlayEnabled,
        startAtStartupEnabled
    }, () => {
        alert('Globale configurations saved!');
        //Send alert  for background script to read ALL settings
        chrome.runtime.sendMessage({
            action: 'updateSettings'
        });
    });
});

function loadTabList() {
    chrome.tabs.query({}, (tabs) => {
        const tbody = document.querySelector('#tabSettingsTable tbody');
        tbody.innerHTML = ''; // Remove existing rows
        chrome.storage.sync.get({
            tabSettings: {}
        }, (data) => {
            const storedSettings = data.tabSettings || {};
            tabs.forEach(tab => {
                // Skip internal Chrome pages.
                // if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('about:')) {
                if (!tab.url || !tab.url.startsWith('https://')) {
                    return;
                }

                const URL = tab.url.split("/")[2]; // URLs are guaranteed to have https:// prefix here

                const tr = document.createElement('tr');
                tr.dataset.url = URL; // Use URL as a key

                const titleTd = document.createElement('td');
                titleTd.textContent = tab.title || tab.url;
                titleTd.title = tab.title;

                const urlTd = document.createElement('td');
                urlTd.textContent = URL.length > 50 ? URL.substring(0, 47) + '...' : URL;
                urlTd.title = URL;

                const refreshTd = document.createElement('td');
                const refreshCheckbox = document.createElement('input');
                refreshCheckbox.type = 'checkbox';
                refreshCheckbox.className = 'refreshCheckbox'; // Add class
                refreshCheckbox.checked = storedSettings[URL]?.refresh ?? false;
                refreshTd.appendChild(refreshCheckbox);

                const durationTd = document.createElement('td');
                const durationInput = document.createElement('input');
                durationInput.type = 'number';
                durationInput.min = '1';
                durationInput.className = 'displayDurationInput'; // Add class
                durationInput.value = storedSettings[URL]?.displayDuration ?? 10;
                durationTd.appendChild(durationInput);

                // --- Add Include Checkbox ---
                const includeTd = document.createElement('td');
                const includeCheckbox = document.createElement('input');
                includeCheckbox.type = 'checkbox';
                includeCheckbox.className = 'includeCheckbox'; // Add class
                includeCheckbox.checked = storedSettings[URL]?.include ?? false; // Read saved value
                includeTd.appendChild(includeCheckbox);
                // --- End Add Include Checkbox ---

                tr.appendChild(titleTd);
                tr.appendChild(urlTd);
                tr.appendChild(refreshTd);
                tr.appendChild(durationTd);
                tr.appendChild(includeTd); // Add new cell to row

                tbody.appendChild(tr);
            });
        });
    });
}

document.getElementById('refreshTabList').addEventListener('click', loadTabList);

document.getElementById('saveTabSettings').addEventListener('click', () => {
    const tabSettings = {};
    const rows = document.querySelectorAll('#tabSettingsTable tbody tr');
    rows.forEach(row => {
        const url = row.dataset.url;
        if (!url) return;

        const refresh = row.querySelector('.refreshCheckbox').checked; // Select via class
        const durationInput = row.querySelector('.displayDurationInput');
        let displayDuration = parseInt(durationInput.value, 10);
        const include = row.querySelector('.includeCheckbox').checked; // Read include value

        if (isNaN(displayDuration) || displayDuration < 1) {
            displayDuration = 10;
        }

        // Save refresh, displayDuration, and include
        tabSettings[url] = {
            refresh,
            displayDuration,
            include
        };
    });

    chrome.storage.sync.set({
        tabSettings
    }, () => {
        alert('Configuratoin per-tab saved!');
        // chrome.runtime.sendMessage({ action: 'updateSettings' }); // Might not be necessary
    });
});
