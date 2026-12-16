# Release notes

## 1.3.12

- Turning off **Show desktop notifications** now silences all notices, including errors, GitHub sync warnings, and on-device model downloads. It also clears existing notices. The toolbar badge still shows the result.

## 1.3.11

- Add **Show desktop notifications** (off by default). Progress and success notifications for organizing and tidying tabs now appear only when you turn it on. Errors, GitHub sync warnings, and the on-device model download notice always appear, and the toolbar badge still shows each result.

## 1.3.10

- Add **Auto-close matching tabs** (off by default). List URL patterns, such as `teams.microsoft.com/dl/launcher/launcher.html` or `*.zoom.us/j/`, and the extension closes matching tabs after a delay you choose (1–3600 seconds, default 10). Pinned tabs and a window's last tab are never closed.
- Improve the AI grouping prompt. It now asks models to group by project, task, or subject rather than website, to prefer a few well-named groups, and to avoid vague names. AI requests now keep route-style URL fragments such as Databricks `#notebook/42` while still removing credentials, query strings, and key-value fragments. Every provider receives the same prompt. The prompt also lists existing group names so models reuse them instead of creating near-duplicates, caps results at 12 groups, and groups SharePoint, Microsoft 365, Azure DevOps, and Databricks tabs by project rather than file type or tool.
- Make the on-device fallback smarter. When no AI model is available, tabs group by site instead of hostname, well-known sites share topics such as Code, Video, and Work, tabs follow the tab that opened them, and leftover single tabs go to **Other**. **Group by domain** as a chosen provider still groups by hostname.

## 1.3.9

- Add **Group by domain (on-device)**. It groups tabs by hostname without a model, API key, or server.
- Use domain grouping by default when no AI model is configured or available. The fallback can be turned off in **AI models → Fallback settings**.

## 1.3.8

- Add **Reorganize this window** to **More actions** and the toolbar menu. It refines existing groups for one run and keeps your saved settings.

## 1.3.7

- Reuse groups with matching names and merge existing duplicates within each window.
- Add an optional per-window group limit for AI grouping. The starting limit is 16 groups.

## 1.3.6

- Document how to open Settings from the Firefox toolbar and log an error if Settings fails to open.

## 1.3.5

- Preserve existing tab groups when a local model batch fails.
- Keep matching topics together across batches, including topics with only one tab per batch. Use Misc for unmatched tabs when the model returns a valid empty result.
- Split oversized requests and replies that hit the output limit. Preserve the output budget for other local models when their context window allows it.
- Keep valid assignments from a mixed reply and reject replies that contain only invalid tab numbers.

## 1.3.4

- Detect the local model’s context limit and split large tab lists into batches. Merge groups with matching names across batches.
- Limit oMLX replies based on the number of tabs so a short grouping request can’t run to the full output limit.
- Document where to find grouping logs in Firefox, Chrome, Edge, and oMLX.

## 1.3.10

### Added

- Added a **Close duplicate tabs** setting. Turn it off to keep duplicates open during automatic grouping and other tab actions.
- Added a Firefox desktop build with support for local model servers.
- Set the Firefox local AI defaults to oMLX and Qwen2.5 Coder.
- Added GitLab.com merge requests and Azure DevOps Services pull requests to the PRs group options.
- Added a toolbar-click setting for GitHub label-group sync.
- Added Chrome colour selectors for each configured GitHub label and the PRs group.
- Allowed plain HTTP to private-network hosts (`10.x`, `172.16`–`172.31.x`, `192.168.x`, `169.254.x`, IPv6 `fc00::/7` and `fe80::/10`) for both the local model server and a custom OpenAI-compatible host. Each such host still needs its own host access, requested once from Options or when organization starts from the toolbar.
- A toolbar-started organization now requests the LAN origin of the local model server itself, so it no longer depends on Options having granted it first. Automatic organization stays check-only.
- Added a **Never organize these domains** setting. AI organization does not send matching tabs to a provider and does not move them.
- Added an opt-in **Refine existing groups** mode. It keeps user groups, moves only tabs that the AI places in another group, and never renames groups.

