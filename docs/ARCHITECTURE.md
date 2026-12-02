# Architecture and collaboration contract

## Product boundaries

ReleaseHub is a portable-first Windows x64 desktop application with release monitoring, a GitHub workspace and an optional built-in AI assistant. The assistant uses a user-selected OpenAI-compatible model and a small allowlisted tool set. A separate, user-operated desktop panel runs local commands and opens selected files. There is no incoming AI listener.

The UI never talks to arbitrary remote APIs. It uses Tauri `dispatch` with `{ action: string, payload: object }` for the host/core facade. Six separate main-webview-only commands handle built-in model configuration, model discovery, questions and translation: `assistant_get_config`, `assistant_save_config`, `assistant_list_models`, `assistant_ask`, `assistant_translate`, `assistant_translate_batch`. Endpoint/model are machine-local; the model credential is not part of any settings snapshot/export. Only `translationLanguage` and `assistantFloating` travel with preferences. Native GitHub readers expose bounded text via `reader_excerpt`; `reader_visible` switches between the original native view and an escaped local translation, without injecting model output into the website. The host/core validate every payload. Public GitHub API access is anonymous until the user authorizes ReleaseHub's own OAuth application; a legacy manually configured token is retained only for compatibility. The UI's production CSP excludes remote scripts and frames. Rich release notes and repository READMEs are sanitized.

## Shared JSON contract

`src/lib/types.ts` is the source contract. Rust uses serde camelCase for fields and enums. Record times are RFC3339 UTC strings; GitHub cache updatedAt and sessionRevision are epoch-millisecond numbers. Optional values are explicit null, not empty-string guesses. Errors returned to the UI are short helpful Chinese strings, without credential-bearing URLs or header values.

Snapshot shape: `{ projects, readUpdateTags, downloads, installations, repositoryNotes, settings, runtime }`. `readUpdateTags` maps project IDs to their currently displayed tag only if it was marked read. Schema 6 retains acknowledged `(project_id, tag)` pairs, including previously selected channels. Removing a subscription also removes its read history. Read state never changes availability or installation metadata.

The host enriches `runtime` with app version, portable mode/data directory, GitHub status and `proxyPasswordConfigured`; secret values are excluded.

Settings add `startupPage` (one of the seven workspace pages), `startupGithubTab` (`explore|owned|starred|activity|feed`), `navigationOrder` (all seven pages exactly once; valid older six-page orders gain `trainers` immediately after `github`), and `proxy: { mode:'system'|'manual'|'direct', url, username }`. Settings also add `colorScheme: blue|teal|violet|amber`, independent of light/dark/system mode. Older settings gain defaults. Startup preferences are applied once when the application opens; changing them does not interrupt the current page. Sidebar order supports drag/drop and Alt+Up/Down; Settings remains fixed.

`RepositoryNote` stores `{ repository, name, description, updatedAt }` in a separate SQLite table. Repository keys are lowercase `owner/repo`; local names and descriptions are single-line, limited to 80 and 240 characters. Empty name plus description removes the note. A note does not require a subscription and never changes the upstream repository. Library cards and software details use the note title and smaller description instead of the original name when either note field is present; description-only notes omit the title. The library also persists `libraryLayout: two|three|list` (default three); library export/import preserves it, while old imports without the field keep the current choice.

The library also saves `librarySort: added|name|nameDesc|released|updated|manual` (default `added`). `librarySoftwareOrder` and `libraryFilesOrder` store independent manual orders as local project IDs; subscription exports do not carry those IDs. Large libraries index compact display rows in a worker; both resource types share one index and pagination is limited to 48 cards. A local EXE is a software project with an empty `owner`, `repo` and `url` until a public repository is attached. `repositoryMatch` can record `pending`, `unmatched`, `auto` or `manual` association. EXE paths and purely local entries are not subscription export data.

Public repository details can request `github_release_assets` and queue a verified `download_release_link` without subscribing. Standalone downloads are save-only. The `trainers` page renders the public FLiNG directory, search results and detail text inside the local Svelte UI, without a remote frame or remote HTML. The host reads fixed-origin official data, validates attachment membership, and handles the Save As dialog. A user can explicitly open the original site in the system browser.

