# Newgrounds upload guide (Lizard Runner)

The old upload was unpublished because it broke Newgrounds rules. This build fixes all of it.

## What changed from the removed upload

| Problem before | Fix now |
|---|---|
| Zip was a 747-byte page that loaded `lizardrunner.xyz` in a frame | Zip holds the real game files (`index.html`, `game.js`, `store.js`, `audio.js`, `config.js`, `multiplayer.js`, `server*.js`, `socketOptions.js`, `multiplayerRender.js`, `style.css`, `p5.min.js`, `socket.io.min.js`) |
| Loaded Google AdSense | No ads, no ad script |
| Called Firebase, AWS and Render on page load with no notice or opt-out | No ads, no Firebase, no accounts, no leaderboards, no crash reports. Solo play makes zero network calls. Multiplayer is optional: it connects to the game's own server only after the player opens the Multiplayer screen, the screen says so, and the connection closes when the player leaves the screen or the match ends |
| p5.js and socket.io from CDNs | `p5.min.js` and `socket.io.min.js` are inside the zip |
| Google Fonts import in CSS | Removed from the build |
| No AI note | AI disclosure ready below |
| Share button and footer links to own site | Removed from this build |

Rebuild the zip any time with: `node scripts/build-newgrounds.mjs`
Upload file: `newgrounds/lizardrun-newgrounds.zip`

## Upload settings

- **Title:** Lizard Runner
- **Short description:** Dodge predators, keep your lizard warm. Fast arcade survival. Play solo or casual online.
- **Genre:** Action - Other
- **Embed:** 800 x 450
- **Touchscreen friendly:** tick
- **Tags:** game, action, animals, arcade, survival, reptile, endless, lizard, html5, nz, daily, challenge, multiplayer
- **Rating:** None
- **Icon:** use `enbedgame/icon.png` (a real game screenshot)

## Commentary (copy and paste)

```
Lizard Runner is a fast arcade survival game. Dodge predators and hazards, and keep your body temperature in the safe zone.

Controls (keyboard): Up/Down or W/S = switch lane. Right arrow = burst. Space = burrow. Shift = sprint. J = jump. In multiplayer you can also push (P), attack (A) and flick predators (F).

On a phone: turn it sideways. Use the lane buttons on the left, and the action buttons on the right.

Solo play works fully offline. It has no ads, no accounts and no outside links. It includes the daily challenge, daily missions, sound (with a mute button) and a local store.

Multiplayer is optional and casual only. Press Multiplayer to play with other players online, or with a bot if nobody else is waiting. No account is needed. Online play uses a temporary name saved in your browser, and sends your game actions and score to the game's own server (hosted on Amazon Web Services and Render) to run the match. The game only contacts that server while you are on the Multiplayer screen or in a match, and the connection closes when you leave Multiplayer or finish a match. The Newgrounds build does not load Firebase, ads or trackers. Nothing is sent while you play solo.

AI disclosure: The game code was written with help from an AI coding tool (Freebuff). All game art is drawn in code by the creator. No AI images, voices or music are used. Sound effects are generated in code.
```

## Message to send Newgrounds staff

The account page says a moderator must review the game before it can be published again. Send this with the new zip:

```
Hi Newgrounds team,

My submission "Lizard Runner" was unpublished by a moderator. I think I know what went wrong and I have fixed it.

What was wrong:
1. The zip was only a small frame page that loaded my own site (lizardrunner.xyz). The real game files were not in it.
2. That page showed Google ads and called third-party servers (Firebase and my game servers) on load, with no notice or opt-out.
3. My author commentary did not disclose that I used an AI coding tool.

What I changed:
- The new zip is the complete game. It runs from the zip with no frame and no outside links.
- No ads, no Firebase, no accounts, no leaderboards and no tracking. The p5.js and socket.io libraries are bundled inside the zip.
- Solo play makes zero network calls. I added optional casual online multiplayer: the game contacts only my own game server, only after the player opens the Multiplayer screen. The screen tells the player this, there is no account or sign-up, and the connection closes when the player leaves Multiplayer or the match ends.
- Added an AI disclosure to the commentary.
- No share button or links to my site in this build.

Could you please review the new build? The fixed zip is ready and I will upload it once you confirm.

Thank you.
```

## Before uploading

1. Change your Newgrounds password (it was typed into a chat) and turn on two-step login.
2. Test the zip locally: unzip `lizardrun-newgrounds.zip`, open `index.html`, play a run. The sound button is bottom right.
3. Optional: open Multiplayer and press Find match. The server sends a bot after 8 seconds if nobody else is waiting.