### Changed

- Put everyday grouping controls on one screen. AI models, pinned tabs, and GitHub settings have their own views.
- Chrome loads the shared source from `extension/`. The build writes separate Chrome and Firefox ZIPs under `dist/`.
- Configured settings now control label-group colours. GitHub label colours no longer control them.
- Managed groups now appear after pinned tabs in this order: BOOKMARKS, PRs, configured labels, Closed.
- Default label colours avoid the BOOKMARKS, PRs, and Closed colours until the available palette is full.
- Renamed "Loopback model server" to "Local model server", which it now describes more accurately.
- Added `http://*/*` as an optional host permission so a private-network host can be granted. Requests stay scoped to the single origin the user typed, and public `http://` hosts remain blocked.

### Privacy and security

- Documented that plain HTTP to a private-network host is unencrypted on the local network, unlike loopback traffic.
- Stopped treating RFC 6598 Shared Address Space (`100.64.0.0/10`, used by Tailscale) as local. Carriers also route that range, so cleartext requests there can leave the user's network and expose tab data or a custom-host key. Such hosts now require HTTPS.

### Fixed

- Merge mode no longer sends excluded tabs to AI as sample titles from a preserved group.
- Refine mode reuses existing groups whose names exceed 20 characters; the limit now applies only to new group names.
- Refine mode applies the minimum new-group size to the tabs that actually move, after stale tabs are dropped.
- A hostname with a trailing dot, such as `youtube.com.`, now matches its configured excluded domain.
- **Sort tabs within groups by title** no longer reorders a group that contains an excluded tab.

## 1.3.1 — August 20, 2026

### Changed

- Updated OpenAI, Anthropic, and Gemini selectors to current stable models.
- Added Claude Opus 5, Gemini 3.7 Flash, Gemini 3.6 Flash, and Gemini 3.5 Flash-Lite.
- Removed retired, deprecated, and endpoint-incompatible model choices.
- Made provider fallback an explicit opt-in.
- Streamed loopback model responses to stay within the Chrome service-worker fetch limit.
- Removed Gemini sampling parameters that Google deprecated.
- Removed the default keyboard shortcut because it conflicted with a Chrome shortcut.

### Cleanup

- Removed obsolete submission instructions, asset READMEs, and one-time image generators.
- Removed unreachable split-view AI logic and stale popup message handling.
- Removed unused pinned-URL, GitHub storage, and model-catalog compatibility code.
- Simplified PR-group updates and duplicate-tab comparison logic.

### Privacy and security

- Clarified that each attempted fallback provider can receive the AI prompt.
- Clarified that loopback server configuration controls any later data forwarding.
- Sanitized URLs for every AI provider.
- Added guidance for dedicated provider keys with spending limits.

### Validation

- All 19 automated tests pass.
- Manifest V3, HTML, icons, store images, package contents, and remote-code checks pass.

## 1.3.0 — August 20, 2026

### Added

- Added optional GitHub issue groups that use an ordered list of label names.
- Added exact, case-insensitive label matching.
- Added priority matching. The first configured label that matches an issue selects its group.
- Added a **Dedupe and refresh label groups** action.
- Added cleanup for removed labels, reopened issues, and tabs that leave a GitHub issue page.

### Changed

- GitHub issue grouping now runs after duplicate removal.
- The **Closed** group takes priority over configured label groups.
- The AI action on the Options page now removes duplicate tabs before organization.
- GitHub issue state and label groups now share one metadata request for each unique issue.

### Reliability

- Pinned and split-view tabs remain unchanged.
- Managed GitHub groups remain unchanged during AI organization and **Ungroup All**.
- Tabs remain unchanged when GitHub does not return their issue details.
- The extension validates tab state before and after each group change.
- GitHub issue refreshes run in order for each browser window.

### Privacy and permissions

- The feature uses the existing `https://api.github.com/*` host permission.
- The release adds no Chrome permissions.
- GitHub returns issue states and label names. The extension does not store API responses after an operation.

### Validation

- All 11 automated tests pass.
- Manifest V3, HTML, icon, package-content, and remote-code checks pass.
