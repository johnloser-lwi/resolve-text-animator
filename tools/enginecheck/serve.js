// Serves the engine check (index.html) on this Mac only:
//   node tools/enginecheck/serve.js   then  http://127.0.0.1:8766/tools/enginecheck/
const http = require('http');
const fs = require('fs');
const path = require('path');
const fonts = require('../../workflow/lib/fonts.js');

const ROOT = path.resolve(__dirname, '../..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png' };
http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
        if (url.pathname === '/fonts') return res.end(await fonts.list());
        if (url.pathname === '/font') {
            const b = await fonts.read(url.searchParams.get('path'));
            if (!b) { res.statusCode = 404; return res.end(); }
            return res.end(b);
        }
        let f = path.join(ROOT, path.normalize(decodeURIComponent(url.pathname)));
        if (!f.startsWith(ROOT + path.sep)) throw new Error('outside');
        if (f.endsWith(path.sep)) f += 'index.html';
        res.setHeader('Content-Type', TYPES[path.extname(f)] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.end(fs.readFileSync(f));
    } catch { res.statusCode = 404; res.end(); }
}).listen(8766, '127.0.0.1', () => console.log('http://127.0.0.1:8766/tools/enginecheck/'));