Projects add `managementMode: software|files` (old records default software), `backupEnabled` (old records and new subscriptions default false), and `fileStatus: notDownloaded|downloaded|updateAvailable|missing`. Backups apply only to software projects. Assets expose separate `downloadable` and `installable` booleans; legacy `compatible` retains the software recommendation meaning. Download records persist `installable` so a ZIP saved in file mode never gains installation actions. Add/update/import/export preserve mode and backup preference; legacy library imports default new subscriptions to backups off and never reset an existing subscription's choice. File status is derived from matching completed download records and actual paths, not installedVersion; multiple files from one release are supported. SQLite migrations are transactional and refuse unknown future schema versions. Schema 4 adds executablePath, backups and install_journals. Download status `deleted` keeps history after managed package deletion; it does not erase installedVersion or backups. External original software directories are not portable data.

## Download connections and external handoff

Settings add `downloadConnections` (1..8, default 4), `useExternalDownloader` (default false), and `externalDownloader: { name, endpoint, requestTemplate }`. Older settings receive defaults. Subscription export carries connection count but excludes the machine-local external interface configuration. Internal downloads of at least 4 MiB probe a byte range and use validated segments only with stable identity, exact range/length and trusted URLs; unsupported servers fall back to one stream. Publication never overwrites an existing file and validates the merged SHA-256.

A direct external-download action sends public release metadata via a loopback HTTP JSON POST, without credentials or proxy settings or an additional confirmation dialog. The AB preset uses port 15151 and `/add`, with `items` and `options.silentAdd/silentStart` in its JSON request. The connection check reads `/queues` without adding a task and validates its bounded JSON response; access-key authentication is not supported by this preset. Templates support `{url}`, `{pageUrl}`, `{fileName}`, `{projectName}` and `{tag}`. Two additional template values, `{referer}` and `{userAgent}`, carry only a public origin's download requirements. For FLiNG, the AB item receives these as headers. A manually clicked public GitHub or FLiNG attachment can be sent without a subscription, only after checking its membership of the public release or official detail. These handoffs return `sent|unknown`, without a managed download or install record. For a subscribed project the record stays `external`, with no invented progress or completion. Ambiguous receipt failures require checking the downloader before confirmed retry. `import_external_download` uses a native picker, verifies exact size and any publisher digest, and copies into the owned download directory before enabling installation. The source remains intact. Automatic download continues to use the internal downloader.

## Core facade (backend owner's public Rust interface)

Implement in `src-tauri/src/core/mod.rs`:

```rust
pub type EventSink = std::sync::Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

impl Core {
    pub fn new(data_dir: std::path::PathBuf, portable: bool, events: EventSink)
        -> Result<std::sync::Arc<Self>, String>;
    pub fn set_github_token(&self, token: Option<String>);
    pub async fn handle(self: &std::sync::Arc<Self>, action: &str, payload: serde_json::Value)
        -> Result<serde_json::Value, String>;
}
```

`Core` must be Send + Sync. SQLite operations must not hold a lock across a network await. Downloads run in background with bounded concurrency. Core emits `releasehub:changed` after metadata changes and throttled `releasehub:download` progress (no secret fields). Download failures/cancellation remain visible and recoverable. Persist running downloads as interrupted on restart, rather than claiming completion.

Downloads use `downloadConnections` (1..8, default 4) independently of concurrent task count. Files >=4MiB probe a byte range and stable strong ETag/Last-Modified; exact 206 headers, identity encoding and trusted final URLs are required. Unsupported ranges fall back to one stream. Segments drain on failure/cancellation before cleanup and are merged with SHA-256 before no-overwrite publication.

External downloader settings are `useExternalDownloader` (default false) and `externalDownloader: { name, endpoint, requestTemplate }`. Only loopback HTTP JSON POST is allowed, with no proxy, redirects, cookies or OAuth headers. The AB preset uses `http://127.0.0.1:15151/add`; tokens are substituted as JSON string data without recursive expansion. `external` records do not imply completion: explicit file import validates exact size, known upstream digest, owned destination and no symlink/reparse ancestors before atomically publishing. Automatic downloads stay internal. The external configuration is excluded from portable JSON library export.

