# Krtuworks SDK for JavaScript and TypeScript

`@krtuworks/sdk` connects a web game or app (browser or Node 20+) to Krtuworks: Krtuworks ID sign-in and guests with no sign-in screen, sessions, events and dashboards, stats, achievements and leaderboards, cloud saves, remote config and A/B tests, bug and crash reports, and the release report. It has no dependencies.

```sh
npm install @krtuworks/sdk
```

```ts
import { Krtuworks, CURRENT_TERMS } from '@krtuworks/sdk';
import config from './krtuworks-config.json';

const krtu = await Krtuworks.initialize({ config, environment: 'TEST', platform: 'WEB', build: '1.0.0', redirectUri: 'https://example.com/signed-in' });
await krtu.signInAsGuest({ birthDate: '2000-01-31', acceptedTerms: CURRENT_TERMS });
krtu.track('screen_view', { screen: 'menu' });
```

Outside a browser (Node, React Native, Electron's main process) there is no IndexedDB, so `initialize` needs a persistent `store` of your own (`get`, `set`, `delete`, `keys`; values are structured-cloneable) and fails with `store_required` without one. `memoryStore()` is exported for tests: it keeps nothing after the process ends, so a guest made with it is lost.

`signIn()` and `signInUrl()` carry a guest who is playing into the sign-in. If the guest cannot be carried (offline, refused), they throw `guest_carry_failed` and nothing starts: try again, or sign in on purpose with `carryGuest: false` and leave the guest's progress behind.

Ready-made screens for the age question, the sign-in button, the account chip, save conflicts and announcements:

```ts
import { createUi } from '@krtuworks/sdk/ui';

const ui = createUi(krtu);
await ui.ensurePlayer();
const action = await ui.showAnnouncements(); // at the main menu: the launch window, if there is one
```

A game with its own server proves who plays with the narrow token, and checks it there:

```ts
// in the game
const answer = await krtu.studioServer.request('https://game.example/api/join', { method: 'POST', json: { room: 'a1' } });

// on the studio's server (Node)
import { verifyPlayerToken, createServerPlayers } from '@krtuworks/sdk/server';
const player = await verifyPlayerToken(bearer, { audience: 'https://game.example', slug: 'my-game', environment: 'LIVE' });
const standing = await createServerPlayers({ slug: 'my-game' }).standing(player.subject, player.grantId);
```

Your app's `krtuworks-config.json` comes from the app's Credentials page in the [partner console](https://partner.krtuworks.com).

- Documentation: [partner.krtuworks.com/docs](https://partner.krtuworks.com/docs)
- Coding agents: [`AGENTS.md`](AGENTS.md)
- Changes: [`CHANGELOG.md`](CHANGELOG.md)
- Support: support@krtuworks.com

Licensed under the [Apache License 2.0](LICENSE). The Krtuworks name and logo are not covered by the licence ([`NOTICE`](NOTICE)).
