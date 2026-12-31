// Builds the self-contained Newgrounds version of Lizard Runner.
// It copies the real game into newgrounds/build/ and zips it. The build has:
//   - no ads, no Firebase, no accounts, no leaderboards, no tracking, no outside links
//   - p5.js and socket.io client bundled locally
//   - solo play with the store, daily challenge, missions and sound
//   - optional casual multiplayer with guests (connects to the game's own
//     server only after the player opens the Multiplayer screen)
// Run: node scripts/build-newgrounds.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'newgrounds', 'build');
const zipPath = path.join(root, 'newgrounds', 'lizardrun-newgrounds.zip');
const cacheDir = path.join(root, 'scripts', '.cache');
const cacheP5 = path.join(cacheDir, 'p5.min.js');
const cacheSocket = path.join(cacheDir, 'socket.io.min.js');
const localSocket = path.join(root, 'lizardserver', 'node_modules', 'socket.io-client', 'dist', 'socket.io.min.js');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(cacheDir, { recursive: true });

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

// Script tags: drop every remote script except p5 and socket.io (both bundled
// locally), drop online-only local scripts by FILE NAME (so a future ?v= bump
// cannot sneak them back in), and strip cache-busting queries from kept files.
const DROPPED_FILES = new Set(['firebase.js', 'monitor.js', 'leaderboard.js', 'premiumStore.js']);
html = html.replace(/<script\b([^>]*?)\bsrc="([^"]+)"([^>]*)><\/script>\r?\n?/g, (tag, pre, src) => {
  if (/^(https?:)?\/\//i.test(src)) {
    if (/p5(\.min)?\.js/i.test(src)) return '<script src="p5.min.js"></script>\n';
    if (/socket\.io/i.test(src)) return '<script src="socket.io.min.js"></script>\n';
    return ''; // no other remote scripts
  }
  const file = src.split('?')[0].split('#')[0];
  if (DROPPED_FILES.has(file)) return '';
  return tag.replace(src, file);
});

// Newgrounds flag must be set before config.js runs.
html = html.replace(
  '<script src="config.js"></script>',
  '<script>window.LR_NG = true;</script>\n<script src="config.js"></script>'
);

// Clean cache-busting query on the local stylesheet too.
html = html.replace(/href="style\.css\?v=\d+"/, 'href="style.css"');

// No share button on Newgrounds (no outside links), no footer links, no account panel.
html = html.replace(/ *<button id="go-share-btn"[^>]*>[^<]*<\/button>\r?\n/, '');
html = html.replace(/ *<footer id="site-footer">[\s\S]*?<\/footer>\r?\n/, '');
html = html.replace(/\/\* SHARE BUTTON \*\/[\s\S]*?\r?\n\}\);\r?\n/, '');
html = html.replace(
  'Free browser game — play solo or online. No download needed.',
  'Solo works offline. Casual online play is optional. No ads, no accounts.'
);
// Say clearly what the Multiplayer button does.
html = html.replace(
  '<div id="mp-extra">',
  '<p class="extras-line">Casual play. No account needed. Online play uses the game&apos;s own server.</p>\n      <div id="mp-extra">'
);

// Fail the build if anything online, any outside URL, or any main-site link slips through.
if (/https?:\/\//i.test(html)) throw new Error('Newgrounds build still has an outside URL in index.html');
if (html.includes('go-share-btn') || html.includes('site-footer')) {
  throw new Error('Newgrounds build still has the share button or footer in index.html');
}
if (/lizardrunner\.xyz/i.test(html)) throw new Error('Newgrounds build still mentions the main site in index.html');
if (/adsbygoogle|googlesyndication|googletagmanager|firebase/i.test(html)) {
  throw new Error('Newgrounds build still references an online service in index.html');
}
for (const needed of ['socket.io.min.js', 'p5.min.js', 'publicNames.js', 'serverConfig.js', 'serverManager.js', 'socketOptions.js', 'multiplayer.js', 'rewards.js']) {
  if (!html.includes(needed)) throw new Error(`Newgrounds build is missing ${needed} in index.html`);
}
for (const dropped of ['firebase.js', 'monitor.js', 'leaderboard.js', 'premiumStore.js']) {
  if (html.includes(dropped)) throw new Error(`Newgrounds build still loads ${dropped}`);
}

// Hide the account panel (there are no accounts here). Casual only: no mode
// picker or ranked details. Keep the mute button clear of the game.
html = html.replace(
  '</head>',
  '  <style>\n    .account-panel, .auth-panel { display: none !important; }\n    #mp-mode-picker, #mp-ranked-btn, #mp-ranked-profile, #mp-mode-hint { display: none !important; }\n    #mute-btn { top: auto; bottom: 24px; right: 10px; }\n  </style>\n</head>'
);
write('index.html', html);

// ── 2. CSS without the Google Fonts @import (no network call) ────────
const css = read('style.css').replace(/@import url\([^)]*\);\r?\n?/, '');
write('style.css', css);

// ── 3. Game files ────────────────────────────────────────────────────
for (const file of [
  'publicNames.js', 'serverConfig.js', 'config.js', 'serverManager.js', 'socketOptions.js',
  'multiplayerRender.js', 'multiplayer.js', 'audio.js', 'store.js', 'authMessages.js', 'rewards.js', 'game.js', 'favicon.svg'
]) {
  write(file, read(file));
}

// ── 4. Local p5.js ───────────────────────────────────────────────────
if (!fs.existsSync(cacheP5) || fs.statSync(cacheP5).size < 500000) {
  const res = await fetch('https://cdnjs.cloudflare.com/ajax/libs/p5.js/1.9.0/p5.min.js');
  if (!res.ok) throw new Error(`Could not download p5.js: HTTP ${res.status}`);
  fs.writeFileSync(cacheP5, Buffer.from(await res.arrayBuffer()));
}
fs.copyFileSync(cacheP5, path.join(outDir, 'p5.min.js'));

// ── 5. Local socket.io client ────────────────────────────────────────
// Prefer the copy already installed for the server tests (matches the server
// version). Fall back to a cached download if node_modules is missing.
if (fs.existsSync(localSocket) && fs.statSync(localSocket).size > 30000) {
  fs.copyFileSync(localSocket, path.join(outDir, 'socket.io.min.js'));
} else {
  if (!fs.existsSync(cacheSocket) || fs.statSync(cacheSocket).size < 30000) {
    const res = await fetch('https://cdn.socket.io/4.8.3/socket.io.min.js');
    if (!res.ok) throw new Error(`Could not download socket.io client: HTTP ${res.status}`);
    fs.writeFileSync(cacheSocket, Buffer.from(await res.arrayBuffer()));
  }
  fs.copyFileSync(cacheSocket, path.join(outDir, 'socket.io.min.js'));
}

// ── 6. Zip it ────────────────────────────────────────────────────────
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
