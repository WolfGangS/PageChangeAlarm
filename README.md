# Page Change Alarm

A browser extension for Chrome and Firefox that refreshes a tab on an interval and plays an alarm when a chosen part of the page changes.

It's useful for waiting on restocks, ticket drops, appointment slots, status pages, or anything else where you'd otherwise keep pressing F5.

## Features

- **Pick an element or type a selector:** click an element on the page, or enter any CSS selector. Elements inside shadow DOM (web components), including closed shadow roots, work too.
- **Several elements per page:** watch up to 20 elements in one tab. Each is compared separately, and the alarm shows which ones changed.
- **Refresh interval:** from 15 seconds up to hours.
- **Check delay:** wait a set time after each refresh before comparing (1 second by default, adjustable under **Advanced**), for pages that fill in their content late.
- **Text comparison:** compares the visible text of the element and everything inside it, after normalizing it (lowercase, no punctuation, single spaces). Changes to formatting and markup don't trigger the alarm.
- **Alarm until dismissed:** when the text changes, refreshing stops and a looping alarm plays until you dismiss it. You also get an on-page banner, a flashing tab title and a desktop notification.
- **Several tabs at once:** each tab has its own selector and interval. The popup always shows the current tab and lists the other watched tabs.
- **Quick restart:** settings stay with the tab after you stop or dismiss, so you can start again with one click.
- **Remembers each page's settings:** when you press **Go**, the selectors, interval and check delay are saved for that page's host (including the port) and path. The first time you open the popup in a tab on that page, they are filled in again. See [Saved settings](#saved-settings).
- **No tracking or dependencies:** no network requests, analytics or third-party code.

## Usage

1. Open the page you want to watch and click the extension icon.
2. Type a CSS selector, or click **Pick** and then click an element on the page.
   - While picking, ↑/↓ moves to the parent/child element, Enter selects and Esc cancels.
   - The popup closes while you pick. Click the icon again afterwards. The selector is already filled in.
3. Check the line under the selector. It updates live as you type, and shows how many elements match and a preview of the text that will be watched. It also tells you if the selector doesn't match anything, or isn't valid yet.
   - To watch more elements on the same page, click **+ Add element** and repeat step 2 for the new row. Each row has its own **Pick** and live preview; × removes a row. Empty rows are ignored.
4. Set the refresh interval (at least 15 seconds).
5. Optional: under **Advanced**, change the **check delay after page load** (0–300 seconds, default 1). See [Dynamic pages](#how-it-works).
6. Press **Go**.

While a tab is being watched, the icon badge counts down to the next refresh, showing only the largest unit: **2H**, **12M** or **33S** (1 hour 27 minutes left shows as **1H**). It shows **…** while the page reloads and is checked, and **!** once it has changed.

When the text of any watched element changes:

- refreshing stops,
- a looping alarm plays,
- a red banner appears on the page, every changed element is outlined, and the tab title flashes,
- the popup marks the changed rows and shows a before/after for each,
- a desktop notification appears (click it to jump to the tab).

To dismiss the alarm, click **Dismiss** on the banner or in the popup, or close the tab. **Restart** in the popup dismisses the alarm and starts watching again, using the page's current content as the new baseline.

## Installation

### From the release packages

Build the packages first (see [Building](#building)), or download them from a release.

- **Chrome / Edge / Brave:** Chrome doesn't install a `.zip` directly. Unzip `page-change-alarm-<version>-chrome.zip`, then load the folder as described in [Development](#development). Publishing to the Chrome Web Store uses this zip as-is.
- **Firefox:** Release Firefox installs only `.xpi` files signed by Mozilla, so submit `page-change-alarm-<version>-firefox.xpi` to [addons.mozilla.org](https://addons.mozilla.org/developers/) for signing. Firefox Developer Edition and Nightly can install it unsigned if you set `xpinstall.signatures.required` to `false` in `about:config`.

### Development

**Chrome / Chromium / Edge / Brave**

1. Run `npm run build`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select `build/chrome`.

**Firefox (128+)**

1. Run `npm run build`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `build/firefox/manifest.json`.
4. If the popup shows **Grant access**, click it. Firefox makes site access optional for Manifest V3 extensions.

After changing anything in `src/`, run the build again and reload the extension.

## Building

The build needs Node.js 18 or newer and has no dependencies, so there is no `npm install` step.

```sh
npm run build            # both browsers
npm run build:chrome     # Chrome only   (node build.mjs chrome)
npm run build:firefox    # Firefox only  (node build.mjs firefox)
npm run clean            # remove build/
```

Output:

| Path | Contents |
| --- | --- |
| `build/chrome/` | unpacked Chrome extension |
| `build/firefox/` | unpacked Firefox extension |
| `build/page-change-alarm-<version>-chrome.zip` | Chrome package |
| `build/page-change-alarm-<version>-firefox.xpi` | Firefox package |

The build creates a separate manifest for each browser from `src/manifest.json`:

- **Chrome:** a background service worker, with the `offscreen` permission for playing the sound.
- **Firefox:** background scripts. The offscreen files are left out because Firefox plays the sound from the background page.

The version number in the file names comes from `src/manifest.json`. Packages are reproducible: building the same source twice gives byte-identical files.

## Testing

```sh
npm test            # build, then static checks on the source and both packages
npm run test:e2e    # end-to-end test of the Chrome build in headless Chromium (~90 s)
npm run serve:test  # serve the manual test pages in test/ at http://localhost:9000
```

`serve:test` serves `test/shadow-root.html` at `http://localhost:9000/`. It's a live clock inside a shadow root, for trying out the picker and shadow DOM support by hand. Use `PORT=<port>` to choose a different port.

The end-to-end test needs a Chromium that still accepts `--load-extension`, such as Chromium or Chrome for Testing. Branded Google Chrome 137 and later doesn't. Set `CHROME_PATH` to choose the browser binary.

## Releases

The GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every push to `main`, on pull requests and on version tags. It does the following:

1. builds both packages and runs the static checks,
2. runs the end-to-end test in Chrome for Testing,
3. lints the Firefox build with `web-ext lint`,
4. uploads the `.zip` and `.xpi` as workflow artifacts.

If the commit is tagged `vX.Y.Z` and every step passes, the workflow also publishes a GitHub release with both packages attached.

To release, tag the commit and push the tag:

```sh
git push origin main
git tag v1.0.1
git push origin v1.0.1
```

The tag sets the release version. Before building, the workflow writes the tag's version (without the `v`) into `src/manifest.json` and `package.json`, so the packages always carry the tag's version even if the files in the repository weren't updated. Push the tag separately from the branch. GitHub sometimes doesn't start a tag run when both are pushed together.

To keep the repository files in sync, update them before tagging:

```sh
npm run set-version 1.0.1    # or: node scripts/set-version.mjs 1.0.1
```

## Project layout

```
src/
  manifest.json     base manifest (adjusted per browser by the build)
  background.js     per-tab state, refresh scheduling, change detection, alarm
  popup.html/js/css toolbar popup UI
  picker.js         element picker injected into the page
  dom.js            shadow-DOM-aware selector lookup and text reading, injected with the above
  sound.js          WebAudio alarm sound
  offscreen.html/js Chrome-only document that plays the sound
  icons/
build.mjs           build and packaging script
test/               static checks and end-to-end test
scripts/            set-version.mjs (used by the release workflow)
.github/workflows/  CI and release workflow
LICENSE             GNU GPL v3
```

## How it works

- **Normalization:** the text of all elements matching the selector, including their children, is converted with Unicode NFKC and lowercased. Punctuation and invisible formatting characters are removed, and whitespace runs are collapsed into single spaces. The result is compared with the text captured when you pressed **Go**.
- **Dynamic pages:** after each reload, the extension first waits for the **check delay** (1 second by default; 0 turns it off). It then waits up to 10 seconds for the element to appear, and for its text to stay unchanged for 1 second, before comparing. That's enough for most pages that render with JavaScript. A delay is for pages that show placeholder text such as "Loading…" for more than a second before the real content arrives; without one, the placeholder would be compared and raise a false alarm. The delay applies only after refreshes. The baseline is taken immediately when you press **Go**, from the page as you see it. The delay timer runs inside the page, like the refresh timer, so it keeps working while the browser suspends the extension's background script.
- **Several elements:** each element has its own baseline and is compared on its own. All elements are read in the same pass after each reload, and one alarm covers every element that changed in that check.
- **Element disappears:** if an element is missing on two reloads in a row, that counts as a change for that element.
- **Storage:** the watch state of each tab (baselines, timers, alarm) is kept in `storage.session`, which is memory-only. It survives the background script being suspended, but it is cleared when the browser restarts or the tab closes. Only the settings are saved to disk; see [Saved settings](#saved-settings).
- **Refresh timing:** the refresh timer runs in the page. A backup `alarms` watchdog reloads the tab if that timer never fires, for example after a network error page or when the browser discards the tab to save memory.

## Saved settings

Each time you press **Go**, the settings (selectors, refresh interval and check delay) are saved in the extension's local storage. The key is the page's host, including the port when it isn't the default, plus its path. The query string and `#fragment` are ignored. For example, `https://shop.example:8443/item/42?ref=x` is saved as `shop.example:8443/item/42`. A later **Go** on the same page replaces the saved settings.

The saved settings are read only once per tab, the first time you open the popup in that tab on a website. If settings were saved for that page, they are filled in and the status line says so. After that, the tab keeps its own settings in memory as before. Changing them, or moving to another page in the same tab, doesn't load saved settings again until you open the page in a new tab. Nothing starts watching automatically: you still press **Go**.

Saved settings stay on your computer. They are never uploaded anywhere, and they are removed when you uninstall the extension.

## Shadow DOM

Many sites build parts of the page from web components, whose content is inside a *shadow root* that ordinary CSS selectors can't reach. The extension handles this in three ways:

- **Picking:** the picker looks inside shadow roots, both open and closed, and selects the innermost element under the mouse. ↑ steps out of a shadow root to its host element.
- **Selectors:** `>>>` steps into an element's shadow root. Each part is a normal CSS selector, matched inside the shadow roots of the elements matched by the part before it:

  ```
  shop-app >>> #cart > span           span inside shop-app's shadow root
  a-b >>> c-d >>> .price              .price two shadow roots deep
  ```

  The picker writes this format for you. A selector without `>>>` works exactly as before.
- **Text:** if a watched element contains shadow DOM, its text is read as it's rendered: shadow content is included, slotted content appears where its slot is, and hidden elements are skipped. Before, only the element's ordinary child content was read, and changes inside its shadow root were missed.

## Limitations

- Text that changes on every load, such as clocks, "updated 5 seconds ago" or rotating ads, triggers the alarm immediately. Pick a narrower element.
- Browser pages such as `chrome://`, `about:` and extension stores can't be watched.
- Elements inside iframes can't be picked or watched. Shadow DOM is supported; iframes aren't yet.
- Each reload counts as a normal page view. Be considerate of the sites you watch, and keep the interval reasonable.
- If the browser blocks autoplay for the alarm sound, you still get the banner, the flashing title and the notification.

## Permissions

| Permission | Why |
| --- | --- |
| `<all_urls>` | read the watched element and reload the tab on whatever site you choose |
| `tabs`, `scripting` | inject the picker, text reader and alarm banner into the tab |
| `storage` | per-tab state in memory (`storage.session`) and settings saved per page (`storage.local`) |
| `alarms` | watchdog that keeps refreshing if the in-page timer is lost |
| `notifications` | desktop notification when a page changes |
| `offscreen` | Chrome only: play the alarm sound |

## License

Copyright (C) 2026 Page Change Alarm contributors

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

You should have received a copy of the GNU General Public License along with this program. If not, see <https://www.gnu.org/licenses/>. The full text is in [LICENSE](LICENSE).
