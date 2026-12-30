# Lizard Runner — marketing kit

Everything here is ready to paste. Post from your own accounts. Post only when the new site is live (after you merge `overnight/seo-growth`).

**Rule of thumb:** do not spam the same text everywhere. Change the first line, and reply to comments.

---

## 1. itch.io game page

- **Title:** Lizard Runner
- **Short description:** Free browser survival game. Dodge predators, keep your lizard warm, play online.
- **Tags:** browser, survival, arcade, multiplayer, endless, lizard, html5, free
- **Embed:** HTML5, 800x450 (or "Click to play" external link to https://lizardrunner.xyz/)
- **Price:** Free (pay what you want optional)

**Page text:**

```
Lizard Runner is a free browser survival game about thermoregulation.

You are a lizard running down four lanes. Sun zones heat you up. Shade zones cool you down. Rats, stoats and cats want you dead. Keep the temperature bar in the green zone and survive as long as you can.

FEATURES
- One-click play in the browser. No download.
- Solo endless mode with a saved best score.
- Daily Challenge: the same run for everyone, once a day, with a streak.
- Online multiplayer: quick casual matches (bots fill an empty seat) and human-only ranked with an Elo rating.
- Store: skins, trails, hats and perks bought with scales earned in game.
- Works on phones in landscape.

CONTROLS
Up/Down or W/S: switch lane
Right arrow: burst
Space: burrow
Shift: sprint
J: jump
A / F / P: attack, flick, push (multiplayer)

Play free at https://lizardrunner.xyz/
```

---

## 2. Reddit post (r/WebGames)

Title: **Lizard Runner – a free browser survival game where you dodge rats and manage your body temperature [HTML5]**

```
I made a browser game about thermoregulation: your lizard has to stay between 13°C and 19°C while running from rats, stoats and cats.

The twist is the sun/shade zones on the ground. Sun heats you, shade cools you, and burst adds heat. So every lane choice is also a temperature choice.

What's in it:
- Solo endless with a saved best score
- Daily Challenge with one fixed run per day
- Online 1v1: casual (bots fill an empty seat) and ranked
- Phone support in landscape

It is free, no download, no account needed for solo or casual.
Play: https://lizardrunner.xyz/
Happy to hear what feels unfair or confusing.
```

Other subreddits to try (read each subreddit's rules first): r/playmygame, r/incremental_games (only if they allow arcade), r/IndieGaming, r/html5games.

---

## 3. X / Twitter post

```
I made Lizard Runner: a free browser game where you dodge predators and keep your lizard's body temperature in the green zone.

Solo, daily challenge, and online 1v1. No download.

https://lizardrunner.xyz/

#gamedev #indiegame #browsergame #html5
```

Short video idea (10–15 s): a clean run dodging a rat with the temperature bar going orange, then a burrow and a green zone. End on the game logo.

---

## 4. Discord message

```
🦎 Lizard Runner — free browser game, out now
Dodge rats, stoats and cats. Keep your temp in the green zone. Play solo or 1v1 online.
No download, works on phones.
👉 https://lizardrunner.xyz/
```

---

## 5. Product Hunt (later, after the site has some traffic)

- **Tagline:** Free browser survival game about keeping a lizard warm
- **Description:** Lizard Runner is a quick-play arcade survival game. Dodge predators, manage your body temperature with sun and shade zones, beat daily challenges, and race friends online. No download, no install.
- **First comment:** Why I built it — short story about wanting a one-click multiplayer game and adding a temperature twist to the endless runner formula.

---

## 6. Search engines (do these once after merge)

1. **Google Search Console** — https://search.google.com/search-console
   - Add property `lizardrunner.xyz` (Domain or URL prefix).
   - Verify with the DNS record Cloudflare gives you (easiest) or upload the HTML file Google gives you to the repo root.
   - Sitemaps → submit `sitemap.xml`.
   - URL Inspection → request indexing for `/`.
2. **Bing Webmaster Tools** — https://www.bing.com/webmasters
   - Add site, import from Google Search Console, submit `https://lizardrunner.xyz/sitemap.xml`.
3. **IndexNow ping** (Bing + Yandex, no account):
   - Run `node scripts/indexnow.mjs` after the site is live. The key file `3617690ea34e4a37c02fad42218735d3.txt` is already in the repo root.
4. **Check index status** after a week: search Google for `site:lizardrunner.xyz`.

---

## 7. Where traffic really comes from (in order)

1. **Posts with a story** in communities that allow self-promotion (Reddit, Discord, indie game forums).
2. **Short video clips** (TikTok, YouTube Shorts, X, Instagram Reels). Record 15 seconds of gameplay, add a caption "keep the green bar green".
3. **Game portals:** itch.io, Newgrounds (after the fixed build is approved), CrazyGames/Poki (revenue share, they need a self-contained build like the Newgrounds zip).
4. **SEO pages** (how-to-play, tips, blog posts) — slow burn, brings steady small traffic over months.

## 8. After every post

- Reply to every comment in the first hour.
- Pin the link in one place.
- Write down which place sent visits (Cloudflare dashboard → Analytics → Referrers).
