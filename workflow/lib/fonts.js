// The installed fonts, for the window's preview engine (js/engine.js). They
// are found by the engine itself (the plugin's own code, tools/engine), run
// here in the main process, which can read the font folders; the window then
// asks for the files it draws with. Only files on this list, and pictures, are
// handed over (read below).
const fs = require('fs');
const path = require('path');

// The plugin's folders (fontDirectories in src/text_engine.cpp).
function directories() {
    const env = process.env;
    if (process.platform === 'win32') {
        return [path.join(env.WINDIR || 'C:\\Windows', 'Fonts'),
            env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'),
            env.APPDATA && path.join(env.APPDATA, 'Adobe', 'CoreSync', 'plugins', 'livetype', 'r')].filter(Boolean);
    }
    const home = env.HOME;
    return ['/System/Library/Fonts', '/Library/Fonts',
        home && path.join(home, 'Library', 'Fonts'),
        home && path.join(home, 'Library', 'Application Support', 'Adobe', 'CoreSync', 'plugins', 'livetype', '.r')].filter(Boolean);
}

let listing = null;
let known = new Set();

// One face a line: family, style, path, index, tab-separated.
function list() {
    if (!listing) listing = scan().catch((e) => { listing = null; throw e; });
    return listing;
}

async function scan() {
    const engine = await require('../engine/ta-engine.js')();
    const roots = directories().filter((d) => fs.existsSync(d));
    const mounts = roots.map((root, i) => {
        engine.FS.mkdir('/f' + i);
        engine.FS.mount(engine.NODEFS, { root }, '/f' + i);
        return '/f' + i;
    });
    const out = engine.ccall('ta_scan', 'string', ['string'], [mounts.join('\n')]).split('\n').filter(Boolean).map((line) => {
        const [family, style, file, index] = line.split('\t');
        const i = Number(/^\/f(\d+)\//.exec(file)[1]);
        const real = path.join(roots[i], file.slice(('/f' + i + '/').length));
        known.add(real);
        return [family, style, real, index].join('\t');
    });
    return out.join('\n') + '\n';
}

// A font on the list, or a bullet's picture: its bytes. Null if it is neither
// or cannot be read.
async function read(file) {
    await list();
    if (!known.has(file) && !/\.(png|jpe?g|tga|bmp|gif|psd)$/i.test(file)) return null;
    try { return await fs.promises.readFile(file); } catch { return null; }
}

module.exports = { list, read };
