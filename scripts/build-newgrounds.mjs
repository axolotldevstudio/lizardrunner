// Builds the self-contained Newgrounds version of Lizard Run.
// It copies the real game into newgrounds/build/ and zips it. The build has:
//   - no ads, no Firebase, no multiplayer, no network calls
//   - p5.js bundled locally
//   - a solo-only store, daily challenge, missions and sound
// Run: node scripts/build-newgrounds.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'newgrounds', 'build');
const zipPath = path.join(root, 'newgrounds', 'lizardrun-newgrounds.zip');
const cacheP5 = path.join(root, 'scripts', '.cache', 'p5.min.js');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const write = (name, data) => fs.writeFileSync(path.join(outDir, name), data);

// ── 1. index.html ────────────────────────────────────────────────────
let html = read('index.html');

// Remove ad and link-preview tags that do not belong on Newgrounds.
html = html.replace(/ {2}<link rel="preconnect"[^>]*\/?>\r?\n/g, '');
html = html.replace(/ {2}<link rel="canonical"[^>]*\/?>\r?\n/g, '');
html = html.replace(/ {2}<meta property="og:[^>]*\/?>\r?\n/g, '');
html = html.replace(/ {2}<meta name="twitter:[^>]*\/?>\r?\n/g, '');
html = html.replace(/ {2}<script async src="https:\/\/pagead2\.googlesyndication\.com[\s\S]*?<\/script>\r?\n/, '');
html = html.replace(/ {2}<script type="application\/ld\+json">[\s\S]*?<\/script>\r?\n/, '');

// Script tags: drop every remote script except p5 (bundled locally), drop
// online-only local scripts by FILE NAME (so a future ?v= bump cannot sneak
// them back in), and strip cache-busting queries from the files we keep.
const ONLINE_FILES = new Set([
  'serverConfig.js', 'serverManager.js', 'socketOptions.js', 'multiplayerRender.js',
  'leaderboard.js', 'multiplayer.js', 'firebase.js', 'monitor.js'
]);
html = html.replace(/<script\b([^>]*?)\bsrc="([^"]+)"([^>]*)><\/script>\r?\n?/g, (tag, pre, src) => {
  if (/^(https?:)?\/\//i.test(src)) {
    if (/p5(\.min)?\.js/i.test(src)) return '<script src="p5.min.js"></script>\n';
    return ''; // no other remote scripts in the offline build
  }
  const file = src.split('?')[0].split('#')[0];
  if (ONLINE_FILES.has(file)) return '';
  return tag.replace(src, file);
});

// Offline flag must be set before config.js runs.
html = html.replace(
  '<script src="config.js"></script>',
  '<script>window.LR_NG = true;</script>\n<script src="config.js"></script>'
);

// Clean cache-busting query on the local stylesheet too.
html = html.replace(/href="style\.css\?v=\d+"/, 'href="style.css"');

// No share button on Newgrounds (no outside links), no footer links, no account panel.
html = html.replace(/ *<button id="go-share-btn">[^<]*<\/button>\r?\n/, '');
html = html.replace(/ *<footer id="site-footer">[\s\S]*?<\/footer>\r?\n/, '');
html = html.replace(/\/\* SHARE BUTTON \*\/[\s\S]*?\r?\n\}\);\r?\n/, '');
html = html.replace(
  'Free browser game — play solo or online. No download needed.',
  'Offline build — solo play only. No ads, no accounts, no network calls.'
);

// Fail the build if anything online or any outside URL slips through.
if (/https?:\/\//i.test(html)) throw new Error('Newgrounds build still has an outside URL in index.html');
if (/adsbygoogle|googlesyndication|googletagmanager|firebase|socket\.io/i.test(html)) {
  throw new Error('Newgrounds build still references an online service in index.html');
}

// Hide the login panel (there are no accounts offline) and keep the mute button clear of the game.
html = html.replace(
  '</head>',
  '  <style>\n    .auth-panel { display: none !important; }\n    #mute-btn { top: auto; bottom: 10px; right: 10px; }\n  </style>\n</head>'
);
write('index.html', html);

// ── 2. CSS without the Google Fonts @import (no network call) ────────
const css = read('style.css').replace(/@import url\([^)]*\);\r?\n?/, '');
write('style.css', css);

// ── 3. Game files ────────────────────────────────────────────────────
for (const file of ['config.js', 'audio.js', 'store.js', 'game.js', 'favicon.svg']) {
  write(file, read(file));
}

// ── 4. Local p5.js ───────────────────────────────────────────────────
if (!fs.existsSync(cacheP5) || fs.statSync(cacheP5).size < 500000) {
  fs.mkdirSync(path.dirname(cacheP5), { recursive: true });
  const res = await fetch('https://cdnjs.cloudflare.com/ajax/libs/p5.js/1.9.0/p5.min.js');
  if (!res.ok) throw new Error(`Could not download p5.js: HTTP ${res.status}`);
  fs.writeFileSync(cacheP5, Buffer.from(await res.arrayBuffer()));
}
fs.copyFileSync(cacheP5, path.join(outDir, 'p5.min.js'));

// ── 5. Zip it ────────────────────────────────────────────────────────
if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
const outWin = outDir.replace(/\//g, '\\');
const zipWin = zipPath.replace(/\//g, '\\');
execFileSync('powershell.exe', [
  '-NoProfile',
  '-Command',
  `Compress-Archive -Path "${outWin}\\*" -DestinationPath "${zipWin}" -Force`
], { stdio: 'inherit' });

const files = fs.readdirSync(outDir);
console.log('Newgrounds build ready:', outDir);
console.log('Files:', files.join(', '));
console.log('Zip:', zipPath, fs.statSync(zipPath).size, 'bytes');
