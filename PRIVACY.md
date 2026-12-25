# Jump Privacy Policy

Effective date: December 25, 2026

Jump is a Chrome extension for searching and switching between browser tabs, bookmarks and visited pages. This policy covers this fork of Jump.

## In short

Jump has no server, accounts, analytics or advertising. It does not send your tabs, bookmarks, history or thumbnails to its developer or to any other service. If you turn on Chrome sync, Chrome syncs Jump's settings and saved pins through your Google account.

## What Jump uses, and why

- **Open tabs:** titles, addresses, and whether a tab is active, playing sound or muted, to list, search and switch tabs.
- **Tab thumbnails:** a small picture of a tab's visible area, taken shortly after you view the tab, for the visual switcher. It shows whatever was on screen. In Jump's settings you can turn thumbnails off, or exclude sites.
- **Browsing history:** titles and addresses of visited pages. Recently visited pages are read when a page loads Jump, and matching ones as you search.
- **Bookmarks:** titles, addresses, folders and dates, read when you open the bookmark manager, and matching ones as you search.
- **Site icons:** read from Chrome's own icon store on your device. Jump does not contact websites or an icon service to get them.
- **Access to all websites:** needed to show Jump on top of the page you are on, keep your typing out of that page, and take thumbnails. Jump does not read the contents of pages otherwise.

## What is stored, where, and for how long

| Data | Where | Until |
|---|---|---|
| Tab thumbnails, with the tab's address | Browser session memory, not written to disk by Jump | The tab closes or changes address, you turn thumbnails off or exclude the site, the extension reloads, or the browser closes |
| Your last 12 searches made in Jump | On this device | Newer searches replace them, or you remove Jump |
| Settings, themes and the palette's position | Chrome sync storage | You change them or remove Jump |
| Tabs pinned in Jump: title and address | Chrome sync storage | You unpin them or remove Jump |

If syncing is unavailable, Jump keeps settings and pins on this device instead.

## Private (Incognito) windows

Jump does not run in private windows unless you allow it in Chrome's extension settings. If you do, private and normal windows are kept apart: private tabs and thumbnails never appear in a normal window, searches and pins made in a private window are not saved, and private thumbnails are kept only in memory while Jump is active there. Your settings, bookmarks and normal browsing history remain available there.

## When information leaves your device

- **Searching the web** opens your browser's default search engine with your query. A shortcut such as `!gh` or `!yt` opens a search on that site instead. Their own privacy policies apply.
- **Opening a result** loads that page, like any link.
- **Chrome sync**, described above, is run by Google.

## Remote code

Jump does not load or run remote code. All of its code is in the extension package.

## Changes and contact

If Jump's data practices change, this policy will be updated in this repository. For privacy questions, open an issue in this fork's GitHub repository.
