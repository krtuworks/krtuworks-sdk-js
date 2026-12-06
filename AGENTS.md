# Krtuworks SDK for JavaScript and TypeScript: instructions for coding agents

`@krtuworks/sdk` connects a web game or app (browser or Node 20+) to Krtuworks: Krtuworks ID sign-in, guests, sessions, events, stats and achievements, cloud files, remote config and A/B tests. It has no dependencies.

## Before you start
- Check the project folder. A `*.uproject` file means Unreal: use the Krtuworks Unreal plugin. `ProjectSettings/ProjectVersion.txt` means Unity: use `com.krtuworks.sdk`. Only a `package.json` with neither means this package.
- Get the app's `krtuworks-config.json` from the partner console (the app's Credentials page) or from the Krtuworks MCP tool `get_setup`. Never write it by hand and never guess an id in it. It holds no secret, so it may be committed.
- In a browser, the app's web client must list the page's origin and the sign-in return address. A studio admin or developer sets them on the app's Credentials page in the partner console (or with the MCP tool `set_web_client`); a sign-in from an origin that is not listed fails.

## Required steps
1. `npm install @krtuworks/sdk`
2. Put `krtuworks-config.json` where the app can import it.
3. Call `Krtuworks.initialize` once, when the app starts, and keep the client it returns:
   ```ts
   import { Krtuworks } from '@krtuworks/sdk';
   import config from './krtuworks-config.json';

   const krtu = await Krtuworks.initialize({ config, environment: 'TEST', platform: 'WEB', build: '1.4.2', redirectUri: 'https://example.com/signed-in' });
   ```
   - `environment`: `TEST` while developing, `LIVE` in the released build. Test players and their data never reach LIVE.
   - `build`: the version label of this build. Give each released build its own label.
   - `platform`: where the app runs (`WEB`, `WINDOWS`, `MACOS`, `LINUX`, `IOS`, `ANDROID`, `STEAM` …).
   - `redirectUri` (web): the sign-in return address. It must be one of the web client's registered https return addresses, set on the partner console's Credentials page. `signIn()` throws without it; `signIn({ redirectUri })` can give it later.
   - Under Node there is no window, so the SDK uses the native client (the config's `clientId`, not `webClientId`) and needs no `redirectUri`. Use `platform: 'WINDOWS'`, `'MACOS'` or `'LINUX'`, not `'WEB'`.
   - `store`: where tokens, the device key and queued data are kept. A browser defaults to IndexedDB. Under Node (or anywhere without IndexedDB) pass your own persistent `store` (`get`, `set`, `delete`, `keys`); without one `initialize` rejects with `store_required`. `memoryStore()` is for tests only.
4. Sign the player in. `await krtu.signInAsGuest({ birthDate: 'YYYY-MM-DD' })` makes a guest account with no sign-in screen: the app's age screen asks the birth date (13 or older) and shows the Krtuworks ID Terms and Privacy Notice, which the player accepts (`acceptedTerms` defaults to `CURRENT_TERMS`). On the next start the same device signs in again with no input. `await krtu.signIn()` opens Krtuworks ID; on the return page call `await krtu.completeSignIn()`. A guest who signs in keeps their progress. If the guest cannot be carried into the sign-in (offline, refused), `signIn()` throws `guest_carry_failed` and nothing starts: offer a retry, or sign in on purpose with `signIn({ carryGuest: false })`, which leaves the guest's progress behind.
5. Call `await krtu.shutdown()` when the app closes (Node). In a browser the SDK sends on its own when the page is hidden.

## Rules
- Events: `krtu.track(type, data)` with a ready-made family (`screen_view`, `economy`, `item`, `performance`, `settings`, `error` …) or a type defined on the console. It returns `false` when nothing was kept (the module is off, statistics are switched off, or the player opted out); that is not an error.
- Stats and achievements: `incrementStat`, `setStat`, `unlockAchievement`. They are kept on the device until the server has them and are never counted twice: do not add your own retry.
- Leaderboards: `submitScore(key, value, { details? })` (a whole number below 10^15, details 1 to 64 bytes) is kept on the device like a stat and never lost; the server decides what the board keeps. Read with `getLeaderboards()` (the player's own score and rank per board) and `getLeaderboardEntries(key, { scope: 'global' | 'around', limit, offset })`. Names shown are Krtuworks usernames (`null`: show "Player"). Reads throw `module_disabled` while the leaderboards module is off; scores wait. The SDK never writes scores to a platform; the server mirrors them.
- Rich presence (games only): `setPresence(key, params?)` answers `{ applied, reason? }` and never throws for those reasons (`not_game`, `module_disabled`, `hidden`, `unknown_state`, `param_missing`, `states_unknown`). The states are declared on the console; `LEVEL` (the open `level.start`) and `SESSION_MINUTES` fill themselves. A browser has no platform presence, so a call that passes every rule answers `no_platform`; `clearPresence()` and `setPresenceGroup()` do nothing there. The player's choice: `presenceVisible()` (cached, `null` until known) and `await setPresenceVisible(bool)`; false makes `setPresence` answer `hidden`.
- DLC ownership (games only): `ownsDlc(key)` takes the DLC's product key from the console and answers at once with a boolean (`false` for an unknown key). It reads what the server confirmed in this launch, else the last server answer kept on the device, so it works offline after one online launch. `entitlements()` lists the licences (`sku` `base` first, then the DLCs; `status` `ACTIVE`, `REVOKED` or `null`; `checked` is true for what the server confirmed in this launch) and `await refreshEntitlements()` asks the server now. Do not keep your own ownership flags.
- Economy: `await krtu.economy.inventory()` gives the slots, waiting abilities, wallets and what the player owns; show `balance` as the text it is (never `Number(balance)`). `krtu.economy.keptInventory()` is the device's copy for offline showing (`stale: true`: never decide anything from it) and `onChanged` tells when a server answer replaced it. Fill a slot with tokens through `krtu.economy.fillSlot(index, itemKey)` only. A web game cannot start a real-money purchase; show the catalog's `unavailable` reason. A purchase with status `NOT_COMPLETED` shows "Not completed, contact support" with its `supportUrl`.
- Announcements: at the main menu after a cold launch call `await krtu.announcements.popup()` once; with pages, open one window with `krtu.announcements.openWindow(pages)` (a carousel of the pages, never one window per announcement), call `screen.show(id)` when a page becomes the current one, `screen.close()` on any close, and for a button `const action = await screen.press(id)`: open `action.target` only when it is not null (else show "This announcement is no longer available"). Never show a window during play, a loading screen or a purchase; a gate screen (update, maintenance) always comes first. Ask again only at a natural pause (back to the main menu). The "Announcements" section: `await krtu.announcements.inbox()` + `openInbox(items, {stale})`, the badge from `krtu.announcements.unreadCount` / `onChanged`. Body text is plain: keep line breaks, no markup.
- Crash reports: the SDK reports the errors the page does not catch by itself (turn that off with `captureCrashes: false`); call `await krtu.reportCrash(error)` for one the game caught but wants seen. Pass `crashCanvas: () => canvas` to `initialize` so a crash carries a picture of the screen and the last seconds as frames (a WebGL context may need `preserveDrawingBuffer: true`). Outside a browser nothing is caught for you: call `reportCrash` yourself. At start, `krtu.crashedLastTime` is set when the last launch ended without closing in front of the player: offer "what happened?" with `reportBug({ category: 'CRASH', … })`, and start in a safe mode when its `crashLoop` is true. `onCrashFixed` tells a fix once. Do not add your own `window.onerror` reporting.
- Waiting refusals: what is queued (events, bug reports, crash reports, saves, progress) is never dropped while a refusal can lift (`app_suspended`, `account_merged`, `account_merging`, `sanctioned`, `account_deletion_pending`, `switched_off`, `module_disabled`) or while the credentials fail: it waits on the device and goes out when it can (15 minutes later, or after the server's Retry-After, and at the next launch). Only a refusal of the item itself, or a deleted account (`account_deleted`: the player signs out with reason `account_deleted`, and what waited for them is dropped), lets it go.
- Account changes: `onIdentityChange` also tells `{ type: 'merging', state: 'started' | 'ended' }` once per episode while the server answers `account_merging`: show "your account is being merged" and let the game go on.
- First launch: with `"firstLaunch": "online"` in `krtuworks-config.json`, `krtu.startup` is `first_launch_offline` when the very first launch (no player, no config ever kept) cannot reach the server: show "connect to play". It turns `ready` once the server answers (`onStartupChange`). Without that setting it is always `ready`.
- Levels and deaths (`krtu.level.*`, `death`) are for games only; in an app they do nothing.
- Time heat map: call `krtu.samplePosition({ space: 'world', area: scene, x, y, z })` as often as you like (every frame is fine); the SDK sends at most one `position_sample` per `positionSampleSeconds` (default 10, an `initialize` option) of active play. Do not throttle it yourself.
- Cloud files: `krtu.files.save(slot, bytes)` and `krtu.files.read(slot)`. A save conflict (`file_conflict`) carries the current version: let the player choose, do not overwrite. A SETTINGS or DEVICE_SETTINGS save (one that names no `base`) is sent at most once every 30 seconds per slot with the newest content winning (an older one still waiting ends with `save_replaced`), and at once when the page is hidden or `shutdown()` runs; a `too_many_writes` answer is tried again after its Retry-After. A guest's data and deletion: after `account_deletion_pending` the game can offer `cancelGuestDeletion()` or `guestDataExport()`.
- Check `krtu.gate()` at start: it tells about maintenance and a required update.
- Ready-made screens: `import { createUi } from '@krtuworks/sdk/ui'`, `const ui = createUi(krtu)`, then `await ui.ensurePlayer()` before the game starts instead of calling `signInAsGuest` yourself. It shows the age and terms screen for a new guest, keeps a player under 13 offline, finishes a sign-in the page came back from, and never throws: it answers `signedIn`, `redirecting` or `offline`. Save with `await ui.save(slot, bytes, { base, name })` to let the player choose when another device saved first; a `kept: 'there'` answer carries the other save's bytes, which the game loads. Put `<krtuworks-sign-in>` and `<krtuworks-account>` where the page wants them. Announcements: `await ui.showAnnouncements()` at the main menu of a cold launch or a natural pause (the launch window, nothing when there is no page), `await ui.showAnnouncementInbox()` from the game's "Announcements" menu entry (show `krtu.announcements.unreadCount` on that entry); both answer the pressed button's action or `null`: a `deeplink` target is the game's to follow, a `url` is already open. Size with `createUi(krtu, { scale })` (1 = the size made for 1280x800; the text never goes under the Steam Deck minimum) and colours with `theme: 'dark' | 'light' | 'auto'` or the `--kw-*` CSS variables; sentences with `createUi(krtu, { texts: { 'age.title': '…' } })`; do not copy or restyle the screens' markup.
- Errors are `KrtuworksError` with a `code`. A network error does not lose data: the SDK keeps what it has and sends it later.
- Never put a server key or any other Krtuworks secret into app code. This package needs none.

## Verify
Run the validator against TEST. It checks the config, the build label and the platform, then makes a test round (sign-in, session, event, remote config, cloud save, progress, bug report, crash report) with the app's own setup:
```ts
import { validate } from '@krtuworks/sdk';

const report = await validate({ config, platform: 'WEB', build: '1.4.2', redirectUri: 'https://example.com/signed-in' });
console.log(report.ok, report.checks);
```
`report.ok` must be `true`. Each check is `PASSED`, `FAILED` (with `detail`) or `SKIPPED` (a module that is off, an app with no save slots or no achievements). A build whose report is not green is not released in LIVE. In a browser (the web client) the validator also needs an https `redirectUri`, one of the web client's registered return addresses.

## Server only: the bot pool (`@krtuworks/sdk/server`)

For a game's own Node server, never the browser or player build (the package keeps this entry off the browser). The app's server credential comes from `credential: { clientId, clientSecret }` or `KRTU_SERVER_CLIENT_ID` and `KRTU_SERVER_CLIENT_SECRET`.

```ts
import { createServerBots, BotDrawError } from '@krtuworks/sdk/server';
const bots = createServerBots({ slug: 'my-game' });
let drawId: string | undefined;
for (;;) {
  try { const { bots: drawn, available } = await bots.draw({ count: 4, exclude: busySubjects, drawId }); break; }
  catch (err) { if (err instanceof BotDrawError && err.retryable) { drawId = err.drawId; continue; } throw err; }
}
```
Repeating with the error's `drawId` returns the same bots (within an hour). `bot_pool_not_enabled` (403) is a refusal for good; `draw_id_expired` (409) needs a new draw. A pool smaller than `count` gives a shorter `bots` and `available`.
