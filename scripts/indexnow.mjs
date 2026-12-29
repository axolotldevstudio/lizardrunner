// Pings Bing and Yandex with the site URLs through IndexNow.
// Run AFTER the site is live: node scripts/indexnow.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keyFile = '3617690ea34e4a37c02fad42218735d3.txt';
const key = fs.readFileSync(path.join(root, keyFile), 'utf8').trim();
const host = 'lizardrunner.xyz';

const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
if (!urls.length) throw new Error('No URLs found in sitemap.xml');

const body = {
  host,
  key,
  keyLocation: `https://${host}/${keyFile}`,
  urlList: urls,
};

const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
});

console.log('IndexNow response:', res.status, res.statusText, '- URLs sent:', urls.length);
if (!res.ok) {
  console.error('IndexNow failed. Check that the site is live and the key file is at', body.keyLocation);
  process.exitCode = 1;
}
