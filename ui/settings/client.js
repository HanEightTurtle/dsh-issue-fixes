// Settings and catalog refresh are independent of the recent-view browser entry.
window.__ModuleLoader__.load({
  id: 'dsh-issue-fixes-settings',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React
    const NS = 'issue-fixes-reasoning-levels'
    const BUNDLE = 'dsh-issue-fixes'
    const SERVICE = 'issueFixesReasoningLevels'
    const TABS = ['reasoning', 'glob']
    const en = {
      'title': 'Fix settings',
      'desc': 'DSH saves each tab to the active profile. If a home patch already overrides that component’s configuration, saving updates the shared patch and can affect other profiles.',
      'tabsLabel': 'Settings',
      'tab.reasoning': 'Reasoning levels',
      'tab.glob': 'glob-resilient',
      'rowUnavailable': 'The matching plugin row was not found; check that the whole plugin loaded.',
      'loadFailed': 'Could not read settings: {error}',
      'loading': 'Loading settings…',
      'retry': 'Retry',
      'otherNote': 'Use the switches under Components to turn each feature on or off. The settings and recent-view cache switches are independent.',
      'autoRefresh': 'Refresh catalogs automatically',
      'catalogAutoHint': 'Refresh at startup and every 3 days by default. When off, only manual refresh contacts the sources.',
      'manualHint': 'Fetch the GPT and DeepSeek catalogs and update model matches without changing your edits.',
      'defaultOn': 'Default: on',
      'resetDefault': 'Restore default',
      'resetAll': 'Restore all defaults',
      'modelsTitle': 'Models and catalog matching',
      'modelsDesc': 'The default matches the catalog by model name; unmatched models stay off. Disable or override individual models here; saved changes apply to the next request.',
      'modelsRefresh': 'Reload list',
      'modelsRefreshing': 'Reloading…',
      'noProviders': 'No registered models were found.',
      'providerFailed': 'Could not load models for this provider. Reload the list to retry.',
      'modelsFailed': 'Could not load model providers. Reload the list to retry.',
      'catalogUnavailable': 'Enable Reasoning levels under Components, then reload the model list.',
      'providerCount': '{count} models',
      'modelFollowDefault': 'Follow default ({value})',
      'modelMatched': 'matches {model}',
      'modelUnmatched': 'no catalog match',
      'modelDefaultMatched': 'name matches {model}',
      'modelDefaultUnmatched': 'name has no match, stays off',
      'modelOn': 'Use catalog levels',
      'modelOff': 'Turn catalog levels off',
      'levelsLabel': 'Catalog levels: {levels}',
      'timeoutMs': 'Timeout (ms)',
      'timeoutHint': 'Maximum: 2147483647 ms.',
      'timeoutPlaceholder': 'Default 30000',
      'invalidTimeout': 'Enter a positive whole number of milliseconds, or leave it empty for the default.',
      'excludes': 'Exclusions',
      'excludesHint': 'One glob per line. A leading ! is added if missing.',
      'excludesPlaceholder': 'e.g. temp/**',
      'defaultTimeout': 'Default: {value} (empty follows the built-in tool)',
      'defaultEmpty': 'Default: none',
      'save': 'Save',
      'saving': 'Saving…',
      'saved': 'Saved.',
      'saveFailed': 'Save failed: {error}',
      'refresh': 'Refresh subscription',
      'refreshing': 'Refreshing…',
      'sourceOk': '{label} catalog — models refreshed: {count}',
      'sourceFail': '{label} catalog refresh failed: {error}',
      'updated': 'The reasoning catalog was updated.',
      'unchanged': 'The reasoning catalog is unchanged.',
      'requestFailed': 'Refresh request failed: {error}',
    }
    const zh = {
      'title': '修复设置',
      'desc': '每个页签单独保存。DSH 通常写入当前配置档案（profile）；若该组件已有用户主目录（home）级配置覆盖，保存将更新共享配置，可能影响其他档案。',
      'tabsLabel': '设置',
      'tab.reasoning': '推理等级',
      'tab.glob': 'glob-resilient',
      'rowUnavailable': '找不到对应的插件行，请检查插件是否完整加载。',
      'loadFailed': '无法读取设置：{error}',
      'loading': '正在加载设置…',
      'retry': '重试',
      'otherNote': '可在下方的组件列表中分别启停各项功能。设置页与最近会话缓存的开关相互独立。',
      'autoRefresh': '自动刷新模型目录',
      'catalogAutoHint': '默认在启动时及此后每 3 天刷新一次。关闭后，仅手动刷新时访问订阅源。',
      'manualHint': '获取 GPT 和 DeepSeek 目录并更新模型匹配结果，不改动尚未保存的设置。',
      'defaultOn': '默认：开启',
      'resetDefault': '恢复默认',
      'resetAll': '全部恢复默认',
      'modelsTitle': '模型与目录匹配',
      'modelsDesc': '默认按模型名称匹配目录，未匹配的模型不启用。可逐个调整，保存后从下一次请求起生效。',
      'modelsRefresh': '重新加载列表',
      'modelsRefreshing': '正在加载…',
      'noProviders': '未找到已注册的模型。',
      'providerFailed': '无法加载此提供商的模型，请重新加载列表以重试。',
      'modelsFailed': '无法加载模型提供商，请重新加载列表以重试。',
      'catalogUnavailable': '请在下方“包含的组件”中启用“推理等级”，然后重新加载模型列表。',
      'providerCount': '{count} 个模型',
      'modelFollowDefault': '跟随默认（{value}）',
      'modelMatched': '匹配 {model}',
      'modelUnmatched': '未匹配目录',
      'modelDefaultMatched': '名称匹配 {model}',
      'modelDefaultUnmatched': '未匹配，不启用',
      'modelOn': '使用目录推理等级',
      'modelOff': '关闭目录推理等级',
      'levelsLabel': '目录等级：{levels}',
      'timeoutMs': '超时时间（毫秒）',
      'timeoutHint': '最大值：2147483647 毫秒。',
      'timeoutPlaceholder': '默认 30000',
      'invalidTimeout': '请输入正整数毫秒数（最大 2147483647），或留空使用默认值。',
      'excludes': '排除规则',
      'excludesHint': '每行一个 glob 表达式，缺少前缀 ! 时自动补齐。',
      'excludesPlaceholder': '例如 temp/**',
      'defaultTimeout': '默认：{value}（留空跟随内置工具）',
      'defaultEmpty': '默认：无',
      'save': '保存',
      'saving': '正在保存…',
      'saved': '已保存。',
      'saveFailed': '保存失败：{error}',
      'refresh': '手动刷新订阅',
      'refreshing': '正在刷新…',
      'sourceOk': '{label} 目录：已刷新 {count} 个模型',
      'sourceFail': '{label} 目录刷新失败：{error}',
      'updated': '推理目录已更新。',
      'unchanged': '推理目录没有变化。',
      'requestFailed': '刷新请求失败：{error}',
    }
    const CSS = `
.dsh-ifr-root { display: grid; gap: 12px; max-width: 780px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dsh-ifr-header { display: grid; gap: 2px; }
.dsh-ifr-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; }
.dsh-ifr-desc { margin: 0; color: var(--dsw-alias-label-secondary); }
.dsh-ifr-hint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dsh-ifr-line { margin: 0; color: var(--dsw-alias-label-secondary); }
.dsh-ifr-error { margin: 0; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-ifr-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px; padding: 3px; border-radius: 10px; background: var(--dsw-alias-bg-module-platform); }
.dsh-ifr-tab { box-sizing: border-box; min-width: 0; height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-weight: 500; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: background-color 140ms ease, color 140ms ease; }
.dsh-ifr-tab[aria-selected='true'] { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 2px var(--dsw-alias-border-l1); }
@media (hover: hover) { .dsh-ifr-tab:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.dsh-ifr-tab:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.dsh-ifr-panel { display: grid; gap: 0; padding: 4px 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.dsh-ifr-section { display: grid; gap: 10px; padding: 14px 0; }
.dsh-ifr-section + .dsh-ifr-section { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-ifr-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.dsh-ifr-rowText { display: grid; gap: 2px; min-width: 0; }
.dsh-ifr-label { color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsh-ifr-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 38px; height: 22px; padding: 3px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; transition: background-color 140ms ease; }
.dsh-ifr-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.dsh-ifr-switch:disabled { cursor: not-allowed; opacity: 0.45; }
.dsh-ifr-switch:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dsh-ifr-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 140ms ease; }
.dsh-ifr-switch[aria-checked='false'] .dsh-ifr-thumb { background: var(--dsw-alias-switch-thumb); }
.dsh-ifr-switch[aria-checked='true'] .dsh-ifr-thumb { transform: translateX(16px); }
.dsh-ifr-field { display: grid; gap: 6px; }
.dsh-ifr-fieldHead { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dsh-ifr-default { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsh-ifr-input, .dsh-ifr-select { box-sizing: border-box; width: 100%; min-width: 0; padding: 7px 10px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: 8px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; }
.dsh-ifr-input:focus, .dsh-ifr-select:focus { outline: none; border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent); }
textarea.dsh-ifr-input { resize: vertical; min-height: 72px; }
.dsh-ifr-link { border: 0; padding: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }
.dsh-ifr-link:disabled { opacity: 0.4; cursor: default; text-decoration: none; }
@media (hover: hover) { .dsh-ifr-link:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.dsh-ifr-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3); }
.dsh-ifr-buttonPrimary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); box-shadow: none; }
@media (hover: hover) { .dsh-ifr-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
@media (hover: hover) { .dsh-ifr-buttonPrimary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); } }
.dsh-ifr-button:disabled { cursor: not-allowed; opacity: 0.45; }
.dsh-ifr-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dsh-ifr-headActions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-ifr-provider { display: grid; gap: 8px; padding: 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.dsh-ifr-provider + .dsh-ifr-provider { margin-top: 2px; }
.dsh-ifr-providerHead { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dsh-ifr-providerName { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; flex-wrap: wrap; }
.dsh-ifr-providerName strong { font-size: 13px; }
.dsh-ifr-count { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsh-ifr-code { overflow-wrap: anywhere; font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsh-ifr-models { display: grid; gap: 6px; }
.dsh-ifr-model { display: grid; grid-template-columns: minmax(0, 1fr) minmax(160px, 220px); align-items: center; gap: 8px 12px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.dsh-ifr-modelInfo { display: grid; gap: 2px; min-width: 0; }
.dsh-ifr-modelName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.dsh-ifr-badges { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.dsh-ifr-badge { display: inline-flex; align-items: center; max-width: 100%; padding: 1px 6px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-ifr-badgeOk { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }
.dsh-ifr-refresh { display: grid; gap: 8px; }
.dsh-ifr-result { display: grid; gap: 4px; }
@media (max-width: 560px) { .dsh-ifr-model { grid-template-columns: minmax(0, 1fr); } .dsh-ifr-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (prefers-reduced-motion: reduce) { .dsh-ifr-tab, .dsh-ifr-switch, .dsh-ifr-thumb { transition: none; } }
`
    const strictCodec = typeSymbol => ({
      mode: 'strict',
      typeSymbol,
      create: () => ({ parse: value => value }),
    })
    const contribution = {
      package: 'dsh-issue-fixes-settings',
      descriptors: [
        {
          id: 'dsh-issue-fixes-settings#issueFixesReasoningLevels/refresh',
          service: SERVICE,
          namespace: SERVICE,
          method: 'refresh',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'src-json' },
        },
        {
          id: 'dsh-issue-fixes-settings#issueFixesReasoningLevels/readConfig',
          service: SERVICE,
          namespace: SERVICE,
          method: 'readConfig',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'src-json' },
        },
        {
          id: 'dsh-issue-fixes-settings#issueFixesReasoningLevels/updateConfig',
          service: SERVICE,
          namespace: SERVICE,
          method: 'updateConfig',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'section', wire: 'section', source: 'json', codec: strictCodec('issue-fixes#settings-section') },
            { name: 'patch', wire: 'patch', source: 'json', codec: strictCodec('issue-fixes#settings-patch') },
          ],
          result: { mode: 'src-json' },
        },
        {
          id: 'dsh-issue-fixes-settings#issueFixesReasoningLevels/listModels',
          service: SERVICE,
          namespace: SERVICE,
          method: 'listModels',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'src-json' },
        },
      ],
    }
    function errorText(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
      return String(error)
    }
    function sourceLabel(key) {
      if (key === 'openai') return 'gpt-*'
      if (key === 'deepseek') return 'deepseek-*'
      return key
    }
    function cloneOverrides(value) {
      const result = {}
      if (value === null || typeof value !== 'object') return result
      for (const [provider, models] of Object.entries(value)) {
        if (models === null || typeof models !== 'object') continue
        result[provider] = { ...models }
      }
      return result
    }
    function overrideOf(overrides, provider, model) {
      const value = overrides?.[provider]?.[model]
      return value === 'on' || value === 'off' ? value : ''
    }
    function parseTimeout(text) {
      const value = String(text ?? '').trim()
      if (!value) return null
      if (!/^\d+$/.test(value)) throw new Error('invalid timeout')
      const number = Number(value)
      if (!Number.isSafeInteger(number) || number < 1 || number > 2_147_483_647) throw new Error('invalid timeout')
      return number
    }
    function parseExcludes(text) {
      return [...new Set(String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))]
    }
    function globDraft(glob) {
      return {
        timeoutMs: glob.timeoutMs === undefined ? '' : String(glob.timeoutMs),
        excludes: glob.excludes.join('\n'),
      }
    }

    function ResultView(props) {
      const { result, t } = props
      const rows = []
      if (result.error !== undefined) {
        rows.push(h('p', { key: 'request', className: 'dsh-ifr-error' },
          result.code === 'unavailable' ? t('catalogUnavailable') : t('requestFailed', { error: result.error })))
      }
      const sources = result.sources
      if (sources !== undefined && sources !== null) {
        for (const key of ['openai', 'deepseek']) {
          const source = sources[key]
          if (source === undefined || source === null) continue
          rows.push(source.ok
            ? h('p', { key, className: 'dsh-ifr-line' },
              t('sourceOk', { label: sourceLabel(key), count: source.count }))
            : h('p', { key, className: 'dsh-ifr-error' },
              t('sourceFail', { label: sourceLabel(key), error: String(source.error ?? '') })))
        }
        if (result.error === undefined && (sources.openai?.ok || sources.deepseek?.ok)) {
          rows.push(h('p', { key: 'changed', className: 'dsh-ifr-line' },
            t(result.updated ? 'updated' : 'unchanged')))
        }
      }
      return rows
    }

    function SettingsSection(props) {
      const { t, readConfig, listModels, updateConfig, refresh } = props
      const [state, setState] = useState({
        tab: 'reasoning',
        loaded: false,
        data: null,
        drafts: null,
        loadError: '',
        models: null,
        modelsError: '',
        modelsBusy: false,
        saving: false,
        message: null,
        refreshBusy: false,
        refreshResult: undefined,
      })
      const update = patch => setState(prev => ({ ...prev, ...patch }))
      const updateDraft = patch => setState(prev => ({ ...prev, drafts: { ...prev.drafts, ...patch }, message: null }))
      const failure = text => ({ kind: 'error', text })
      const reloadModels = async () => {
        update({ modelsBusy: true, modelsError: '' })
        const result = await listModels()
        if (!result.ok) return update({ modelsBusy: false, modelsError: result.code === 'unavailable' ? t('catalogUnavailable') : t('modelsFailed') })
        setState(prev => ({
          ...prev, models: result.value, modelsBusy: false,
          refreshResult: prev.refreshResult?.code === 'unavailable' ? undefined : prev.refreshResult,
        }))
      }
      const loadAll = async () => {
        update({ loaded: false })
        const config = await readConfig()
        if (!config.ok) return update({ loaded: true, loadError: config.error ?? '' })
        const data = config.value
        update({ loaded: true, data, drafts: { ...data.reasoning, ...globDraft(data.glob) } })
        void reloadModels()
      }
      useEffect(() => {
        void loadAll()
      }, [])

      const setModelOverride = (provider, model, value) => {
        setState(prev => {
          if (prev.drafts === null) return prev
          const overrides = cloneOverrides(prev.drafts.reasoningModels)
          if (value === 'on' || value === 'off') {
            overrides[provider] = { ...(overrides[provider] ?? {}), [model]: value }
          } else if (overrides[provider]) {
            delete overrides[provider][model]
            if (Object.keys(overrides[provider]).length === 0) delete overrides[provider]
          }
          return { ...prev, drafts: { ...prev.drafts, reasoningModels: overrides }, message: null }
        })
      }
      const save = async () => {
        const { drafts, tab } = state
        if (!drafts || state.saving) return
        let patch
        try {
          patch = tab === 'reasoning'
            ? { autoRefresh: drafts.autoRefresh, reasoningModels: drafts.reasoningModels }
            : { timeoutMs: parseTimeout(drafts.timeoutMs), excludes: parseExcludes(drafts.excludes) }
        } catch {
          update({ message: failure(t('invalidTimeout')) })
          return
        }
        update({ saving: true, message: null })
        const result = await updateConfig(tab, patch)
        if (!result.ok) {
          update({ saving: false, message: failure(t('saveFailed', { error: result.error ?? '' })) })
          return
        }
        const saved = tab === 'reasoning' ? result.value : globDraft(result.value)
        setState(prev => ({
          ...prev,
          saving: false,
          data: { ...prev.data, [tab]: result.value },
          drafts: prev.drafts === drafts ? { ...drafts, ...saved } : prev.drafts,
          message: prev.drafts === drafts ? { kind: 'ok', text: t('saved') } : null,
        }))
      }
      const runRefresh = async () => {
        update({ refreshBusy: true, refreshResult: undefined })
        const result = await refresh()
        update({ refreshBusy: false, refreshResult: result })
        if (result.ok || Object.values(result.sources ?? {}).some(source => source.ok)) void reloadModels()
      }

      const renderSave = () => h('div', { key: 'save', className: 'dsh-ifr-section' },
        h('div', { className: 'dsh-ifr-actions' },
          h('button', {
            type: 'button',
            'data-action': 'save-' + state.tab,
            className: 'dsh-ifr-button dsh-ifr-buttonPrimary',
            disabled: state.saving || (state.tab === 'reasoning' && state.refreshBusy),
            onClick: save,
          }, state.saving ? t('saving') : t('save'))))

      const renderSwitch = (checked, label, onToggle) => h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        disabled: state.saving,
        className: 'dsh-ifr-switch',
        onClick: onToggle,
      }, h('span', { className: 'dsh-ifr-thumb' }))

      const renderDefaultButton = (isDefault, onReset, key) => h('button', {
        key,
        type: 'button',
        'data-action': key,
        className: 'dsh-ifr-link',
        disabled: state.saving || isDefault,
        onClick: onReset,
      }, t('resetDefault'))

      const renderModels = () => {
        const drafts = state.drafts
        const overrides = drafts.reasoningModels
        const hasOverrides = Object.keys(overrides).length > 0
        const providers = (state.models?.providers ?? []).filter(provider => provider.error || provider.models.length > 0)
        return h('div', { key: 'models', className: 'dsh-ifr-section' },
          h('div', { className: 'dsh-ifr-row' },
            h('div', { className: 'dsh-ifr-rowText' },
              h('span', { className: 'dsh-ifr-label' }, t('modelsTitle')),
              h('p', { className: 'dsh-ifr-desc' }, t('modelsDesc'))),
            h('div', { className: 'dsh-ifr-headActions' },
              h('button', {
                type: 'button',
                'data-action': 'reset-models',
                className: 'dsh-ifr-link',
                disabled: state.saving || !hasOverrides,
                onClick: () => updateDraft({ reasoningModels: {} }),
              }, t('resetAll')),
              h('button', {
                type: 'button',
                'data-action': 'models-refresh',
                className: 'dsh-ifr-button',
                disabled: state.saving || state.refreshBusy || state.modelsBusy,
                onClick: () => { void reloadModels() },
              }, state.modelsBusy ? t('modelsRefreshing') : t('modelsRefresh')))),
          state.modelsBusy ? h('progress', { 'aria-label': t('modelsRefreshing') }) : null,
          state.modelsError === '' ? null : h('p', { className: 'dsh-ifr-error', role: 'alert' },
            t('modelsTitle') + ': ' + state.modelsError),
          state.models === null || state.modelsError
            ? null
            : providers.length === 0
              ? h('p', { className: 'dsh-ifr-line' }, t('noProviders'))
              : providers.map(provider => h('div', { key: provider.id, className: 'dsh-ifr-provider' },
                h('div', { className: 'dsh-ifr-providerHead' },
                  h('div', { className: 'dsh-ifr-providerName' },
                    h('strong', null, provider.name || provider.id),
                    provider.name !== undefined && provider.name !== provider.id
                      ? h('code', { className: 'dsh-ifr-code' }, provider.id)
                      : null),
                  provider.error ? null : h('span', { className: 'dsh-ifr-count' },
                    t('providerCount', { count: provider.models.length }))),
                provider.error ? h('p', { className: 'dsh-ifr-error', role: 'alert' }, t('providerFailed')) : null,
                h('div', { className: 'dsh-ifr-models' }, provider.models.map(model => {
                  const matched = model.matched !== null
                  const value = overrideOf(overrides, provider.id, model.id)
                  const defaultText = matched
                    ? t('modelDefaultMatched', { model: model.matched })
                    : t('modelDefaultUnmatched')
                  return h('div', { key: model.id, className: 'dsh-ifr-model' },
                    h('div', { className: 'dsh-ifr-modelInfo' },
                      h('span', { className: 'dsh-ifr-modelName', title: model.id }, model.name || model.id),
                      model.name !== model.id ? h('code', { className: 'dsh-ifr-code' }, model.id) : null,
                      h('div', { className: 'dsh-ifr-badges' },
                        matched
                          ? h('span', { className: 'dsh-ifr-badge dsh-ifr-badgeOk' },
                            t('modelMatched', { model: model.matched }))
                          : h('span', { className: 'dsh-ifr-badge' }, t('modelUnmatched')),
                        matched && model.levels.length > 0
                          ? h('span', { className: 'dsh-ifr-badge' },
                            t('levelsLabel', { levels: model.levels.join(' · ') }))
                          : null)),
                    h('select', {
                      className: 'dsh-ifr-select',
                      'data-model': provider.id + '/' + model.id,
                      'aria-label': provider.id + ': ' + model.id,
                      disabled: state.saving,
                      value,
                      onChange: event => setModelOverride(provider.id, model.id, event.target.value),
                    },
                    h('option', { value: '' }, t('modelFollowDefault', { value: defaultText })),
                    h('option', { value: 'on', disabled: !matched }, t('modelOn')),
                    h('option', { value: 'off' }, t('modelOff'))))
                })))))
      }

      const renderReasoning = () => {
        const drafts = state.drafts
        return [
          renderModels(),
          h('div', { key: 'auto', className: 'dsh-ifr-section' },
            h('div', { className: 'dsh-ifr-row' },
              h('div', { className: 'dsh-ifr-rowText' },
                h('div', { className: 'dsh-ifr-fieldHead' },
                  h('span', { className: 'dsh-ifr-label' }, t('autoRefresh')),
                  h('span', { className: 'dsh-ifr-default' }, t('defaultOn'))),
                h('p', { className: 'dsh-ifr-desc' }, t('catalogAutoHint'))),
              h('div', { className: 'dsh-ifr-headActions' },
                renderDefaultButton(drafts.autoRefresh === true,
                  () => updateDraft({ autoRefresh: true }), 'reset-auto'),
                renderSwitch(drafts.autoRefresh, t('autoRefresh'),
                  () => updateDraft({ autoRefresh: !drafts.autoRefresh }))))),
          renderSave(),
          h('div', { key: 'refresh', className: 'dsh-ifr-section' },
            h('div', { className: 'dsh-ifr-row' },
              h('div', { className: 'dsh-ifr-rowText' },
                h('span', { className: 'dsh-ifr-label' }, t('refresh')),
                h('p', { className: 'dsh-ifr-hint' }, t('manualHint'))),
              h('button', {
                type: 'button',
                'data-action': 'refresh',
                className: 'dsh-ifr-button',
                disabled: state.saving || state.refreshBusy || state.modelsBusy,
                onClick: runRefresh,
              }, state.refreshBusy ? t('refreshing') : t('refresh'))),
            state.refreshBusy ? h('progress', { 'aria-label': t('refreshing') }) : null,
            h('div', { role: 'status', 'aria-atomic': true, className: 'dsh-ifr-result' },
              state.refreshResult === undefined ? null : h(ResultView, { result: state.refreshResult, t }))),
        ]
      }

      const renderGlob = () => {
        const drafts = state.drafts
        const defaults = state.data?.defaults ?? { timeoutMs: 30000 }
        return [
          h('div', { key: 'timeout', className: 'dsh-ifr-section' },
            h('div', { className: 'dsh-ifr-field' },
              h('div', { className: 'dsh-ifr-fieldHead' },
                h('span', { className: 'dsh-ifr-label' }, t('timeoutMs')),
                renderDefaultButton(drafts.timeoutMs === '', () => updateDraft({ timeoutMs: '' }), 'reset-timeout')),
              h('input', {
                className: 'dsh-ifr-input',
                type: 'text',
                inputMode: 'numeric',
                'data-field': 'timeoutMs',
                'aria-label': t('timeoutMs'),
                disabled: state.saving,
                placeholder: t('timeoutPlaceholder'),
                value: drafts.timeoutMs,
                onChange: event => updateDraft({ timeoutMs: event.target.value }),
              }),
              h('span', { className: 'dsh-ifr-hint' },
                t('defaultTimeout', { value: defaults.timeoutMs ?? 30000 }) + ' · ' + t('timeoutHint')))),
          h('div', { key: 'excludes', className: 'dsh-ifr-section' },
            h('div', { className: 'dsh-ifr-field' },
              h('div', { className: 'dsh-ifr-fieldHead' },
                h('span', { className: 'dsh-ifr-label' }, t('excludes')),
                renderDefaultButton(drafts.excludes === '', () => updateDraft({ excludes: '' }), 'reset-excludes')),
              h('textarea', {
                className: 'dsh-ifr-input',
                rows: 3,
                'data-field': 'excludes',
                'aria-label': t('excludes'),
                disabled: state.saving,
                placeholder: t('excludesPlaceholder'),
                value: drafts.excludes,
                onChange: event => updateDraft({ excludes: event.target.value }),
              }),
              h('span', { className: 'dsh-ifr-hint' }, t('excludesHint') + ' ' + t('defaultEmpty')))),
          renderSave(),
        ]
      }

      const selectTab = key => {
        if (state.saving) return
        setState(prev => ({ ...prev, tab: key, message: null }))
        if (key === 'reasoning' && !state.refreshBusy && !state.modelsBusy) void reloadModels()
      }
      const onTabKeyDown = (event, key) => {
        const index = TABS.indexOf(key)
        let nextIndex
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length
        else if (event.key === 'ArrowLeft') nextIndex = (index + TABS.length - 1) % TABS.length
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = TABS.length - 1
        else return
        event.preventDefault()
        selectTab(TABS[nextIndex])
        event.currentTarget?.parentElement?.children?.[nextIndex]?.focus?.()
      }

      const header = [
        h('style', { key: 'style' }, CSS),
        h('div', { key: 'head', className: 'dsh-ifr-header' },
          h('h4', { className: 'dsh-ifr-title' }, t('title')),
          h('p', { className: 'dsh-ifr-desc' }, t('desc'))),
      ]
      if (!state.loaded) {
        return h('div', { className: 'dsh-ifr-root', 'aria-busy': true }, header,
          h('p', { className: 'dsh-ifr-line' }, t('loading')))
      }
      if (state.data === null) {
        return h('div', { className: 'dsh-ifr-root' }, header,
          h('p', { className: 'dsh-ifr-error', role: 'alert' },
            t('loadFailed', { error: state.loadError === '' ? t('rowUnavailable') : state.loadError })),
          h('div', { className: 'dsh-ifr-actions' },
            h('button', { type: 'button', className: 'dsh-ifr-button', onClick: () => { void loadAll() } }, t('retry'))))
      }
      return h('div', { className: 'dsh-ifr-root', 'aria-busy': state.saving || state.refreshBusy || state.modelsBusy },
        header,
        h('div', { className: 'dsh-ifr-tabs', role: 'tablist', 'aria-label': t('tabsLabel') },
          TABS.map(key => h('button', {
            key,
            type: 'button',
            role: 'tab',
            disabled: state.saving,
            id: 'dsh-ifr-tab-' + key,
            'data-value': key,
            'aria-selected': state.tab === key,
            'aria-controls': 'dsh-ifr-panel-' + key,
            tabIndex: state.tab === key ? 0 : -1,
            className: 'dsh-ifr-tab',
            onClick: () => selectTab(key),
            onKeyDown: event => { onTabKeyDown(event, key) },
          }, t('tab.' + key)))),
        h('div', {
          role: 'tabpanel',
          id: 'dsh-ifr-panel-' + state.tab,
          'aria-labelledby': 'dsh-ifr-tab-' + state.tab,
          className: 'dsh-ifr-panel',
        }, state.tab === 'reasoning' ? renderReasoning() : renderGlob()),
        state.message === null ? null : h('p', {
          role: state.message.kind === 'error' ? 'alert' : 'status',
          className: state.message.kind === 'error' ? 'dsh-ifr-error' : 'dsh-ifr-line',
        }, state.message.text),
        h('p', { className: 'dsh-ifr-hint' }, t('otherNote')))
    }

    function registerUi(ctx, remote) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'issue-fixes-reasoning-levels: dictionaries')
      const refresh = async () => {
        try {
          const result = await remote.refresh()
          if (!result.ok) return { ok: false, updated: false, sources: {}, error: errorText(result.error) }
          return result.value
        } catch (error) {
          return { ok: false, updated: false, sources: {}, error: errorText(error) }
        }
      }
      const invoke = async operation => {
        try {
          const result = await operation()
          if (!result.ok) return { ok: false, code: 'remote', error: errorText(result.error) }
          return result.value
        } catch (error) {
          return { ok: false, code: 'remote', error: errorText(error) }
        }
      }
      const readConfig = () => invoke(() => remote.readConfig())
      const updateConfig = (section, patch) => invoke(() => remote.updateConfig(section, patch))
      const listModels = () => invoke(() => remote.listModels())
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE,
        locale: NS,
        inject: () => ({ refresh, readConfig, listModels, updateConfig }),
      }, SettingsSection))
    }
    async function apply(ctx) {
      const disposeRemote = await ctx.remote.$mount(contribution)
      const ui = ctx.inject(['remote.' + SERVICE, 'slots', 'locale'], (scope) => {
        registerUi(scope, scope.remote[SERVICE])
      })
      try {
        await ui
      } catch (error) {
        await ui.dispose()
        await disposeRemote()
        throw error
      }
      return async () => {
        try { await ui.dispose() } finally { await disposeRemote() }
      }
    }
    return { inject: ['remote', 'typert'], apply }
  },
})
