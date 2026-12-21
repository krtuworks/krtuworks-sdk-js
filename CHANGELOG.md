# Changelog

All notable changes to `@krtuworks/sdk`. Versions follow semantic versioning; a breaking change is marked **Breaking**.

## Unreleased

## 1.3.0 - 2026-12-21

### Added
- `@krtuworks/sdk/server`: `licence(subject, { platform, proof })` answers `proof` (`LICENCE` or `DEVICE`): the platform proves the player plays where they say, by their own licence (Steam) or by a device attestation of a genuine copy (iOS App Attest, Android Play Integrity; the phone packages make that proof, this package does not). A platform nothing proves is `platform_not_provable`; the reasons of a device proof are `app_not_genuine`, `not_from_store` and `device_not_genuine`.
- `@krtuworks/sdk/server`: `createServerPlayers({ slug }).standings(subjects)` reads the facts of many players at once (`POST /v1/apps/{slug}/players/standings`), in the order asked: `{ subject, found: true, accountType, sanction, testPlayer }` or `{ subject, found: false }` for a subject no player of the app has; a list longer than the server takes is refused `invalid_request`. `standing(subject, grantId)` also gives `testPlayer` (an answer without it is `invalid_response`).
- `krtu.studioServer`, for a game that runs its own server: `token()` is the narrow token of the player now (a short-lived token made for the studio's server, never the player's own access token; kept per player until 30 s before it ends, one request at a time, dropped when the player changes, signs out, is merged or deleted); `request(url, { method, headers, json, body, owner, timeoutMs })` calls the studio's server with the token of `owner` (default: the player now) and gives the answer whatever its status. Nothing is sent when the player is not `owner` and an answer that arrives after the player changed is dropped (`context_changed`); a 401 from the studio's server makes the next call use a new token and is not repeated by itself. The address is https (http for localhost only). `deviceProof(challenge)` signs a challenge of the studio's server with a key of this device (P-256, made on first use, kept under its own name, never sent to Krtuworks, and kept through sign-outs, merges and deleted accounts) and `deviceId()` is that key's thumbprint. `licenceProof()` gives a fresh licence proof of the running platform (`{ platform, proof }`, Steam: `{ steamTicket }`) for the studio's server to pass to Krtuworks; it asks the new `licenceTicket(identity)` option for the platform's ticket and throws `licence_proof_unavailable` on a platform without a licence ticket.
- `PlatformDescriptor.licenceProof` (`{ identity, field }`): how a platform's ticket becomes a licence proof. A platform that reads licences with a ticket must name it (a test checks the table).
- `@krtuworks/sdk/server`: `verifyPlayerToken(token, { audience, slug, environment })` checks a player's narrow token on the studio's server (ES256 signature against the Krtuworks ID key set, which is read once and again at most every 30 s for an unknown key id; type, issuer, audience, expiry with 5 s of skew, app and environment) and gives `{ subject, grantId, username, picture }`; `createServerPlayers({ slug })` has `standing(subject, grantId)` (the sign-in still stands, the account type, any sanction) and `licence(subject, { platform, proof })` (whether the player holds the game's licence on the platform), both with the server credential like `createServerBots`.
- Items that pay instead and named seasons: a catalog item line carries `contents[].ifOwned` (`{ currency, amount, name }`: what the player gets instead of the item when they already hold it for good, null on a line without one), a purchase's currency entry carries `granted[].insteadOf` (the item whose line paid it, null otherwise), a season carries `name` (in the SDK's `locale`, the English one where there is no translation) and `theme` (an opaque key, or null), and `krtu.economy.inventory()` sends the SDK's `locale` with the read.
- No change to the package: tabs of one origin already take turns at the identity lock through Web Locks (`krtu:<clientId>:identity`); the Unity WebGL build now takes the same lock under the same name.
- A subscription product's state can be `TRIAL_NO_ACCESS` (`CatalogSubscription.state`; `SUBSCRIPTION_STATES` lists them all): a store free trial whose product gives nothing during the trial, with no access and `accessUntil` null.
- `krtu.startNewGuest()`: after `signInAsGuest` is refused with `device_key_refused` (the server would not open this device's guest, for any reason but a deleted account) the ready-made screen offers trying again, a Krtuworks ID, or starting again as a new guest; `startNewGuest()` is the last one (the key is dropped, the next guest starts at the age screen; the old guest stays on the server and what the device kept for it stays on the device).
- The platform table (`registerPlatform`, `platformOf`, `platformNames`, `PlatformDescriptor`): one row per platform (name, kind desktop/phone/console/web, how it signs in, whether it gives a ticket, whether the server reads its licences). The SDK asks a row for a trait and never compares a platform's name (a launch reads the licences of a platform whose row says so, and the validator knows the registered names); a platform nobody registered is refused by the validator and reported as itself. `Platform` and `LinkPlatform` accept any registered name.
- Slot groups: an app has several banks of loadout slots. `EconomySlot.group` names the group of a slot, `EconomyInventory.slotGroups` lists every group with its capacity and slots (`slots` stays the `default` group's), and `krtu.economy.fillSlot(index, itemKey, group?)` fills a slot of another group. A slot is its group and its number, so slot 1 of two groups are two slots with their own pending fills (the kept record names the group; a record from before groups is the default group's). The default group's fill is sent as before.
- A currency line of the catalog carries what it gives: `contents[].currency` and `amount` (`kind` `CURRENCY`, `item` empty), null on an item line; a `granted` entry of a purchase carries `qty` for an item entry and `currency` and `amount` for a currency entry.
- Season tracks: `krtu.economy.inventory()` carries `seasons` (the running season of every track, null between two seasons of a track) and `currentSeasons` (their keys) next to `season`, which stays the main track's. A catalog product answers `seasonTrack`.
- Leaderboards that start over every day, week, month or season: `getLeaderboardEntries(key, { period })` reads a finished period's top 1000 (a period from `getLeaderboardPeriods(key, { limit, offset })`, the latest first, with how many rows each held); without `period` it reads the current one. A board that starts over says so (`reset` on `getLeaderboards()`, `resetKind`, `allTimeKey` and `period` on its entries); a finished period's rows carry `deleted` (a deleted player: show "Deleted player", `name` and `subject` are null). `submitScore` is unchanged: the server picks the period and also writes the board's all-time board. A board that never starts over answers exactly as before.
- `krtu.platformLinks`: `list()` reads the platform accounts (Steam, iOS Game Center, Android Play Games) the player mirrors with in this app, each with its state and the player's consent; `consent(platform, platformAccountId, allow)` gives the player's answer for one waiting for it, and `remove(platform, platformAccountId)` removes it from every app of the player. Consent and removal name the open session; a web session shows no platform account, so the server refuses them `platform_account_not_verified` for one it did not show. Without an open session they throw `session_not_open` and send nothing.
- Ad formats app-open and banner, and an ad network per placement: a placement in `krtu.ads.status()` carries `network`, `unit`, `intervalHours` and `unsupported`. `krtu.ads.capabilities()` reports what the build can show (a browser: nothing, `{ platform: 'web', networks: [] }`), and the status read sends that report so every placement of a browser is `unsupported` and not available. `krtu.ads.moment()`, `showRewarded()`, `showBoost()`, `appOpen()` and `showBanner()` throw `platform_not_supported` in a browser like the other calls that show an ad.
- `ads` in the module switches; with it off `krtu.ads.status()` throws `module_disabled` and sends nothing.
- `krtu.ads.status()`: whether the player is shown ads (`enabled`, `platformEligible`, `adMode` [`OFF` under 13 or unknown age, `NON_PERSONALIZED` for 13 to 17, `STANDARD`; a missing or unknown value reads as `OFF`], what exempts them, the placements and the boost offers). A web game shows no ads and claims none.
- Purchases of a mobile store: `purchase.status` can be `AWAITING_STORE`, `purchase.store` names the store and its product, `purchase.duplicate` says what is done about a product sold twice. A catalog product priced by a mobile store has `price: null`, `priceSource: 'STORE'` and `store: { productId }`; `unavailable` can be `store_not_configured` or `store_sku_missing`. `purchase.steamOrderId` is null for a mobile store order. A web game still cannot start a real-money purchase.
- The player's ordered orders (products the studio prepares by hand after payment): `krtu.economy.orderedOrders()` lists them (`OrderedOrder`: `payment`, `right`, `preparation`, `stage`, `publish` as the server names them, a value this SDK does not know stays its own string; `readyOn`, `estimatedReady`, `choices`, `refundPage`, `refundConsent`), `chooseOrdered(id, 'WAIT' | 'REFUND')` and `setOrderedRefundConsent(id, consent)` answer `{ changed, order }`, and `reportOrderedRefundPage(id, 'OPENED' | 'SUBMITTED' | 'CANCELED')` reports the store's own refund sheet, which the game opens itself. `ORDERED_CHOICES` and `REFUND_PAGE_EVENTS` list the values; one outside them throws a `TypeError` and nothing is sent. The server's refusals come through with their code: `choice_not_offered` (`details.choices` names what is open), `consent_not_asked`, `refund_page_not_used`, `refund_page_not_open`, `preparation_not_found`.

### Fixed
- `ready()` waits for the arrival of a sign-in whose notice the identity listeners had not heard yet. A sign-in's notice waits for an identity section open elsewhere (a guest sign-in the launch retries, a refresh); `ready()` could return before that notice started the arrival, so the session, the licences and the queues of the new player were not done yet.
- One `ready()` also waits for the arrival of a sign-in that the work it waits for makes: a guest the launch's settle makes (one the server could not make on an earlier launch) chains its arrival after that settle while `ready()` already waits, and `ready()` returned before it (the licences not yet heard). It now waits until a round of the wait ends with no new notice told and no new arrival chained.
- An inventory read in another language never returns the wrong language's season name beside a fresh balance: the kept copy holds the season names of every language an answer was read in (each with the request it came from), the money stays the newest request's, and a call (or a later read) in a language gets that language's name, none when it was never read in it or the season changed since.
- A choice to start a new guest from an old refusal screen no longer drops a key that was tried after that refusal: every attempt to open a guest is counted in the key's own record before the server is asked (a store that cannot take the count stops the attempt), `device_key_refused` carries `details.keyAttempt` beside `keyThumbprint`, and `startNewGuest(refusedKey, refusedAttempt)` drops the key only while the device holds that key at that count; an unknown count or an unreadable store keeps the key.
- Erasing an account is not finished until the permanent mark for other clients is in the store (written and read back, tried again after the parts): if it is not, the erasure note stays and the next start finishes it, and the start sweep now runs after the note's erasures, so a second client's late write is removed.
- The save counter of a lane (`uploadOrder:` with the player inside the key) is listed with its reader in the one owner-key list: erasing and the start sweep remove it, and one player's cleanup leaves another player's counter.
- A second client on the same store (another tab) is told of an erased account: erasing leaves a permanent mark in the store (named by a hash, so the store keeps no id of the account) before it deletes anything, and a write for that account made by another client takes itself away once it lands (the other client then counts the account as deleted, as if the server had said so); before, a write that client held while the first erased landed afterwards and stayed until that client heard of the deletion itself. A start deletes what a client that died left for an erased account. The key families that belong to one player are listed once (`ownerKeys.ts`), and a test fails while an owner of a player's data deletes a key that list does not know.
- The package ships no store that two processes can share (IndexedDB is the browser's, tabs take turns through Web Locks; `memoryStore()` is one process), so a read-then-write section of a queue needs no cross-process lock here; a custom store two processes share must be made safe by the app.
- Erasing a deleted account waits for the writes of that account that are under way and drops what is written for it afterwards (a save still being numbered, hashed or stored, a queued event, a report, the mark that a save was sent): before, such a write could land after the erasure had reported done and stayed on the device, also after a restart. A save of an erased account fails with `account_deleted`; the next player's save of the same slot name is untouched.
- A guest sign-in that persisted its session no longer fails afterwards: what followed the stored session (reading the device key again to remember which key opened the guest) could throw and lose the `guest` event for good. The tokens are the commit point: the call returns the player and the app is told once, whatever the store does next.
- A new-guest choice from a stale refusal screen is judged by a count the store keeps with the key for every client of the device (the attempts made with the key), not by what one client remembers: a key another client opened and signed out of is kept. A client that failed its first attempt keeps the key it was refused for until it drops it, so a retry without a key never drops another guest's newer key.
- A sign-out sends the revocation of the refresh token under the identity lock, and a sign-in exchanges its code under it: a sign-in of the same account cannot complete between the check and the answer, so the revocation can no longer end the grant a newer sign-in lives on. A sign-in that follows a sign-out waits for the revocation's answer (at most the request time limit).
- The erasure note (the list of accounts whose data is being erased) is changed under the origin-wide lock: two tabs erasing two accounts never lose an entry or bring a finished one back.
- A late `account_deleted` for the player this instance still plays, after another tab or process moved the store to someone else (or signed out), now erases that player's data on the device, ends the player here, tells the game once and follows the store. Before, the data stayed for good and its queues never sent again.
- A guest carried into a sign-in waits for the merge check by what the sign-in carried (the guest the key belongs to), not by what the store held when it finished: a second tab signing in meanwhile no longer makes the guest miss the wait. A sign-in whose proof key belongs to another guest than the one playing, or whose key changed meanwhile, does not start (`context_changed`).
- A sign-out whose flush overlaps a new sign-in of the same player no longer revokes the old refresh token: the server ends the whole grant, which the new session lives on. A sign-in of another player still revokes.
- A finished sign-in takes up the account's tokens before it writes its meta record; a record the store refuses is owed and written with the next meta save, instead of losing the tokens of a spent code.
- The ready-made guest screen ends in an error screen, never in a throw, when the store refuses to drop the refused key on "start over".
- A sign-in that did not carry the guest (a sign-in with `carryGuest: false`) no longer leaves it waiting for a merge: only a guest the server was sent with the sign-in waits. Playing as that guest again keeps its device key; before, the next arrival dropped the key of the guest who was playing.
- A new-guest choice made on a stale refusal screen no longer drops the key of a guest another client opened with it since, or of a guest signed in with it; `startNewGuest()` does nothing while a guest is signed in (sign out first), and a successful sign-in clears the remembered refusal.
- A sign-in cannot start while the guest it would carry has no key (`guest_carry_failed`); before, it started without the guest and left its progress behind.
- A sign-in the player starts while a guest is being made in the background now stops that guest (`context_changed`); before, the guest could still be used and the sign-in went without it.
- The terms screen sends the new terms only after an explicit accept; any other answer (also a dialog the game closed) ends offline with nothing granted.
- `created` on the guest event is read from the token answer's `created` (the server says whether this call made the account); an answer without it (an older server) says false. Before, it was true for a key whose first answer was lost.
- The merging state belongs to one player: another player does not start with it.
- Finishing a sign-in that turns the guest into a Krtuworks ID stores the account's tokens first and removes the guest key after; a key that cannot be removed now is removed before the next guest operation and never costs the player the sign-in.
- A late `account_deleted` answer for a player who already left the device erases what the device kept for that player (the player who plays now is not touched and is not told of a sign-out).
- A guest whose refresh finds the account deleted ends with `account_deleted` (before: `signed_out`), as the Unity and Unreal SDKs already did.
- A guest left without its key is told it is signed out, not the grant's own sentence.
- A new-guest choice made on a refusal screen that stood open while another client of the same store already started a new guest no longer drops that guest's key: the refusal names its key (`details.keyThumbprint`), `startNewGuest(refusedKey)` drops only that key and otherwise changes nothing (a call without a key is about the key of the last refusal that client threw; only a client that never saw one drops whatever key the device holds), and the ready-made screen passes it.
- The age answers given with a call that finds the device's guest deleted now survive a store that refuses the key's removal, or a deletion note that cannot be saved, together with a failed network call; the next call without answers makes the guest.
- Opening the SDK on a device that holds a deleted guest no longer removes a guest another client of the same store signed in a moment before: the stored identity is read, judged and removed under the same lock the sign-ins write under.
- A guest sign-in that finds the device's guest deleted keeps the age answers given in that call before it asks the server again, so a short network failure followed by a retry without answers still opens the new guest. The previous guest's answers are never reused.
- `signInAsGuest()` taking up a guest another client created now counts as a sign-in change like any other: the player, the session owner and the identity-changed event all follow. A client already running as that guest hears nothing.
- The cleanup a deleted guest leaves behind touches only what belongs to that guest: the device key goes only while the store still holds the key the deleted guest signed in with, the kept age answers only while they are the ones kept then, and a stored token record only while it is the ended session's. A token write or removal the store refused is made again only while the store still holds what it was to replace, so another client's newer guest (or a newer token generation of the same player) is never overwritten or removed. A deleted guest is told to the game once however often its cleanup is tried; a later guest that is deleted gets its own event.
- A guest the server says is deleted ends in the running game even when the store refuses part of the cleanup: the player is empty and `signed_out` comes once, whatever fails (the device key, the kept age answers or the stored tokens). What the store refused is dropped again before the next guest call and is never forgotten. The same holds for a merge: the player ends even when the store refuses to record the merge check, which is written with the next save.
- A refresh the server refuses as `account_deleted` for a Krtuworks ID account ends the sign-in as a deleted account (the app is told with the subject, so the device erases what it kept for it), as the Unity and Unreal SDKs already did.
- What the device keeps for a deleted account is erased for good: a durable note names the account first, every part is erased on its own (a part that fails does not stop the others, and every key of a part is tried), the note goes only when all parts are done, and the next launch finishes what is left. A store that refuses a key once, or an app closed in the middle, no longer leaves the account's data behind; another player's data, and the data of a new sign-in of the same person (a new account), is never touched. The identity of the deleted account stays on the device until the note is written: when the store refuses the note, the session ends in memory as usual (the game is told once) but the stored tokens or the device key stay, so the next launch is told `account_deleted` again and erases again; until then a new guest cannot start in this launch (`signInAsGuest` answers `device_key_refused`, `startNewGuest` answers `storage_unavailable`). A note the store refused is written again once the parts have been tried. A launch never plays a subject the note names (its identity is removed again), and the note stays until every part is erased, also when that subject is the player who plays now. The device keeps the note or the identity of the deleted account until its data is gone: another account that signs in while the store still refuses the note plays from memory and is written to the store once the note is (tried again at every read of the stored tokens), so the stored identity of the deleted account is never replaced first. Limit: a store that refuses the note and then the process ending with the tokens already unreadable (a refresh the store did not take) leaves nothing to repeat from, and the account that signed in meanwhile is not stored until the store takes the note.
- The stored identity of a deleted account (its tokens and, for a guest, its device key) is the last part of its erasure: the note goes only once it is removed too, and a launch never plays a subject the note names, or one whose note cannot be read.
- Cloud saves are ordered by a persistent counter per player, slot and device, never by the device clock: a clock set ahead and corrected when the network returned could delete the newer save and upload the older one. A save waiting from a version that did not number its saves counts as older than any numbered one.
- A guest the server says is deleted (`account_deleted` on its device key) drops the key and everything the device kept for that player, tells the game (`signed_out`, reason `account_deleted`) and starts again at the age screen. Any other refusal of the key never drops it.
- A text cut to a limit (error messages, fingerprints, log lines, a bug report's description and level, the crash question) is cut on characters, never between the halves of a pair; a half pair and a NUL are replaced or dropped, because the server refuses them for good.
- An event batch the server refuses with a 500 over and over is cut in two to find the event it chokes on: the events behind it go, the one event is given up only after the server answered other batches, and a server that is simply down costs no event.
- A window or section opened with a controller button held no longer throws and leaves a dead full-screen layer; a page withdrawn while on show is replaced by the page now in its place (seen, its button works) and the window no longer jumps to the first page; a check that found nothing new no longer redraws the window or section (scroll and focus stay).
- The IndexedDB connection is opened again after the browser closed it (a failed open is not kept either), and a write is saved only when its transaction is complete (a full disk is an error, not a save). Tokens a store refused to take stay in memory and are written again, so a spent refresh token is never the one this session holds.
- A call is given time for its body (a 30 MB save no longer ends at 30 seconds) and for an answer that announces its size.
- What the device keeps for a player (the economy copy and pending fills, presence, licences, levels, the statistics choice, link reminders) goes with the account when it is deleted. Every owner of such data is one entry of one list and says what it does at the first player's start, at a merge and at a deletion.
- `StoreName` is open: a store the server names that this version does not know is passed through as it came, with the two known ones kept for completion.
- A guest whose refresh is refused keeps its sign-in until the device-key grant has answered: no network, a server error or a rate limit at that moment no longer loses it in silence, `account_merged` from the grant tells the game `merged`, and `app_suspended` from it keeps the tokens as a refused refresh does.
- A sign-in record without a start time is swept (and cannot finish a sign-in), a launch record without a heartbeat time is judged over, and a token answer whose access token is empty is refused.
- Waiting events are stored one record per write: while offline a write costs what it adds, no longer a rewrite of the whole waiting queue (up to 20 MB) once a second. Records of one size are merged eight at a time, a crash between two writes loses nothing (an event may go twice, the server counts it once) and two tabs writing together keep every event. A queue an earlier version left on the device is read as before.
- A bug report, a crash report and an announcement event the server refuses with an error of its own over and over no longer block the ones behind it: fewer go in one request, the refused one goes last and is given up only after the server kept taking others, so a server that is down loses nothing. A progress op (stat, achievement, score) refused so goes behind the others and is never given up: it is tried again after a growing pause (up to an hour), when the network comes back and at every launch, and it never shows in the refusals.
- The announcement window and section no longer jump back to the top or lose the focus when a background check finds nothing new (only what is drawn counts as a change), and the keys they use (arrows, Escape, Tab) no longer reach the game under them.
- Identity changes are told to the app after the identity lock is released, in the order the state changed, one at a time: a handler that signs in or out, or causes another change, hears the changes in order and never gets one ahead of the one it is handling. The sign-out notice was told while the lock was held, and a newer sign-in still never gets a late sign-out after it.

### Changed
- **Behaviour change:** `signInAsGuest({ birthDate })` without `acceptedTerms` is refused with `birth_date_required` and sends nothing. Before, the SDK filled in `CURRENT_TERMS` itself and the server wrote an acceptance the player never gave. Pass the terms the player accepted on the screen (the ready-made screen already does).
- `crashedLastTime` carries `late`: a relaunch within 30 seconds of a crash sees the crashed launch still alive, so it is judged again once its time is up, in the same run. Its out-of-memory report and the loop count are made then, `onCrashedLastTime` listeners are told with `late: true`, and the ready-made "What happened?" question is not asked about it (the start has passed); a crash the start already knew stays what `crashedLastTime` says.

## 1.2.0 - 2026-12-06

### Added
- Economy (`krtu.economy`): `inventory()` reads the player's slots, waiting slot items, wallets, owned items and season and keeps a copy on the device; `keptInventory()` gives that copy marked `stale` (for showing only); `onChanged(listener)` is called each time a server answer replaces it. Answers are kept in the order their requests started: a late answer to an older read never takes back a newer balance or slot. Balances are decimal text: show them as they are and never do arithmetic on them as numbers. Requests that overlap, even from two clients sharing one store, make the copy read again, and an answer whose balance may be the older one is reported as stale until that read has answered. An answer to a read during which a fill succeeded may predate the fill: it replaces nothing and leaves the copy marked to be read again until a read that started after the fill has answered.
- `economy.catalog()`: every product with its contents and why it cannot be bought here (`unavailable`). A web game has no real-money purchase: every product answers `platform_not_supported`.
- `economy.purchase(id)` and `economy.purchases({limit})` read the player's purchases. A purchase whose status is `NOT_COMPLETED` was not completed: show the player its `supportUrl`. A status this SDK does not know is passed on as it came.
- `economy.fillSlot(index, itemKey)`: buys a slot item with currency into an empty slot, for the slot version the inventory showed. A repeat of a fill whose answer was lost is charged nothing (`replayed`). On `slot_version_stale` the inventory is read again before the error reaches the game. A fill that may have reached the server (a cut or missing answer, a timeout, a 5xx) marks the kept copy to be read again and counts as a write for the reads in flight, as a successful fill does; the mark clears only with a read that started afterwards. A refusal the server answered (4xx) does not. A read's answer and the check whether a fill finished during it are now decided in one step, so a fill that finishes just then can no longer let an older answer replace the newer copy.
- A fill whose answer was lost is sent again by the SDK itself, with the same request id, slot version and item, until the server's terminal answer is known: it answers the stored result when it processed the first send (charged once, `replayed`) and performs the fill when the first never arrived. A refusal (4xx) ends it. The fill stays pending per player and slot (dropped when that player signs out); a second `fillSlot` of the slot joins it, another item waits for it. Until it ends, no read of the inventory is taken as fresh (`stale` stays true, the copy stays marked), so a read that found the slot empty before a late commit is never shown as current. If the repeats run out, the error reaches the game and the next `inventory()` or `fillSlot` of the slot sends it again.
- A slot fill is written to the store before its first send and removed on the terminal answer, so a closed tab or a killed process before any answer leaves it: the next start (or the next `inventory()` or `fillSlot` of any client sharing the store) sends the same request again if it is younger than 10 minutes (`pendingFillMaxAgeMs` option); an older one is dropped and the inventory is read for the server's truth. While a fill is pending its slot has `pendingFill: true` (in `inventory()`, `keptInventory()` and `onChanged`) so the game can show "result pending"; no read is fresh until it ends.
- A pending fill's age limit (10 minutes, `pendingFillMaxAgeMs`) is checked before every send of the repeat loop, not only when the record is opened: a fill that would be sent after the limit ends with `fill_expired`, its record is removed and the inventory is read for the server's truth. A record dated in the future (the device clock was set back) counts as expired. The choice of a slot's fill and the claim of its record are one step under the store lock: two clients sharing a store never send two fills for one slot; a fill of another item waits for the pending one and never replaces its record, one of the same item joins it.
- A fill that ends with `fill_expired` reads the inventory once, independently and without sending the fill again, so `onChanged` receives the server's state; the error is the same, and if that read fails the copy stays marked stale.
- `purchases` in the module switches.
- Announcements (`krtu.announcements`, the `announcements` module): `popup()` gives the window's pages for a cold launch (the launch's own read, if it answered within 3 seconds; never from the copy; nothing while a gate screen is up, offline or with the module off) and, at a later natural pause, only announcements that were not a page yet in this launch. `inbox()` gives the "Announcements" section, revalidated with its ETag (a late answer to an older read never brings back what a newer one removed); offline it is the kept copy marked `stale`, without what passed its own end, and nothing once older than the server's `offlineDays`.
- `announcements.unreadCount` and `announcements.onChanged(listener)`: the section's unread badge (0 while the module is off).
- `markOffered(ids)`, `markSeen(id, surface)`, `click(id, surface)` and `close(ids, surface)` record what the player did. They wait on the device and are sent with the rest, in pieces the server allows, one request at a time; a close or a click is never dropped for room, and only the pages the player looked at are closed. Each event carries the player's statistics choice and its version as this device last read it (unknown counts in no statistics).
- `openWindow(pages)` and `openInbox(items)` give an open screen (`AnnouncementScreen`) that checks its announcements while it is open (a withdrawn, scheduled, ended or hidden one leaves, a changed one updates, one that could not be confirmed keeps its place with its button off) and asks the server before a button opens anything (`press(id)`: at most 2 seconds, the current target; a screen gives at most one action and closes with it; a press before the screen's first check waits for it, then carries on; a press the server does not answer in time leaves that announcement's button off, `uncertain(id)`). `confirmed(id)` tells whether the screen's check has confirmed an announcement. `check(items)` asks the same for a screen the game draws itself.
- `announcements` in the module switches; `flush()` results and `waiting()` count the announcement events.
- Ready-made screens: `scale` option (`createUi(client, {scale})`, `domHost({scale})`, `defineElements(ui, {scale})`) sets their size: 1 is the size made for a 1280x800 screen. A page can set `--kw-scale-px` instead; `scaleUnit(scale)` gives its value. Whatever the scale, the smallest text never goes under the Steam Deck minimum (`UI_MIN_UNIT_PX`, `DECK_MIN_TEXT_PX`).
- Ready-made screens: `theme` option (`dark`, the default, `light` or `auto` for the device's), behind the page's own `--kw-*` values.
- Ready-made announcement screens: `ui.showAnnouncements()` opens the launch window (one window, its pages a carousel with arrows, dots, swipe, arrow keys and LB/RB; one close: ×, Esc or B; each page's one button) and `ui.showAnnouncementInbox()` the "Announcements" section (the list with unread ones marked, one announcement read in full, an offline copy marked "May be out of date" with its buttons off). Both give back the pressed button's action: an https address is already open in the browser, a deep link is the game's to follow. The window takes each page's height up to the screen, waits up to 3 seconds for the first page's picture, ignores A and Enter for half a second after it appears, shows controller glyphs only after controller input, and greys a button with "May be out of date" when the server does not answer. A game that draws its own screens passes `announcements` and `announcementInbox` in its `UiHost`.
- `@krtuworks/sdk/server` (Node only, never in the browser or player package): `createServerBots({ slug, credential? })` draws bots from the bot pool with the app's server credential (`credential` or `KRTU_SERVER_CLIENT_ID` and `KRTU_SERVER_CLIENT_SECRET`; an explicit one wins). `draw({ count, exclude?, drawId? })` gives `{ drawId, bots, requested, available }`; every error is a `BotDrawError` with the `drawId` of the draw, so a call that got a network error or a 503 is repeated with `drawId: error.drawId` and returns the same bots.

### Fixed
- Ready-made screens (`@krtuworks/sdk/ui`) were drawn at fixed sizes, so on a Steam Deck (1280x800) their small text (dates, labels, the "Newer" tag, the account chip's second line) was 11 to 13.5px, under Valve's Deck Verified minimum. They now grow with a landscape screen like a game's interface (the same proportions at 1280x800, 1920x1080 and 2560x1440) and with the width of a portrait one. On phones the sizes stay, except the smallest texts, now 14px. The smallest text is 17.5px at 1280x800.
- The estimate of the server's clock no longer goes backwards: an answer to an earlier request that arrives after a later one's no longer replaces the offset the later one taught (it made offline expiry and copy age read late by the network delay).

## 1.1.1 - 2026-12-04

### Changed
- No change in this package: the SDK packages share one version, and this one fixes the Unity package.

## 1.1.0 - 2026-12-02

### Added
- Crash reports (the `crashReports` module). Errors the page does not catch (`error`, `unhandledrejection`) are reported by the SDK; `reportCrash(error, {handled, level, position})` reports one the game caught. The crash itself (its type, message, stack, device, memory, build) always goes; the level, the place, the last events and log lines only while the player's statistics are on. A report waits on the device and is sent when it can be, like a bug report.
- `crashCanvas` option: with the game's canvas a crash report carries a picture of the screen and the last 15 seconds as small frames, while the player's statistics and the studio's crash media are on. A frame older than 15 seconds (after time in the background) is left out, and so is a picture drawn while another player signed in.
- Hangs: a main loop that stops for the studio's threshold (5 seconds by default) while the page is in front is reported.
- `crashedLastTime`: how the last launch ended when the page ended in front of the player without closing; reported as out of memory when the heap was at its limit, and `crashLoop` when two launches in a row ended so within their first 30 seconds.
- `myCrashes()` and `onCrashFixed(listener)`: the player's crash issues and the build a fix shipped in, told once.
- The validator sends a test crash (`crash_report`).
- `crashedLastTime.subject` and `crashedLastTime.sessionId`: the player and the session of the launch that ended (null when there was none).
- `reportBug({crashSessionId})`: names the session that ended in a crash a report is about; the crash's issue lists it.
- Ready-made screens (`@krtuworks/sdk/ui`): after the game closed unexpectedly in front of the player, the next launch asks in a corner what they were doing; the answer goes as a `CRASH` bug report. Once per crash, not in a crash loop, not while bug reports are off. Turn it off with `askAfterCrash: false`; a game drawing its own screens gets it by giving its host `askCrash()` (and `notice(text)` for "Sent. Thanks.").

### Changed
- A new guest accepts the current terms `TERMS:v1 PRIVACY:v2` (the Privacy Notice's version 2). A new guest of an earlier SDK version is refused with `terms_required`, which names them; a device that already played is not asked again.
- The validator's `sentry` check is now `crash_report`.
- `flush()` also sends crash reports (`SendResult.crashes`), and `waiting()` counts them (`crashReports`).

## 1.0.24 - 2026-11-29

### Changed
- No change in this package: the SDK packages share one version, and this one fixes the Krtuworks plugin for Unreal Engine.

## 1.0.23 - 2026-11-29

### Fixed
- Two calls to `myBugReports()` at once (in one tab or in two tabs of the same app) no longer tell `onBugFixed` the same fix twice.
- A statistics choice set with `setTelemetryOptOut()` in another tab is no longer undone by this tab's older read of the choice: the read that began before the choice leaves it alone.

## 1.0.22 - 2026-11-29

### Fixed
- A `myBugReports()` whose device record was read while the player changed no longer tells `onBugFixed` the first player's fix while the next one plays, and no longer counts it as told: the first player hears it when they are back. The call itself ends with `context_changed`.
- The statistics choice is saved on the device in order: a save started by an earlier read can no longer land after the player's newer choice from `setTelemetryOptOut()` (with a store that may finish writes out of order).

## 1.0.21 - 2026-11-28

### Fixed
- A statistics choice read from the device that came back after the player changed (or after the choice was set) is no longer applied: it could turn statistics back on for a player who had turned them off. This covers `getTelemetryOptOut()` and the read made when a player arrives.
- `setTelemetryOptOut()` keeps the choice with the player who made it: a player who signed in while it was being saved keeps their own.

## 1.0.20 - 2026-11-28

### Fixed
- A `signOut()` that finished after a new sign-in no longer tells `onIdentityChange` `signed_out` for it. The notice came after the old token's revocation, so it could reach the game while the new player was signed in, and the SDK then ended that player's session and forgot their choices (a player who had turned statistics off was counted again). It is now told as the old player is forgotten, before the new sign-in.
- A `signOut()` that met a new sign-in of the same player no longer ends that sign-in's session. 1.0.19 kept the new sign-in's tokens but still ended the session, which stayed closed until the next config refresh.

## 1.0.19 - 2026-11-28

### Fixed
- `signOut()` now signs out the sign-in it was called for. Before, a sign-in made while it was still sending the queue was signed out with it (another player, or the same player signing in again). That sign-in now stays, with its session; the earlier sign-in's refresh token is still revoked. A token refresh meanwhile is the same sign-in and is signed out as before.

## 1.0.18 - 2026-11-28

### Changed
- **Breaking** Without a `store` option and without IndexedDB (Node, React Native), `Krtuworks.initialize` now rejects with `store_required`. Before, it fell back to memory, which loses the guest's device key, tokens and queued data when the process ends. Pass a persistent `store`; `memoryStore()` stays exported for tests.

### Fixed
- Starting a sign-in for a playing guest whose proof cannot be made (offline, refused) now throws `guest_carry_failed` and starts nothing. Before, it went on without the guest and the guest's progress could be left behind. Retry, or sign in on purpose with `carryGuest: false`. A sign-out or another sign-in made while the proof is awaited wins: this sign-in then fails with `context_changed`.
- A 401 `account_merged` or `account_deleted` that answers the call retried after a token refresh now marks the identity, as the first answer does. Before, only the first answer was read.

## 1.0.17 - 2026-11-27

### Fixed
- The device description is now cut to what the server takes (OS and OS version 40 characters, model 80, GPU 120, language tag 35) before it goes out, and parts that are empty or out of range are left out. Before, a device model of more than 80 characters made every session open and every bug report be refused as a bad request.
- A stat or score reported while the SDK is still reading what the server taught it stays with the player who reported it. Before, a player change in that moment could file it under the next player.

## 1.0.16 - 2026-11-27

### Fixed
- A licence the server confirmed for one player no longer lands in the next player's licences when the player changes while the kept list is still being read, and a licence refresh answered after the player changed is dropped. `ownsDlc` could answer true for a DLC the new player does not own.

## 1.0.15 - 2026-11-27

### Fixed
- Switching the `sessions` module off, or the build off altogether (`ALL`), while the session open is still on its way now ends the session the late answer names and sends no heartbeat. Before, the late answer opened the session and it kept its heartbeats until a later config read. A failed open waiting for its retry stops as well.
- Switching the build off altogether (`ALL`) now also ends an open session at the next config read, as switching the `sessions` module off does.

## 1.0.14 - 2026-11-27

### Fixed
- A session whose open was still on its way when the player left or the SDK closed it no longer blocks the next one: a `start()` after the close opens a fresh session, and a late answer that belongs to nobody leaves the SDK retrying instead of without a session.
- A failed session open is no longer retried after the `sessions` module is switched off or the build is switched off altogether (`ALL`); it is tried again once sessions are allowed.
- Events refused because the app does not ship on the platform yet (`platform_not_registered`) are kept and sent again after the 15 minute wait, so they arrive once the platform is added. Before, the whole batch (up to 500 events) was dropped. The on-device limits (50 000 events, 20 MiB, 30 days) still apply.

## 1.0.13 - 2026-11-27

### Fixed
- Switching the `sessions` module on or off takes effect on the next config read, with no new build: on opens the player's session, off ends it and its heartbeats. Before, a game that started with the module off never opened a session after it was switched on, and an open session kept its heartbeats after it was switched off.

## 1.0.12 - 2026-11-26

### Fixed
- A page brought back with the browser's back button (from the back-forward cache) opens a session again. Before, leaving the page ended its session and none opened on the way back, so later play and events had no session.
- A level in play stays open while the page waits in the back-forward cache, so finishing it after coming back counts. Before, leaving the page told the level as quit and the later finish was lost. A page that goes for good still quits it.
- A page loaded in a background tab counts no active time until it is shown, and the time a page waits in the back-forward cache is not counted. Before, both counted as play, in sessions, level times and position samples.

## 1.0.11 - 2026-11-26

### Added
- `samplePosition(position)`: the game reports where the player is as often as it likes; at most one `position_sample` per `positionSampleSeconds` (default 10) of active play goes out with the seconds since the one before, for the time heat map.

### Fixed
- The `position_sample` event belongs to its own module switch, `positions`, as on the server, and only a game sends it. Before, the SDK counted it as one of the app's own events: with `customEvents` off it was dropped, and with `customEvents` on it was sent even while the server's switch was off.
- Node: awaiting a held settings save keeps the process running until the save goes (at most 30 seconds). Before, a script that awaited it could exit first, losing the save with the default memory store.

## 1.0.10 - 2026-11-26

### Fixed
- Two settings saves started back to back can no longer land in the wrong order. Before, a large save started first could be stored after a smaller save started later, because its order was taken only after its content was hashed; the older settings then replaced the newer ones on the server.

## 1.0.9 - 2026-11-26

### Fixed
- An A/B group's value (`value`) is used only while the `abTests` module is on; switching the module off now gives the config's own value. Before, the group's value stayed in force.
- A new player starts without the last player's A/B values and statistics choice. Before, after an account change `value` kept the previous player's groups until `refreshExperiments` ran, and a player with no choice kept on the device inherited the previous player's statistics opt-out when the server could not be asked. An A/B or opt-out answer that arrives after the player changed is not applied.
- `shutdown()` while a session open is still on its way no longer lets the late answer reopen the session or send heartbeats; the session the late answer names is ended.

## 1.0.8 - 2026-11-26

### Fixed
- A refresh the server refuses (a frozen app answers `app_suspended`) no longer deletes what is queued. Before, the refusal reached the queues as if the server had rejected the item, so waiting events, bug reports and saves were dropped. An error raised while the player's credentials are fetched or refreshed (`KrtuworksError.authLayer`) now keeps every queued item and backs the queue off.
- A save is kept on the device when the server refuses it for a reason that can lift: `account_merged` (it waits for `adoptWaiting` or `discardWaiting`), `sanctioned`, `account_deletion_pending`, `switched_off`, `module_disabled`, `app_suspended`. Before, any non-retryable refusal deleted the save. Events, bug reports and progress also wait on these refusals and back off 15 minutes (or the server's Retry-After) instead of retrying at once.
- A deleted account (`401 account_deleted`) signs the player out with reason `account_deleted` and drops what waited for them; before, the queues retried forever and the player stayed signed in.
- A transient `409 app_transferring` or `account_merging` on a bug report's screenshot keeps the screenshot for another try; before it was dropped although the report was accepted.
- A failed session open is tried again (growing wait, the server's Retry-After, the page coming back online, the next flush); before, one failure left the whole run without a session. An open in flight for another player is no longer handed to the player who replaced them.
- A remote config answer that is not a config (a 200 from a captive portal or proxy) is a failed fetch: the kept copy stays and nothing is stored. Before, it replaced the kept config with an empty one and switched every owner switch off.
- An open level attempt belongs to its player: after the player changes, `complete`, `fail` and the rest are not told under the new player. A level started before any player goes on to the first player.
- A guest's age answers are written under the identity lock, so a concurrent sign-in or merge can no longer be overwritten. A refused date of birth (`too_young`, `invalid_birth_date`) ends the stored request instead of being tried at every launch, and new terms alone (`acceptedTerms`) update a stored request.
- Events a refused store write took stay in memory and are written next time; before, they were lost.
- The event queue's 30-day limit, `Retry-After` dates and the conflict screen's "Newer" mark are read on the server's clock, not the device's. A device clock that was behind no longer drops events or steers the player to the cloud save.
- A save refused as `file_conflict` after a 202 carries the slot's current version (`details.current`), so `ui.save` opens the chooser.
- Sign-ins the player never came back to are swept from the store. The refusals kept for diagnostics (`progressRefusals`) are bounded at 100, and a bug report's wait entry goes with the report.
- A pending deletion and a deleted account have their own error screens (no retry loop): "cancel the deletion or download your data".

### Added
- Settings saves (no `base`) go out at most once per 30 seconds per slot, the newest content winning, and at once when the page is hidden or `shutdown()` runs; `files.flushWrites()` does it on demand. A `too_many_writes` answer is tried again after its Retry-After.
- `{ type: 'merging', state: 'started' | 'ended' }` identity change while the server answers `account_merging`.
- `"firstLaunch": "online"` in `krtuworks-config.json`, `krtu.startup` (`ready` | `first_launch_offline`) and `onStartupChange`; `krtu.serverNow()`.
- `KrtuworksError.authLayer`, `.waiting` and `.keepsQueued`; the `signed_out` identity change carries `subject` when the reason is `account_deleted`.

## 1.0.7 - 2026-11-25

### Fixed
- A bug report carries only its own player's recent events, log lines and frame rate. Before, after a switch to another account in the same run, the new player's report took the previous player's events and log lines too. What was recorded before anyone signed in goes to the first player, like the events queue.
- A different player signed in by another tab or instance sharing the same storage is now taken up like a sign-in here: the identity change is reported and a session opens for that player. Before, the SDK switched to that player silently. A plain token refresh by another tab stays silent.
- The events and log lines a bug report attaches are now limited in bytes, not characters, so a report in Chinese, Japanese or other multi-byte text stays under the server's size limit. Before, such a report could be refused as too large and dropped.

## 1.0.6 - 2026-11-25

### Fixed
- The save screens answer only for the player who opened them. Before, when the player signed out or another account signed in while the "which save to keep" screen was open, the choice and the save could reach the new account. Now `ui.save` and `ui.resolveMergedSaves` end with `context_changed` and nothing is saved.

## 1.0.5 - 2026-11-25

### Added
- Ready-made screens (`@krtuworks/sdk/ui`): `createUi(krtu)` and `await ui.ensurePlayer()` show the age and terms screen before a new guest, a screen for players under 13 (the game goes on offline and the screen is not shown again until their 13th birthday), the screen for newer terms, an error screen with Try again and Keep playing, and finish a sign-in the page came back from. `ui.save(slot, bytes, { base, name })` shows both saves when another device saved first and does what the player picks (`describeSave` adds the game's own chapter, play time or picture to each card). A guest gets the "link a Krtuworks ID" prompt in a corner when the SDK says it is time. `<krtuworks-sign-in>` and `<krtuworks-account>` are a sign-in button and an account chip with its menu. Colours, corners and font are CSS variables (`--kw-accent` …), every sentence can be replaced (`texts`), and a game that draws its own screens gets the same models through `KrtuworksUi` and its own `UiHost`.

## 1.0.4 - 2026-11-22

### Fixed
- A late `account_merged` answer for a player who already left no longer signs out the player who plays now. Before, when a call made for one account was answered after the player had switched to another, the new player's tokens were dropped and the app was told of a merge that was not theirs. Now only the merged player is signed out; its queues still wait for the merge check.
- A session reports only its own time in use. Before, a session opened after another one (a new player, a session the server closed after 30 minutes) started from the whole launch's time, so its first heartbeat could claim an hour of play the session never had. `SESSION_MINUTES` in rich presence counts the session too.
- Every call ends within 30 seconds, answer included (the Unity and Unreal packages already did). Before, a connection that stayed open without finishing its answer held every queue sent after it, and `signOut()` that waits for them. A call cut short is sent again later; every call is safe to repeat.

## 1.0.3 - 2026-11-22

### Fixed
- A player's call is sent only with that player's token. Before, a call refused as expired while the player changed (a sign-in in another tab, a switch of accounts) could be sent again with the new player's token, and a queued save, stat, event or bug report could go out under whoever was signed in when it was sent. Now each call carries the player it was made for, and when the token in hand is another player's nothing is sent (`context_changed`); the work waits for its own player.
- Moving waiting progress to another account (the first sign-in after playing without one, a merge) adds nothing twice when it is cut short (the app closed between its two writes) and run again. The events queue move is safe the same way.
- One waiting save per slot: a newer save takes the place of an older one not sent yet (the older one's call ends with `save_replaced`), and the saves of a slot go in the order they were made, so an older copy never lands after a newer one. Before, every save made offline waited on its own and they went in no set order.

## 1.0.2 - 2026-11-15

### Changed
- No change in this package: the SDK packages share one version, and 1.0.2 fixes the Unreal plugins.

## 1.0.1 - 2026-11-15

### Changed
- No change in this package: the SDK packages share one version, and 1.0.1 fixes the Unity package.

## 1.0.0 - 2026-11-15

First release.

### Added
- `Krtuworks.initialize` with the app's `krtuworks-config.json`, TEST and LIVE environments, the app's type (`GAME`, `MOBILE_APP`, `WEB_APP`, `DESKTOP_APP`).
- Guests with a device key (no sign-in screen), Krtuworks ID sign-in in the browser (PKCE), a guest's progress kept when they sign in.
- Sessions, events (ready-made families and the app's own types), levels and deaths for games.
- Stats and achievements kept on the device until the server has them, never counted twice; platform achievement sync (with the open session: the server mirrors only with the platform account the session proved).
- Cloud saves with conflict handling and resumable uploads.
- Remote config, SDK modules, maintenance and required-update gate, A/B tests, player profile card.
- Bug reports with a screenshot and the "fixed" notice; profile picture reports.
- A guest's account deletion, its cancellation and data copy from inside the app.
- The validator (`validate`) for the release report.
- Leaderboards (the `leaderboards` module): `submitScore` kept on the device until the server has it (a lost answer goes again with the same op id), `getLeaderboards()` and `getLeaderboardEntries()` (global or around the player).
- Rich presence (games only): `setPresence`, `clearPresence`, `setPresenceGroup`, `presenceVisible`, `setPresenceVisible` and the `presence` module. The states and the player's choice are kept per player and revalidated with the ETag; a browser has no platform presence, so a valid `setPresence` answers `no_platform`.
- `getProgress()` stats carry `platformIds` (a stat's name on Steam).
- DLC ownership: `entitlements()` (the licences the server last said, kept per player and environment on the device), `refreshEntitlements()` (`GET /v1/me/entitlements`) and `ownsDlc(key)`. A browser has no platform client to ask, so it answers with what the server confirmed in this launch, else the last server answer kept from an earlier launch.