The host provides periodic update scheduling and native notifications based on settings. `updatesMuted` defaults to false and travels with subscriptions. Muted projects are excluded from manual and scheduled update scans, automatic downloads, the update list and notifications. Acknowledged releases stay in the queue but not its unread count, home reminders or native notifications. On Windows, launching a second copy for a locked data directory restores that directory's existing main window before opening a WebView. Independent portable directories still run independently.

## Actions implemented by core

| action | payload | result |
| --- | --- | --- |
| snapshot | {} | Snapshot (runtime may use host placeholder fields) |
| get_settings | {} | Settings only; used by idle scheduling without loading the library |
| add_project | { input: AddProjectInput } | Project |
| update_project | { id, changes: ProjectChanges } | Project |
| mark_updates_read | { versions: { projectId, tag }[] } | Number acknowledged; atomic and idempotent. Stale tags never acknowledge a newly arrived version. |
| remove_project | { id } | null (remove tracking, never installed/downloaded files) |
| check_updates | { projectIds?: string[], allowAutoDownload?: boolean } | CheckResult: checked, updates, unreadUpdates and errors. Omitted IDs means all unmuted subscriptions; UI default true, the built-in assistant forces false. Never installs. |
| download_asset | { projectId, assetId } | DownloadRecord (queued) |
| send_external_download | { projectId, assetId, confirmed: true } | DownloadRecord; reserved external state, deduplicated, public metadata only |
| retry_external_download | { id, confirmed: true } | DownloadRecord; explicit resend after receipt check |
| import_external_download | { id, confirmed: true } | DownloadRecord|null; host file picker, exact size/digest copy into owned download directory |
| test_external_downloader | { config: ExternalDownloader } | { ok, message }; TCP reachability only, not API acceptance |
| retry_download | { id } | DownloadRecord |
| cancel_download | { id } | null |
| preview_install | { id, targetPath?: string } | InstallPreview; read-only target/package/space/root checks |
| install_download | { id, confirmed: true, targetPath, archiveRoot?: string, previousVersion?: string|null } | InstallResult; target must match validation; ZIP root explicitly selected |
| verify_installations | { projectId? } | InstallationCheck[]; read-only local evidence, may atomically synchronize verified metadata |
| confirm_installation | { id } | Project; explicitly record a pending task target version |
| get_backup | { projectId } | BackupRecord|null; latest backup or interrupted recovery |
| restore_backup | { projectId, confirmed: true } | Project; restore complete file state and recorded version/path |
| delete_backup | { projectId, confirmed: true } | null; only idle completed backups |
| delete_download | { id, confirmed: true } | null; delete managed package, retain history/software/backup |
| mark_installed | { projectId, version, path?: string } | Project (manual confirmation, not a fake detector) |
| list_managed_versions | { projectId } | ManagedVersion[]: downloadId, version, path, active; only recorded, existing, isolated managed installs |
| activate_managed_version | { projectId, downloadId, confirmed: true } | Project; switch the tracked active managed directory/version, never launch, overwrite, or remove a program |
| save_settings | { settings: Partial<Settings> } | Settings (proxy changes use save_proxy) |
| get_repository_notes | {} | RepositoryNote[] |
| save_repository_note | { repository, name, description } | RepositoryNote or null after removal |
| export_library | {} | versioned JSON with subscriptions, notes and portable preferences; proxy/account data, install paths and tasks excluded |
| import_library | { contents: string } | { imported, skipped, notesImported }; validate before transaction, preserve local proxy, merge newer notes |

