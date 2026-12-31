// Makes dist/apex-terminal.html: one file that opens on a phone with no server.
const fs = require('fs'), path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const tag = '<script src="core.js"></script>', html = read('index.html');
if (!html.includes(tag)) throw new Error('core.js tag not found');
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
const page = html.replace(tag, () => `<script>\n${read('core.js')}</script>`);
fs.writeFileSync(path.join(__dirname, 'dist', 'apex-terminal.html'), page);
fs.writeFileSync(path.join(__dirname, 'index.html'), page); // GitHub Pages serves this one
