// Resolve hides the panel's console, so everything worth knowing goes to a file.
const fs = require('fs');
const os = require('os');
const path = require('path');

// The panel's own folders: logs, and data (saved layouts, the inspector's
// cached control list).
const DATA_DIR = process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Text Animator Layout')
    : path.join(os.homedir(), 'Library', 'Application Support', 'Text Animator Layout');
const DIR = process.platform === 'win32' ? path.join(DATA_DIR, 'Logs') : path.join(os.homedir(), 'Library', 'Logs', 'Text Animator Layout');
const FILE = path.join(DIR, 'panel.log');
try { fs.mkdirSync(DIR, { recursive: true }); } catch {}
try { if (fs.statSync(FILE).size > 2e6) fs.renameSync(FILE, FILE + '.old'); } catch {}

function log(...parts) {
    const line = `[${new Date().toISOString()}] ` + parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    try { fs.appendFileSync(FILE, line + '\n'); } catch {}
}

module.exports = { log, LOG_DIR: DIR, DATA_DIR };