Support a stable channel (author's latest non-prerelease release) and a preview channel (latest published eligible release including prereleases, not source commit recency). Preserve API failure versus no release. Never compare version strings lexically. Downloads and manually recorded/managed installed versions are separate.

Asset selection considers Windows/x64, installer/ZIP preference, debug/symbol/source/checksum exclusions and ambiguity. Preserve every asset but mark compatibility/reason. If confidence is insufficient, show choices rather than auto-download. Do not recommend explicit ARM/macOS/Linux packages for x64 installation. File-only downloads are independent of software compatibility; all candidates retain HTTPS/size/path validation. Case-insensitive names and filenames without platform tags need sensible scores, especially the three requested sample repositories.

Files mode never chooses all attachments automatically and never installs, extracts, launches or marks software installed. Switching modes revokes old installation capabilities; retry permits a missing completed download without overwriting existing files.

Downloads: single-file maximum 4 GiB. HTTPS GitHub release domains only; reject userinfo/nonstandard ports/untrusted redirects. Never send GitHub API authorization headers to artifact hosts. Stream to a .part file, enforce finite sizes, compute SHA-256, compare an upstream sha256 digest if supplied, and only then rename as completed. A computed hash without an upstream digest is not publisher verification. Sanitize names and do not overwrite an existing completed asset.

Install: a direct user action runs the read-only target/package/space/root checks and proceeds when all inputs are known. A focused dialog collects missing target or ZIP root inputs. No extra checkbox or confirmation dialog is required; explicit actions continue to send `confirmed: true` to the existing validated commands. ZIP extraction checks enclosed paths, links/reparse points, file count and expanded size; never guess a wrapper directory. Overlay the selected package root onto the original directory: replace same-name files (including configuration), retain files absent from the package. A durable install journal precedes writes. With `backupEnabled: true`, create a full pre-update file snapshot in `data/backups/<project-id>/<run-id>`; failed/interrupted operations restore it or remain visibly recovery-required. With backups off, stage only the new package, never copy the old tree into a snapshot, never clear the target for rollback, and report partial writes honestly while permitting retry. Do not publish a fake backup or replace an existing completed backup. Disabling backups preserves existing restore points. Direct restore/deletion actions execute without secondary confirmation. Old managed installs migrate only to a chosen external empty dedicated directory; preserve their configuration in the new target and retain the old location, committing the new tracked path only on success. Existing managed-version path switching remains compatibility-only.

EXE/MSI opens the author's official wizard, taking a file backup only when enabled and a valid original directory is known. A durable `InstallationCheck` precedes launch. ShellExecuteEx process completion triggers detection but is not installation evidence. Trusted executable versions and uniquely associated Windows uninstall records provide evidence; only the expected package version is committed atomically with the download/task state. Cancellation, failure, unknown evidence and reboot requirements never invent an installed version. Pending tasks resume after restart and are superseded by later installs or manual edits. Schema 5 adds machine-local verification tasks/bindings, excluded from subscription export. The host polls every five seconds; core throttles individual tasks (five seconds for two minutes, then fifteen seconds, dense polling ends at fifteen minutes), debounces foreground checks and checks linked software at thirty-minute intervals. No disk-wide scan, silent install, external command probing or always-on service is added. `verify_installations {projectId?}` checks evidence; `confirm_installation {id}` explicitly records the task's target version without a secondary dialog. File restore cannot undo registry, services or all installer changes. Download completion or opening a wizard is never proof of installation. Development fixtures never update real installed user software. The AI assistant cannot invoke this write/launch flow.

The library opens release details and backup management as independent surfaces. Backup preference appears only in the dedicated backup window. Project preferences have a focused settings window. Manual local-version editing initially shows the version field; optional location/executable fields are collapsed and unchanged paths are omitted from the payload. Managed version activation is one click. Downloads expose one main action per state and move secondary operations/details into disclosure menus. Keep loading/error states, keyboard access and both light/dark themes at 960×640 and 1280×840.

## Host-only actions (lead implements)

| action | payload | result |
| --- | --- | --- |
| pick_directory | {} | string or null (native chooser) |
| pick_project_executable | { projectId } | Project|null; native EXE picker, validate inside recorded install directory without links/reparse points |
| open_project | { projectId } | null; revalidate saved executable, spawn directly with its directory, no shell or arguments |
| export_library_file | {} | { path: string } or null (native save dialog) |
| import_library_file | {} | { imported, skipped, notesImported } or null (native open dialog) |
| open_url | { url } | null (validate HTTPS GitHub URLs, then system browser) |
| open_download | { id } | null (show/reveal parent folder, never execute by this action) |
| open_data_directory | {} | null |
| open_managed_version | { projectId, downloadId } | null; validate against list_managed_versions, then open that managed directory only; no execution |
| set_github_token | { token: string } | null (empty removes; OS credential storage, UI clears input) |
| get_project_diagnostic | { projectId } | Saved diagnostic for explicit desktop copy |
| save_proxy | { proxy: ProxySettings, password?: string } | Settings; omitted password retains matching saved account, empty clears it |
| test_proxy | { proxy?: ProxySettings, password?: string } | { ok, mode, source, target, status, latencyMs, message, warning?, retryAt? }; tests unsaved input without saving |
| github_status / github_cancel_login / github_logout | {} | GithubStatus; logout disconnects this application only |
| github_login | { lists?: boolean, privateRepositories?: boolean } | GithubStatus; explicit optional user/repo scope upgrades |
| github_repositories | { tab:'explore'\|'starred'\|'owned', query:string, page:number } | GithubRepositoryPage; 30/page, page 1..10; owned/starred filter the current page only |
| github_repository | { repository:'owner/repo' } | GithubRepositoryDetail: repository and bounded README |
| github_set_star | { repository, starred:boolean, confirmed:true } | { starred:boolean }; explicit 204 plus readback |
| github_update_repository | { repository, description:string, homepage:string, confirmed:true } | GithubRepository; only two fields, current account/admin checked |
| github_activity | { page:number } | GithubActivityPage; received_events shown separately as 关注动态 |
| github_lists | {} | GithubUserList[] from official GraphQL |
| github_save_list | { id?, name, description, confirmed:true } | created/updated GithubUserList |
| github_delete_list | { id, confirmed:true } | null |
| github_list_repositories | { listId, cursor?, query? } | GithubListRepositoryPage; cursor pagination, all/unlisted/List views |
| github_repository_lists | { repository } | { listIds } |
| github_assign_lists | { repositories, listIds, mode:'add'|'remove'|'replace', confirmed:true } | { updated }; load complete memberships before merging, then read back |
| github_cache_read | { operation, parameters } | null or { data, updatedAt, fresh, sessionRevision }; fixed six reads, no network |
| github_cache_stats / github_cache_clear | {} | combined API/feed { bytes, entries } / null; machine-local only |
| feed_status / feed_connect / feed_refresh / feed_more / feed_disconnect | {} | GithubFeedPage; independent website session, requestId/sessionRevision reject stale results |

`snapshot` is enriched by the host. Browser-only preview is development-only and must visibly mark demonstration data; it never calls a configured model or mutates a real library.

## GitHub authorization and fixed operations

`src-tauri/src/github.rs` owns `GithubService`; `github_oauth.rs` implements ReleaseHub's OAuth Device Flow directly, without a client secret or server. The public build-time `RELEASEHUB_GITHUB_CLIENT_ID` identifies the project-owned app. Basic scopes are `read:user public_repo offline_access`; `repo` (private repositories) and `user` (Lists) require explicit additional consent. GitHub OAuth scopes include broad write powers; the UI explains this before escalation. Old CLI users authorize once again.

`SecretStore` stores the complete versioned token/refresh/account record only in the per-instance Windows credential namespace. No environment-token borrowing or plaintext fallback. Refresh rotation is serialized, persisted before use, and dirty rotated credentials remain in memory on a transient keyring write failure instead of replaying the old refresh token. Status returns cached identity immediately with `verified:false`; background `/user` verification or authoritative mutations establish identity. Disconnect deletes this application's record and protected caches, without logging other tools out or claiming upstream grant revocation.

REST and GraphQL use fixed compiled operations, bounded replies, no redirects, 4 concurrent requests and per-account generation guards. Mutations serialize, verify current identity, require confirmation, read back and never automatically retry. Matching reads coalesce; memory-only REST ETags reduce repeat payloads. Core's internal `repository_api(owner,repo,tail,page)` shares the authorization for allowlisted metadata/releases/commits/compare GETs. Download transport never receives authorization.

## Proxy policy and desktop shell

One shared `Arc<ProxyState>` builds the HTTP clients for metadata, update checks and downloads, and supplies a reusable HTTPS/no-redirect GitHub client pool. Every call resolves current proxy policy; policy or password changes invalidate the pool, without storing default authorization headers. System mode uses the Windows static proxy, then environment settings when applicable; direct mode disables proxies. Manual mode accepts HTTP/HTTPS and SOCKS5/SOCKS5h with separate account fields. Loopback connections always bypass the proxy. WebView2 uses its own system/PAC support in system mode; manual authenticated webpage proxies require a system or local forwarding proxy.

Proxy passwords are stored in the Windows credential manager as an account record bound to the exact URL and username. They are not saved in SQLite, snapshots, logs or export files. The host validates first, persists settings under its serial lock, rolls back on a failed save, and rebuilds the independent website window after a change. Existing downloads retain their current connection until cancelled/retried.

The proxy test uses the unauthenticated `https://api.github.com/rate_limit` endpoint. Successful connectivity and exhausted GitHub quota are separate outcomes: `ok` stays true for a confirmed quota limit, with `warning` and optional ISO `retryAt`. Ordinary access denial, proxy authentication failure and server failures remain errors.

The main window disables native decorations and uses the shared Slate/Cobalt theme for a single 52px title/search bar. Window controls use Tauri's scoped minimize, maximize, close, drag and theme APIs; close-to-tray remains a main-window behavior. Native file-drop handling is disabled so HTML sidebar dragging works. The application icon and sidebar mark use the same blue cube asset. Windows startup sends an item-specific shell notification for the current executable so in-place portable upgrades refresh its cached icon.

## GitHub Lists and homepage feed

The GitHub workspace mounts hidden after startup and preloads connected-account views with bounded concurrency; it remains mounted but hidden when another workspace page is selected. Its dedicated scroll container retains the current tab, category, loaded cursor pages, filter, detail and scroll position without refetching on navigation. Each GitHub tab has independent query, pagination, filter, selection and scroll state. `github_cache_read` returns account/scope/parameter-bound projections from machine-local disk before any network wait. Current-session fresh entries skip refetch; disk-restored entries are shown while background validation runs once. TTLs: search 10min, owned/Stars/Lists 5min, detail/README 60min, activity 2min. Failures preserve visible data and timestamp. Disk API cache is 98 MiB / 30 days plus a separate 2 MiB feed budget; corrupt/expired entries are misses. Clear invalidates in-flight persistence. Explicit refresh retains old content until a result arrives; account changes and logout clear account-scoped state and invalidate in-flight results. Login and feed status polling pause while the workspace is hidden and resume without clearing displayed content.

Stars results, hover/focus and detail views preload category membership through one two-worker frontend queue. Opening the assignment editor accepts fresh account-bound cache entries, coalesces pending reads, and preserves user checkbox edits during revalidation. Backend membership and unlisted views share a complete catalog/membership snapshot for 60 seconds, keyed by account, session revision and cache epoch. Mutation and cache clearing invalidate it; explicit category refresh reads the live catalog and invalidates a changed snapshot. Mutation before/after verification remains live.

Stars classification uses fixed official GraphQL queries for `User.lists`, `UserList.items`, `createUserList`, `updateUserList`, `deleteUserList`, and `updateUserListsForItem`. The last mutation replaces all membership: add/remove first read every list and membership cursor, merge the requested change, then verify the result. All/unlisted Stars use cursor pagination. List URLs are constructed from the authenticated login and list slug. Names/descriptions shown as local notes remain local.

Homepage feed uses a separate GitHub website window and a machine-local profile beneath the application instance account root. The user logs in there explicitly. `https://github.com/dashboard-feed` is read from the rendered page in its original order and presented as plain text/cards in the application; Events/RSS are not substituted. Content is bounded to 160 items and 2 MiB, links are allowlisted, and changed/unrecognized page structures produce an actionable error. Sanitized cards also persist in one bounded, machine-local profile/account-bound file. Restoration is marked cached, not a verified website login; the UI starts background revalidation and retains cards on temporary failures. Website session changes discard old cards; disconnect rotates and clears only this module's profile.

The remote website capability permits only `feed_receive`, with a per-window token plus request/session validation. It has no host dispatch or filesystem permission. Host `dispatch` additionally rejects any window label except `main`. Refresh and pagination only operate on the recognized official page controls. Implementation and desktop-login steps are documented in `src/lib/feed/INTEGRATION.md`.

GitHub repository permalinks open the existing repository detail; returning restores the source view. Official content pages render on demand in a separate WebView2 child of the main window. Its controls belong to the trusted local UI. Only the **main webview** has the desktop capability; the child has no Tauri commands or feed receiver. It shares the GitHub website profile and proxy, not API credentials. Logout and proxy changes close it. Native navigation and pop-ups admit GitHub content only, and native downloads are cancelled. A clicked release asset can enter the existing validated download flow only by matching a known project and asset ID. Device authorization stays in the system browser.

## Built-in text AI

The shared model connection is unconfigured by default. The reader uses text-only operations; the workspace uses the bounded tool flow described below. Only the trusted local `main` webview may invoke these dedicated Tauri commands (not actions passed to `dispatch`):

| command | arguments | result |
| --- | --- | --- |
| `assistant_get_config` | `{}` | `{ endpoint, model, credentialConfigured }`; empty endpoint/model and `false` when unconfigured |
| `assistant_save_config` | `{ endpoint, model, credential?: string \| null }` | Same public shape; blank endpoint and model clear the connection |
| `assistant_list_models` | `{ endpoint, credential?: string \| null }` | Sorted, distinct OpenAI model IDs (`string[]`); does not require a model or save the connection |
| `assistant_ask` | `{ text, context?: string \| null }` | Plain answer string |
| `assistant_translate` | `{ text, targetLanguage }` | Plain translated string |
| `assistant_translate_batch` | `{ texts: string[], targetLanguage }` | JSON string array with one nonempty translation per source segment in order; a model's fenced JSON is accepted |

An HTTPS endpoint or local HTTP endpoint is required: `localhost` is pinned to IPv4/IPv6 loopback; literal loopback addresses are also accepted. A full `/chat/completions` path is accepted, an API base path gains `/chat/completions`, and a bare base URL gains `/v1/chat/completions`. URL credentials, query strings, and fragments are rejected. The service uses nonstreaming OpenAI Chat Completions without transport retries or redirects (loopback bypasses the configured proxy). If the model explicitly reports `length` without any answer text, it may make one further completion with a larger output budget. A partial translation is never presented as complete. Leave the credential blank for servers without authentication, such as local Ollama or LM Studio. Saving without a credential (omitted or null) only retains it when the canonical full endpoint is unchanged; an empty credential explicitly clears it. The address, model and optional key are replaced as a single Windows Credential Manager record with local-machine persistence, scoped to the portable instance identity. They do not appear in app preferences, snapshots, export, or the portable data directory. Display and language preferences (`assistantFloating` / `translationLanguage`) remain separate and portable.

Translation settings can explicitly read the model directory before a model has been chosen or a connection saved. The native command requests `GET /models` beside the normalized `/chat/completions` path (e.g. `/v1/models` or `/tenant/v1/models`), with no request body or user text. Omitted/null credentials inherit only from the identical canonical Chat Completions URL; an empty credential requests without authentication, and a supplied credential applies just to the lookup. The catalog is not saved, and is bounded to 15 seconds, 1 MiB and 1,024 entries. The app lists valid distinct IDs from `data[].id`, without assuming they all support chat. An empty, missing or inaccessible catalog never prevents entering a model ID manually. Web preview shows labeled examples only and does not query a service.

Completion calls send only user-triggered question text and optional caller-selected context, or translation source and target language, with fixed per-operation system instructions. Reader requests do not contain tool definitions; model replies are treated as untrusted text. Request contents, replies, raw upstream error bodies, and credentials are not logged. Request text and optional context each allow 32 KiB; each batch allows 1–24 segments totaling at most 3,600 UTF-16 units. The wire request is bounded to 128 KiB, the response to 256 KiB (64 KiB of reply text), and the initial completion to 4,096 tokens (8,192 on the one empty-length retry). Page translation normally groups up to eight pieces / 1,400 UTF-16 units, and displays finished paragraphs incrementally. Only explicit output-limit or batch-format errors trigger smaller groups, with up to 16 extra page requests. A singleton uses the plain translation prompt; authorization and network failures stop the run while preserving completed paragraphs. Connections time out after 10 seconds and completions after 120 seconds total. Catalog and completion calls share two concurrent slots; excess calls fail promptly instead of queuing.

## Assistant workspace

Only the trusted `main` webview can run the workspace actions through the host dispatcher. None of these actions is exposed over HTTP, MCP, or to remote reader windows.

| Action | Request | Result |
| --- | --- | --- |
| `assistant_workspace_permission` | `{}` | `readOnly`, `confirm` (default), or `full` |
| `assistant_workspace_set_permission` | `{ permission, acknowledged }` | Effective permission; `full` requires explicit acknowledgement |
| `assistant_workspace_step` | `{ request: { step: 'send', text } }`, `continue`, or `resolve` with `{ id, approved }` | Plain reply, native operation receipt, single-use pending confirmation, or stopped |
| `assistant_workspace_stop` | `{ reset }` | Cancel pending/follow-up work; optionally discard conversation |

The native session keeps bounded, in-memory context. Each foreground step makes at most one completion and executes at most one typed tool; each turn is capped and rejects repeated calls, truncated output, unknown tools and extra arguments. The model never receives a dispatcher or a command string. Rust supplies authorization, permission-specific tool definitions, operation descriptions, and actual results. Approvals are expiring, single-use IDs; stale project tags and file identity are checked again at execution. Stop abandons pending work, not already admitted actions (which return a receipt). `full` skips confirmation for check updates without auto-download, subscribe to a public repository, acknowledge a single tag, or queue a vetted official attachment. `readOnly` excludes these operations at both tool declaration and dispatch. All modes can search saved records and list current attachments. A machine-local, model-bound toggle in `full` enables `local_diagnostic` for the three fixed read-only PowerShell queries: Windows version, PowerShell version, and system drive capacity. Only validated facts are returned; no paths, process output, account data or free-form parameters. `assistant_diagnostics_status` and `assistant_diagnostics_set` are desktop controls, not model tools. Lowering permissions revokes diagnostic access and clears the model history that might contain those facts.

The separate **Local Operations** panel is usable without a model. `assistant_local_run` accepts explicitly submitted PowerShell text, a full local `.ps1` / `.exe` / `.msi` path typed by the user, or a single-use selection from the native file picker (`assistant_local_pick`). Script and installer paths are validated at dispatch; a changed picker selection must be selected again. `assistant_local_stop` stops the current PowerShell process, not existing modifications or separately launched processes. The native layer preserves Windows execution policy and opens an installer without extra arguments or recording installation success. Raw commands, absolute paths and bounded output never enter the assistant transcript.

Mode is machine-local and bound to the canonical endpoint, model and credential. Saving a different connection clears the grant and the UI starts a new conversation. Cloud services receive the typed conversation and a small projection of results (names, versions, status and attachment metadata); no installation paths, upstream prose, account or secret projection is sent. The auxiliary translation, public GitHub and external downloader flows remain independent.

Old persisted HTTP preferences are ignored; the app starts no listener and does not ship the legacy client or executable. Existing historical task rows are not deleted. The manual desktop diagnostic copy remains available without any AI connection.

## Portable mode and delivery

Presence of `portable.flag` next to ReleaseHub.exe selects `data/` beside the executable; installed mode uses the platform app-data directory. A non-writable portable directory fails clearly instead of silently losing portability. Credentials are separate. Import/export migrates subscriptions, repository notes and portable preferences, while copying the portable folder migrates full non-secret local history and managed apps. Webpage logins, account-bound GitHub caches and proxy passwords remain machine-local.

Final distribution: Windows x64 EXE installer, portable ZIP (exe + portable.flag + quick-start guide). WebView2 is required; use the shared installed runtime and give an actionable missing-runtime explanation. No bundled private endpoints or developer credentials. Final artifact build is a manual `workflow_dispatch` after implementation and two concrete improvement rounds. Public CI permissions and artifact contents are explicitly reviewed.
