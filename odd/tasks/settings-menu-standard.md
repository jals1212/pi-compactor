# Settings menu standard: Space previews, Enter saves in /compactor settings

Branch `feat/settings-menu-standard` (from `main` at `5cba779`, v0.2.1). Goal: `/compactor settings` follows the user's standard for settings menus, the same one pi-claude-relay adopted (`pi-claude-relay/src/menu-standard.ts`, commits eda036d and 9e48848 on its branch `feat/footer-refresh-shortcuts`).
Everything claimed about Pi or pi-tui behavior must be verified (source, docs or a real run), never assumed.

## Specs

- **S1** "y en el menú, space para cambiar, enter para confirmar" + "ese cambio tambien va para el compactor" + "la verdad quiero algo estandarizado para mis paquetes" + chosen standard "Sí, ese estándar" + "solo compactor sí" — `/compactor settings` shows a settings list (pi-tui `SettingsList` through `ui.custom`) instead of chained `ui.select` dialogs, and follows the standard: ↑↓ move · Space changes the value as a preview, without saving · Enter saves the value shown · a value not yet saved is marked "(Enter to save)" · moving to another item or Esc discards it and shows the saved value again · free-text settings open their dialog with Enter.
- **S2** Behavior kept from today's editor (`src/settings-ui.ts`): first choose the scope (global, project, and with a known model `model <m> (global file)` / `model <m> (project file)`); an untrusted project scope is refused with the same error; every write goes through `store().update(scope, key, value, model)` (which validates) and typed text through `parseValue` (its error shown); "Reset (inherit)" still exists per setting; saves and resets report the same `saved …` / `reset …` messages; each row shows the effective value and the scope's own value or `inherit`.
- **S3** The standard's implementation is `src/menu-standard.ts` copied verbatim from pi-claude-relay (no imports; key helpers and the list injected), so both packages share one behavior. pi-tui is loaded lazily from the host; when the list UI is not available (no `ui.custom`, not interactive TUI, loader failure) the command falls back to today's dialog editor. README and CHANGELOG describe the keys and the standard.

- **S4** "al final me pareció mejor mantener el estandar de Pi" + "no enter to save" + choice "Sí, así en los dos" — supersedes the Space-preview/Enter-save part of S1 and S3: the settings list keeps the scope choice and the list screen of S1/S2, but behaves like Pi's own `/settings`: pi-tui `SettingsList` stock behavior (Enter and Space change a boolean/enum value and save it at once through the existing save(); no preview, no "(Enter to save)" mark), type-to-search enabled (`enableSearch: true`); number/text items still open today's dialog flow with Enter and return to the list; `Change scope…` and Esc as now. `src/menu-standard.ts`, its tests and the README "Menu standard" section are removed; README/CHANGELOG say the menu works like Pi's /settings, with search.

## Tasks

- [x] **T1** S1-S3 — settings list with the standard; tests first; README, CHANGELOG. Route: gentle-ai-worker (context backstop). Commit: ad9b71b (323/323 incl. tsc; RED 17 fail → GREEN; menu-standard.ts identical to the relay's; one test drives the real pi-tui SettingsList; not run in a live Pi TUI; assess medium, review not due; 965 authored lines in one commit)
- [x] **T2** S4 — drop the Space/Enter layer, stock SettingsList with search; tests, README, CHANGELOG. Route: gentle-ai-worker. Commit: see next commit (RED 10 fail → 308/308 incl. tsc; enableSearch verified in pi-tui 1.6.1; real SettingsList driven in a test; not run in a live TUI)

## Log

- **L1** (user, verbatim, in the pi-claude-relay session): "y en el menú, space para cambiar, enter para confirmar" then "ese cambio tambien va para el compactor".
- **L2** Evidence: pi-tui `SettingsList.handleInput` sends Enter (`tui.select.confirm`) and Space to `activateItem()`, which cycles a values item and calls `onChange` at once (`components/settings-list.js`). The compactor's editor uses chained `ui.select` / `ui.input` / `ui.editor` dialogs (`src/settings-ui.ts`), where Enter picks from a list and Space does nothing.
- **L3** (user, verbatim): "como funcionaria para mis otros paquetes? la verdad quiero algo estandarizado para mis paquetes". Standard proposed (↑↓ move · Space previews · Enter saves · "(Enter to save)" mark · moving/Esc discards · free text opens its dialog with Enter; reusable piece). User chose: "Sí, ese estándar".
- **L4** Inventory of the user's packages with settings: pi-compactor (settings editor), pi-spaces (action pickers only), pi-mox and ci-local (none), gentle-shell (single toggle pickers). User (verbatim): "solo compactor sí".
- **L5** (user, verbatim, in the pi-claude-relay session, with a screenshot of Pi's /settings): "al final me pareció mejor mantener el estandar de Pi" … chose "Sí, así en los dos" (relay and compactor) and added "no enter to save".
