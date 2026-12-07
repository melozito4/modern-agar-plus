# Modern Agar Plus

A Tampermonkey userscript for **today's agar.io** (the official site, its wasm core and its UI) that adds
what [Late2016agar](https://github.com/melozito4/late2016agar) gives the 2016 client:

- **Multibox**: a second cell on a second connection to the same server (or party). Both cells are on
  screen at once. **Tab** switches which one you control (cell 2 only spawns with Tab); the other one keeps
  heading for the last point the mouse gave it. The controlled cell is drawn with a **pink border** (in place of the core's own border, and of the yellow outline parties give your cells). **Z** (respawn)
  restarts only the selected cell; the other plays on.
- **Cell 2's account**: guest, Facebook or Google (a different account from cell 1's), with its own panel:
  profile, level/XP, coins, **Free Coins**, skins (equip) and boosts (activate).
- **Keybinds** (configurable): Macro W (feed while held), Double split, Quad split, Switch cell (Tab),
  Respawn (Z).
- **Server list** in place of the ad under the Play box: every server of your region and mode (found by
  asking `v4/findServer` a few times), the top 3 of each, click one to play there.
- **FPS counter** and the script's version in the top-left corner; **uncapped FPS** (or 240 / 500 / vsync);
  **unlimited zoom out** (the background grid zooms with it). **No auto zoom** by default: the view stays
  where the wheel puts it as your cell grows or splits (Settings → *Auto zoom* brings the game's own back).
- **Full map**: 18 more connections spectate in free roam, each parked over its part of the map (3 x 6),
  and show the cells your own connections aren't sent: zoom out and the whole map is on screen. Their cells
  don't go to the core: they're drawn by the script (round, with skin, name and mass from cached images;
  the food in one fill per colour), so the core's jelly no longer dents pieces that came from two
  spectators, and the core doesn't work out ~100 outline points for each. In parties a spectator's frame comes from the border; on
  public servers (each connection's map mirrored and stretched) it's found from the food it sees in common
  with ours or with spectators already placed, like Late2016agar (turned on from the menu: ~15 s).
- **Skins**: every cell keeps its player id, which today's core needs to show that player's skin.
- **Grid** on or off (Settings); off leaves the plain background.
- **Cell 2's skin**: the core paints every cell it has as ours with cell 1's skin; cell 2's cells are drawn
  with the skin its server sends (or its account's), or none.
- **Bots** (Settings → *Bots (ScarzBots)*): ScarzBots by Scarz, built in (`src/bots.js`, made from the
  extension by `tools/make-bots.js`; published with Scarz's permission). Its panel appears while the
  setting is on: Start sends bots on their own connections to your server (and party), following your
  played cell; keys F (mode: follow / AI), C (feed), X (split), V (virus shield). In parties they follow
  exactly; on public servers each connection's map is mirrored, so they may head the wrong way. Bots are
  against agar.io's terms: your own risk. Without the setting, nothing of it runs.
  `window.__maplusBots.mouse()` gives where the played cell is heading, relative to the map's
  centre, for bot scripts on their own connections. Only the core's socket becomes the
  script's (other scripts' sockets to a game server stay plain), and the script's extra sockets carry
  `__scarz` so bot scripts that watch the page's sockets take cell 1's for the game. The adapted bots:
  [melozito4/scarzbots-maplus](https://github.com/melozito4/scarzbots-maplus) (by Scarz).
- **Auto-update** on every page load, like Late2016agar.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open <https://raw.githubusercontent.com/melozito4/modern-agar-plus/main/userscript/modern-agar-plus.user.js>
   and click *Install*.
3. Open <https://agar.io/> (or `agar.io/?modern` if Late2016agar is installed too: that one takes
   `agar.io/` for the 2016 client). The settings are in the box under the Play button (*Servers*,
   *Settings*, *Cell 2*).

## How it works

Today's core (`agario.core.wasm`) opens its game socket with `new WebSocket(url)` and does the
protocol's crypto itself. The script gives it its own socket and **plays the server for it**:

```
core (wasm)  <->  GameSocket + CoreLink (our 241, our key)  <->  cell 1 / cell 2 connections  <->  agar.io server
```

- `CoreLink` sends the core a `241` with a key of our own and re-encrypts for it whatever we want it to
  see; what the core sends is decrypted and goes to the cell being played. The core keys its outgoing
  packets on `MC.getHost()` (the host the site's UI stored), not on the url it dialled: both are tried and
  the one that decrypts to a mouse packet carrying our key is kept.
- The two connections are merged with Late2016agar's code (`aliasIds`, `mergeForCore`, `dedupeBoxes`,
  `findGhosts`): each connection numbers cells its own way, and on public servers each one sees the map
  shifted, mirrored and stretched; cell 2's frame is found from the food both see (`fitFrames`), in a
  party from the border.
- Unlimited zoom: the core never zooms out past *canvas width / 1920* and only draws what that view holds.
  Its scale lives in its wasm memory (found by value); it's multiplied by your zoom in the middle of each
  frame (after the core works it out, before it draws and picks the cells in view) and put back after the
  frame. The core maps the mouse with its own scale, though (measured: at zoom 0.2 its point was 5x
  closer to the centre than the cursor, and with the cells far apart they went the wrong way), so the
  mouse packet gets the point under the cursor, from the scale and camera of the frame drawn. The
  background grid is drawn in screen space at the core's scale: it's scaled by the zoom around the
  screen's centre. The wheel moves the core's own zoom first; past its limit, ours.
- `boot.js` runs first (document-start): it notes the wasm memory and the core's canvas, and holds the
  game socket and the frame loop until the main script is loaded. Then the loader reads `config.json` at
  the newest commit of `main` (GitHub API, not cached; main's `config.json` if the API can't answer) and
  loads that release's `src/` from jsDelivr by tag; if that fails, the copy embedded in the script.

## Files

- `src/boot.js` – the early hooks (socket, wasm memory, canvas, frame loop, master requests).
- `src/proto.js` – the pure parts: crypto, LZ4, `Translator` (with `modern` output for today's core),
  `CoreLink`, frames, `World`, merge, account protobuf. Runs under Node for tests.
- `src/plus.js` – the page: `GameSocket`, multibox, full map, server list, zoom/ring/FPS, keys, UI.
- `tools/build.js` – builds `userscript/modern-agar-plus.user.js`.
- `test/` – `node --test test/proto.test.js`, `test/merge.test.js`, `test/build.test.js` (or `npm test`).

## Limits / known issues

- Account 1 is the site's own login (its menu, shop, etc.). Cell 2's panel is the script's: no shop
  purchases there (equip, free coins and boosts only).
- Leaderboard: highlights only cell 1's entry (it comes from cell 1's connection).
- The minimap comes from cell 1's connection: it's hidden while cell 1's connection has a frame other than
  the core's (after Z on cell 1 with cell 2 alive, on a public server).
- The camera follows both cells (the core centres on all of its own cells): with the cells far apart,
  zoom out.
- Public servers close connections when one IP has many (code 1006); multibox only adds one, the full map
  18 (2 + 18 in all): on a public server it may get your connections dropped. Party servers took 18 from
  one IP in a test (cells 1 and 2 and 16 spectators): spectators the server turns away try again later and
  later (3 s up to 60 s), and cell 2 comes first (a spectator leaves to make room). Bots count too.
- Full map turned on mid-game on a public server: the spectators need our cells to see enough food to find
  their frame (a tiny cell sees ~15): it can take a while.
- Unlimited zoom depends on finding the core's scale in its memory: after a core update that changes its
  layout, it may stop working (the rest isn't affected).
- Seen on 2026-12-02: party servers in **EU-London** refused every connection (also the official client);
  US-Atlanta parties worked.
- A Facebook login that agar.io refuses (seen with Late2016agar) makes cell 2 play as a guest.

## Publish a release

Bump `version` in `package.json` and `CFG.version` in `src/proto.js` (a test checks they match), set the
tag in `userscript/config.json`, `npm test`, `node tools/build.js`, commit on `test`, then
`git checkout main && git merge --ff-only test && git tag vX.Y.Z && git push origin main test vX.Y.Z`.

## Permission (ScarzBots)

`src/bots.js` is ScarzBots by Scarz (<https://www.youtube.com/@Scarzbro>), changed for this script and
published with the author's permission:

> Autorizo-te a utilizar o meu código, bem como a publicá-lo, modificá-lo, adaptá-lo e distribuí-lo
> livremente, da forma que entenderes. O código está disponibilizado publicamente no meu canal de
> YouTube, pelo que podes utilizá-lo nos teus projetos, incluindo alterações ao código original, sem
> necessidade de pedir autorização adicional para cada utilização.
>
> — Scarz
