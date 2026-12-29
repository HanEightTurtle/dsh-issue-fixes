# dsh-issue-fixes

Fixes for DeepSeek Harness (DSH) 0.3 with no third-party runtime dependencies. The switch at the top of **Plugins → DSH issue fixes** controls the whole bundle. Under **Components**, each switch controls only its own feature. The settings page and bundle description support English and Chinese.

| Row ID | Purpose |
| --- | --- |
| `issue-fixes-escalation-args` | Repairs sandbox arguments on built-in tools declaring the DSH protocol. |
| `issue-fixes-stream-retry` | Reclassifies known stream interruptions and server overloads for bounded retries. |
| `issue-fixes-glob-resilient` | Adds timeouts, exclusions and partial results to local `glob` and `grep`. |
| `issue-fixes-recent-view-cache` | Caches the last page of recent Sessions without keeping a live history stream. |
| `issue-fixes-reasoning-levels` | **Reasoning levels** adds levels for compatible GPT and DeepSeek models. Turning it off stops catalog refreshes without disabling other components. |
| `issue-fixes-settings` | Provides **Fix settings** and its remote service. Turning it off does not disable the cache or reasoning. |

## Installation

Requires Node.js 22 or later and DSH `>=0.3.0-rc.3 <0.4.0-0`. Clone the repository and select the local directory in DSH Web → **Plugins → Add plugin**, then complete the prompts. The package is not published to npm and creates no release tags.

Enable `issue-fixes-settings` for the two **Fix settings** tabs: **Reasoning levels** and **glob-resilient**. Save each tab separately. **DSH normally writes to the active profile. If a home patch already overrides that row’s configuration, saving edits the shared home patch and may affect other profiles.** No upstream package is rewritten.

**Upgrading:** Overrides for `id: issue-fixes-reasoning-levels` with `name: dsh-issue-fixes` still apply, including `disabled` and custom sources. The cache and settings page have independent switches under `dsh-issue-fixes/recent-view-cache` and `dsh-issue-fixes/settings`, enabled by default. If you disabled the old combined row to avoid caching, also turn off `issue-fixes-recent-view-cache`. See [configuration](docs/project.md#configuration) if you manually specified a module name in an override.

## Tool calls, search, and retries

`escalation-args` adds an escalation justification or removes an orphaned one only when a tool-call block ends. It leaves calls with missing matching tool declarations, unknown tools, invalid permission values, and invalid JSON unchanged. The plugin does not change tool permissions or approval rules. See [tool argument boundaries](docs/limitations.md#escalation-args).

`stream-retry` reclassifies known stream truncations from `PI_AI_ERROR` to `TRANSPORT` and overloads to `SERVER` without rewriting the classification from HTTP 4xx bodies. Agents use the `normal` policy captured when preparing the request; when a failure is retryable and the server requests a wait beyond the policy cap, the built-in retry executor uses local bounded backoff instead. Retries still consume budget and can incur extra billing. **To wait as long as the server asks, raise `retryPolicy.backoff.maxDelayMs`.** `always` removes the attempt cap, not the wait cap. See [runtime boundaries](docs/limitations.md#stream-retry) for the exact matching phrases and direct-stream differences.

`glob-resilient` runs approved local built-in `glob` and `grep` through the system `rg`, keeping preset limits. Both can return partial results for unreadable subtrees; `grep` also handles child paths that disappear. A missing root returns `FS_NOT_FOUND`. Configure timeout and exclusions under **Fix settings → glob-resilient**. If an older `rg` rejects a regex, `grep` can retry with DSH’s bundled engine **only without custom timeout or exclusions**. See [fallback conditions](docs/limitations.md#glob-resilient).

## Recent-session cache

When leaving a recent view, the view no longer keeps a live history stream. Returning shows the in-memory last-page preview first, keeps the DSH “Loading history…” indicator, and becomes ready when fresh history arrives. Paging skips the cache; when a recent view is evicted, its preview is released even if an attachment draft remains. Drafts, unread state, and pending answers remain owned by DSH. Enable or disable the feature with the `recent-view-cache` row switch under **Components**. See [runtime boundaries](docs/limitations.md#recent-view-cache).

## Reasoning levels and subscription

- `gpt-*` entries come from OpenAI Codex [models.json](https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json). `deepseek-*` entries come from the models.dev [DeepSeek model catalog](https://github.com/anomalyco/models.dev/tree/dev/providers/deepseek/models), including `base_model` aliases.
- By default the catalog is matched by model name (exact ID or last segment after `/`). A match fills in levels on compatible protocol routes; unusual local model names that do not match stay `off`. Claude and models with unsupported protocols or explicitly disabled reasoning are not rewritten. **Fix settings → Reasoning levels → Models and catalog matching** lists providers with models and lets you choose **Use catalog levels**, **Turn catalog levels off**, or **Follow default** per model, plus **Restore all defaults**. Advanced overrides are stored in `reasoningModels` on the `reasoning-levels` row; see [configuration](docs/project.md#configuration). Toggle the feature itself under **Components → Reasoning levels**. Manual levels take priority, and recognizable opt-out declarations are preserved by default.
- When the catalog allows it, `Ultra` uses a supported native level and adds planning, verification, and delegation guidance; `Persistent` uses a free non-`off` slot on Responses-style APIs to send `disabled` and adds long-running work guidance. Neither adds tools, task deadlines, or execution permissions.
- With reasoning and settings enabled, use **Plugins → dsh-issue-fixes → Fix settings → Reasoning levels → Refresh subscription**. Results show a model count or failure per source. If either source succeeds, the list updates without replacing unsaved edits. A failed provider is flagged, not hidden as empty.
- Both sources are fetched in parallel at startup and every 3 days by default. **If you use only local models or the session cache, turn off “Refresh catalogs automatically” on the Reasoning levels tab**; startup and scheduled fetches then stop contacting the sources. Manual refresh still contacts the configured sources. A failed refresh keeps that source's in-memory catalog and does not change prepared requests.
- Saving overrides keeps a manually refreshed catalog on the same host with unchanged sources. After restarting DSH or changing a source, refresh again if automatic refresh is off.

## Verification and maintenance

```sh
npm run check  # validate manifest, mounted rows, resources, and script syntax
npm test       # offline tests; starts no DSH and contacts no real services
```

[Documentation index](docs/README.md) · [Configuration and verification](docs/project.md) · [Runtime boundaries](docs/limitations.md) · [MIT license](LICENSE)
