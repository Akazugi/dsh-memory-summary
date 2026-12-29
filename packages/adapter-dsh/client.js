/*
 * DSH client half for dsh-memory-summary.
 *
 * Registers a native Settings section, a global main panel and its sidebar
 * entry through the slots/locale services. All reads and user-triggered actions
 * go through the same-origin Host bridge (/memory-summary/api); nothing here
 * talks to a model, Hub files or disk.
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-summary',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const NS = 'memorySummary'
    const PANEL_ID = 'memory-summary'
    const API_PATH = '/memory-summary/api'
    const ACTION_HEADER = 'x-memory-summary-action'

    const ZH = {
      nav: '记忆摘要',
      title: '记忆摘要',
      subtitle: '一份持续更新的背景资料。同步和历史恢复只会在你点击时发生。',
      refresh: '刷新状态',
      refreshing: '正在刷新…',
      loading: '正在读取摘要状态…',
      current: '当前摘要',
      updatedAt: '更新时间',
      lastChange: '最近变动',
      lastSyncLabel: '上次从记忆源同步',
      never: '尚未更新',
      sectionModel: '辅助模型',
      modelHint: '自动摘要与手动同步都使用这里选择的辅助模型。选项来自 DSH 当前可调用的模型列表；所选模型使用其支持的最低推理强度。',
      modelLabel: '选择辅助模型',
      modelFollowDefault: '跟随 DSH 辅助模型设置',
      modelApply: '应用辅助模型',
      modelSaving: '正在保存…',
      modelSaved: '辅助模型选择已保存：',
      modelFollowingSaved: '已改回跟随 DSH 辅助模型设置。',
      modelUnavailable: '所选模型当前不在可调用列表中，请重新选择或改回跟随 DSH 设置。',
      modelCatalogEmpty: '当前没有可列出、可调用的模型；可改回跟随 DSH 设置或稍后刷新。',
      modelCatalogUnavailable: '暂时无法读取当前可调用模型列表。可稍后点「刷新状态」，或改回跟随 DSH 设置。',
      modelUnavailableSuffix: '（当前不可用）',
      modelProviderFailures: '个提供方当前无法列出模型，已从选项中隐藏。',
      modelEffective: '当前生效',
      modelFollowingShort: '跟随 DSH 辅助模型设置',
      sectionAutomation: '自动摘要与用量',
      automationHint: '控制后台自动摘要是否运行及调用节奏。关闭自动摘要或达到上限时，手动同步仍可使用；恢复历史摘要不调用模型。',
      autoUpdateLabel: '自动摘要',
      autoUpdateOn: '已开启',
      autoUpdateOff: '已关闭',
      autoUpdateConfigHint: '仅控制有信息的完成回合后台自动更新，不影响手动同步。',
      dailyLimitLabel: '每日自动调用上限',
      dailyLimitUnlimited: '不限制',
      dailyUnit: '次/天',
      cooldownLabel: '自动调用最小间隔',
      cooldownNone: '无冷却',
      cooldownSeconds: '秒',
      cooldownMinutes: '分钟',
      cooldownHours: '小时',
      automationApply: '保存自动摘要设置',
      automationSaving: '正在保存设置…',
      automationSaved: '自动摘要设置已保存。',
      usageTodayLabel: '今日自动调用',
      usageLifetimeLabel: '累计',
      usageAutoLabel: '自动调用',
      usageUpdatesLabel: '更新',
      usageNoopsLabel: '无改动',
      usageFailuresLabel: '失败',
      usageSkippedLimitLabel: '超限跳过',
      usageSkippedCooldownLabel: '冷却跳过',
      usageManualLabel: '手动同步',
      usageManualSuccessLabel: '成功',
      usageManualFailuresLabel: '失败',
      usageRestoresLabel: '恢复次数',
      usageLastAutoLabel: '最近自动调用',
      usageLastManualLabel: '最近手动同步',
      usageNever: '尚无',
      usageLastErrorLabel: '上次错误',
      emptySummary: '当前还没有摘要。先进行几轮有意义对话，下一次更新后会出现在这里。',
      actionUpdate: '自动摘要',
      actionMemorySync: '手动同步记忆源',
      actionRestore: '恢复历史摘要',
      actionUnknown: '更新',
      sectionSync: '从记忆源同步',
      hubTitle: 'DSH Memory Hub',
      hubHint: '读取一次当前工作区可见的已审核 Hub 记忆，并调用一次辅助模型重新整理整份摘要；不会自动同步。',
      sourceHint: '读取这个记忆源一次，并调用一次辅助模型重新整理整份摘要；不会自动同步。',
      syncHub: '同步一次 Hub 记忆',
      syncOnce: '同步一次',
      noSources: '没有检测到可用的记忆源。',
      syncing: '正在同步…',
      busyOther: '另一项同步或恢复正在进行，请稍候。',
      sectionHistory: '历史摘要',
      historyHint: '每次摘要被替换前都会自动留档，默认保留最近 10 份。恢复前会先保存当前摘要，所以可以再次撤销。',
      historyEmpty: '暂无历史摘要。第一次摘要被更新后，这里会保留上一份。',
      historyVersion: '历史摘要',
      savedAt: '留档时间',
      reasonBeforeUpdate: '自动更新前',
      reasonBeforeMemorySync: '手动同步前',
      reasonBeforeRestore: '回滚前',
      reasonUnknown: '历史摘要',
      preview: '查看内容',
      hide: '收起内容',
      restore: '恢复此摘要',
      cancel: '取消',
      confirmRestore: '确认恢复此摘要',
      restoring: '正在恢复…',
      syncDone: '同步完成，摘要已更新。',
      syncNoop: '同步完成；辅助模型认为当前摘要已足够，没有改动。',
      restoreDone: '已恢复所选内容，并保留了当前摘要。',
      restoreNoop: '当前内容已与该历史摘要相同，无需恢复。',
      actionFailed: '操作未完成：',
      requestFailed: '请求失败：',
      entriesUsed: '条纳入',
      entriesOmitted: '条省略',
      errNoWorkspace: '还没有可用于解析 Hub 工作区的工作目录，请先在任一工作区会话中发一条消息后再试。',
      errNoHubConfig: '没有找到 Hub 配置，无法作为记忆源读取。',
      errHubConfigInvalid: 'Hub 配置无法解析。',
      errNoHubRoot: 'Hub 配置里没有可读的根目录。',
      errEmpty: '当前工作区没有可同步的已审核 Hub 记忆。',
      errUnknownSource: '未知的记忆源。',
      errDisposed: '插件已卸载，操作未执行。',
      errAborted: '操作已取消。',
      errUnknownSnapshot: '找不到这个历史摘要，可能已被更新的存档挤出。',
      errRestoreFailed: '恢复没有保存成功，当前摘要未被替换。',
      errBusy: '已有同步或恢复操作正在进行，请稍候。',
      errMalformed: '辅助模型返回的内容不符合要求，摘要保持不变。',
      errForbidden: '当前请求不是来自本机设置页，已拒绝。',
      errGeneric: '请稍后重试；若仍失败，请查看 DSH 日志。',
      unknownTime: '时间未知',
    }

    const EN = {
      nav: 'Memory digest',
      title: 'Memory digest',
      subtitle: 'A living background document. Sync and history restore happen only when you click.',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      loading: 'Loading digest status…',
      current: 'Current digest',
      updatedAt: 'Updated',
      lastChange: 'Last change',
      lastSyncLabel: 'Last memory sync',
      never: 'Never updated',
      sectionModel: 'Auxiliary model',
      modelHint: 'Automatic updates and manual sync both use this auxiliary model. Options come from the models DSH can currently call; a chosen model uses the lowest reasoning effort it supports.',
      modelLabel: 'Choose auxiliary model',
      modelFollowDefault: 'Follow DSH auxiliary-model settings',
      modelApply: 'Apply auxiliary model',
      modelSaving: 'Saving…',
      modelSaved: 'Auxiliary model saved:',
      modelFollowingSaved: 'Reverted to following DSH auxiliary-model settings.',
      modelUnavailable: 'The selected model is not in the currently callable list. Choose another model or revert to following DSH settings.',
      modelCatalogEmpty: 'No callable models are listed right now. You can follow DSH settings or refresh later.',
      modelCatalogUnavailable: 'The currently callable model list cannot be read right now. Refresh later, or revert to following DSH settings.',
      modelUnavailableSuffix: '(currently unavailable)',
      modelProviderFailures: 'provider(s) could not list models and are hidden from the options.',
      modelEffective: 'Currently effective',
      modelFollowingShort: 'Follow DSH auxiliary-model settings',
      sectionAutomation: 'Automatic updates & usage',
      automationHint: 'Controls whether automatic background updates run and how often. Manual sync stays available when automatic updates are off or limited; restoring history never calls a model.',
      autoUpdateLabel: 'Automatic updates',
      autoUpdateOn: 'On',
      autoUpdateOff: 'Off',
      autoUpdateConfigHint: 'Controls background digest updates after informative completed turns only; manual sync is unaffected.',
      dailyLimitLabel: 'Daily automatic call limit',
      dailyLimitUnlimited: 'Unlimited',
      dailyUnit: 'calls/day',
      cooldownLabel: 'Minimum interval between automatic calls',
      cooldownNone: 'No cooldown',
      cooldownSeconds: 'sec',
      cooldownMinutes: 'min',
      cooldownHours: 'h',
      automationApply: 'Save automatic-update settings',
      automationSaving: 'Saving settings…',
      automationSaved: 'Automatic-update settings saved.',
      usageTodayLabel: 'Automatic calls today',
      usageLifetimeLabel: 'Totals',
      usageAutoLabel: 'Automatic calls',
      usageUpdatesLabel: 'updated',
      usageNoopsLabel: 'no change',
      usageFailuresLabel: 'failed',
      usageSkippedLimitLabel: 'skipped by limit',
      usageSkippedCooldownLabel: 'skipped by cooldown',
      usageManualLabel: 'Manual syncs',
      usageManualSuccessLabel: 'succeeded',
      usageManualFailuresLabel: 'failed',
      usageRestoresLabel: 'Restores',
      usageLastAutoLabel: 'Last automatic call',
      usageLastManualLabel: 'Last manual sync',
      usageNever: 'Never',
      usageLastErrorLabel: 'Last error',
      emptySummary: 'No digest yet. It will appear here after a few meaningful turns are summarized.',
      actionUpdate: 'Automatic update',
      actionMemorySync: 'Memory source sync',
      actionRestore: 'Restore history',
      actionUnknown: 'Update',
      sectionSync: 'Sync from a memory source',
      hubTitle: 'DSH Memory Hub',
      hubHint: 'Reads the approved Hub memories visible to the current workspace once, then asks the auxiliary model once to rewrite the whole digest. Never runs automatically.',
      sourceHint: 'Reads this memory source once, then asks the auxiliary model once to rewrite the whole digest. Never runs automatically.',
      syncHub: 'Sync Hub memory once',
      syncOnce: 'Sync once',
      noSources: 'No memory source is available.',
      syncing: 'Syncing…',
      busyOther: 'Another sync or restore is in progress. Please wait.',
      sectionHistory: 'History',
      historyHint: 'The replaced digest is archived before every change; the most recent 10 copies are kept by default. Restoring saves the current digest first, so it can be undone.',
      historyEmpty: 'No history yet. Once the digest is updated, the previous copy will appear here.',
      historyVersion: 'Earlier digest',
      savedAt: 'Archived',
      reasonBeforeUpdate: 'Before automatic update',
      reasonBeforeMemorySync: 'Before manual sync',
      reasonBeforeRestore: 'Before restore',
      reasonUnknown: 'Earlier digest',
      preview: 'Show content',
      hide: 'Hide content',
      restore: 'Restore this digest',
      cancel: 'Cancel',
      confirmRestore: 'Confirm restore',
      restoring: 'Restoring…',
      syncDone: 'Sync finished; the digest was updated.',
      syncNoop: 'Sync finished; the auxiliary model found nothing new to change.',
      restoreDone: 'The selected content was restored; the current digest was saved first.',
      restoreNoop: 'The current content already matches that earlier digest; nothing changed.',
      actionFailed: 'Action failed: ',
      requestFailed: 'Request failed: ',
      entriesUsed: 'entries used',
      entriesOmitted: 'omitted',
      errNoWorkspace: 'No workspace is known yet. Send one message in a workspace session, then try again.',
      errNoHubConfig: 'No Hub configuration was found, so it cannot be read as a memory source.',
      errHubConfigInvalid: 'The Hub configuration could not be parsed.',
      errNoHubRoot: 'The Hub configuration has no readable root.',
      errEmpty: 'There are no approved Hub memories to sync for this workspace.',
      errUnknownSource: 'Unknown memory source.',
      errDisposed: 'The plugin was unloaded; nothing ran.',
      errAborted: 'The operation was cancelled.',
      errUnknownSnapshot: 'That earlier digest no longer exists; it may have been evicted from history.',
      errRestoreFailed: 'The restored content could not be saved; the current digest is unchanged.',
      errBusy: 'Another sync or restore is already running. Please wait.',
      errMalformed: 'The auxiliary model returned an invalid answer; the digest is unchanged.',
      errForbidden: 'The request did not come from the local settings page and was rejected.',
      errGeneric: 'Try again; if it keeps failing, check the DSH logs.',
      unknownTime: 'Unknown time',
    }

    const DICTIONARIES = { zh: ZH, en: EN, ja: EN, es: EN, fr: EN, de: EN, ru: EN, pt: EN }

    const ERROR_KEYS = {
      NO_WORKSPACE: 'errNoWorkspace',
      NO_HUB_CONFIG: 'errNoHubConfig',
      HUB_CONFIG_INVALID: 'errHubConfigInvalid',
      NO_HUB_ROOT: 'errNoHubRoot',
      MEMORY_SOURCE_EMPTY: 'errEmpty',
      UNKNOWN_SOURCE: 'errUnknownSource',
      DISPOSED: 'errDisposed',
      ABORTED: 'errAborted',
      UNKNOWN_SNAPSHOT: 'errUnknownSnapshot',
      RESTORE_FAILED: 'errRestoreFailed',
      INVALID_MODEL: 'modelUnavailable',
      MODEL_UNAVAILABLE: 'modelUnavailable',
      MODEL_CATALOG_UNAVAILABLE: 'modelCatalogUnavailable',
      PREFERENCE_SAVE_FAILED: 'errGeneric',
      BUSY: 'errBusy',
      FORBIDDEN: 'errForbidden',
      FORBIDDEN_ORIGIN: 'errForbidden',
      FORBIDDEN_HOST: 'errForbidden',
      BAD_REQUEST: 'errMalformed',
      METHOD_NOT_ALLOWED: 'errMalformed',
      UNSUPPORTED_MEDIA_TYPE: 'errMalformed',
      PAYLOAD_TOO_LARGE: 'errMalformed',
      SYNC_FAILED: 'errGeneric',
    }

    const CSS = `
.rm-root{display:flex;flex-direction:column;gap:16px;width:100%;max-width:860px;padding:2px 0 32px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;box-sizing:border-box}
.rm-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.rm-header h2{margin:0;font-size:20px;line-height:1.35;font-weight:650;letter-spacing:-.01em}
.rm-subtitle{margin:5px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px}
.rm-card{display:flex;flex-direction:column;gap:12px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.rm-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.rm-card-head h3{margin:0;font-size:14px;font-weight:650}
.rm-section-desc{margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.rm-meta{display:flex;flex-wrap:wrap;gap:6px 14px;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.rm-meta strong{color:var(--dsw-alias-label-primary);font-weight:550}
.rm-muted{color:var(--dsw-alias-label-secondary)}
.rm-summary{margin:0;max-height:260px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;font:inherit;line-height:1.65}
.rm-pill{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:12px;color:var(--dsw-alias-label-secondary)}
.rm-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:6px 12px;font:inherit;font-size:12.5px;font-weight:550;line-height:1.4;cursor:pointer;white-space:nowrap}
.rm-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.rm-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.rm-btn:disabled{opacity:.5;cursor:not-allowed}
.rm-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.rm-btn-primary:hover:not(:disabled){filter:brightness(1.06)}
.rm-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-border-l2)}
.rm-btn-danger:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary)}
.rm-model-row{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.rm-model-field{display:flex;flex-direction:column;gap:6px;flex:1 1 260px;min-width:0}
.rm-model-label{font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.rm-select{width:100%;max-width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:6px 10px;font:inherit;font-size:13px;line-height:1.5;min-height:34px}
.rm-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.rm-select:disabled{opacity:.55;cursor:not-allowed}
.rm-model-status{font-size:12.5px;overflow-wrap:anywhere}
.rm-model-warning{color:var(--dsw-alias-state-error-primary)}
.rm-control-row{display:flex;align-items:flex-end;gap:12px 16px;flex-wrap:wrap}
.rm-control-field{display:flex;flex-direction:column;gap:6px;flex:1 1 180px;min-width:0}
.rm-switch{display:inline-flex;align-items:center;justify-content:space-between;gap:12px;min-height:34px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:550;cursor:pointer;white-space:nowrap}
.rm-switch:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.rm-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.rm-switch:disabled{opacity:.55;cursor:not-allowed}
.rm-switch-state{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-weight:500}
.rm-switch-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-secondary)}
.rm-switch[aria-checked="true"] .rm-switch-dot{background:var(--dsw-alias-state-success-primary)}
.rm-usage{display:flex;flex-direction:column;gap:4px;padding-top:2px}
.rm-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.rm-source{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.rm-source-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.rm-source-title{font-weight:600}
.rm-source-desc{color:var(--dsw-alias-label-secondary);font-size:12.5px}
.rm-history-list{display:flex;flex-direction:column;gap:10px}
.rm-history-item{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.rm-history-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}
.rm-history-title{display:flex;align-items:center;gap:8px;font-weight:600}
.rm-time{color:var(--dsw-alias-label-secondary);font-size:12px}
.rm-preview{margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px;white-space:normal;overflow-wrap:anywhere}
.rm-notice{padding:9px 12px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);border-left-width:3px;background:var(--dsw-alias-bg-layer-2);font-size:12.5px;overflow-wrap:anywhere}
.rm-notice-success{border-left-color:var(--dsw-alias-state-success-primary)}
.rm-notice-info{border-left-color:var(--dsw-alias-brand-primary)}
.rm-notice-error{border-left-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.rm-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rm-empty{padding:8px 0;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.rm-spinner{display:inline-block;width:12px;height:12px;margin-right:6px;border:1.5px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);border-radius:50%;vertical-align:-2px;animation:rm-spin .8s linear infinite}
@keyframes rm-spin{to{transform:rotate(360deg)}}
@media (max-width:600px){.rm-header{flex-direction:column}.rm-source{flex-direction:column}.rm-btn{min-height:36px}.rm-model-row{align-items:stretch}.rm-model-field{flex-basis:100%}.rm-control-row{align-items:stretch}.rm-control-field{flex-basis:100%}}
.rm-main{display:flex;justify-content:center;align-items:flex-start;flex:1;min-height:0;width:100%;box-sizing:border-box;overflow-y:auto;padding:24px clamp(20px,4vw,48px) 32px}
.rm-main .rm-root{flex:0 1 860px;max-width:860px;padding-top:0}
    `

    function encodeModelValue(selected) {
      if (!selected || typeof selected.provider !== 'string' || typeof selected.model !== 'string') return ''
      if (selected.provider.length === 0 || selected.model.length === 0) return ''
      return JSON.stringify([selected.provider, selected.model])
    }

    function decodeModelValue(value) {
      if (value === '') return null
      try {
        const parts = JSON.parse(value)
        if (Array.isArray(parts) && parts.length === 2
          && typeof parts[0] === 'string' && parts[0].length > 0
          && typeof parts[1] === 'string' && parts[1].length > 0) {
          return { provider: parts[0], model: parts[1] }
        }
      } catch {
        // fall through to invalid
      }
      return undefined
    }

    function formatCooldown(ms, t) {
      if (ms <= 0) return t('cooldownNone')
      if (ms < 60000) return (ms / 1000) + ' ' + t('cooldownSeconds')
      if (ms < 3600000) return (ms / 60000) + ' ' + t('cooldownMinutes')
      return (ms / 3600000) + ' ' + t('cooldownHours')
    }

    function previewSummary(text, max = 160) {
      const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
      const chars = Array.from(flat)
      return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('')
    }

    function formatTime(value, t) {
      if (typeof value !== 'string' || value.trim().length === 0) return t('unknownTime')
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
    }

    function actionLabel(action, t) {
      if (action === 'update') return t('actionUpdate')
      if (action === 'memory-sync') return t('actionMemorySync')
      if (action === 'restore') return t('actionRestore')
      return t('actionUnknown')
    }

    function reasonLabel(reason, t) {
      if (reason === 'before-update') return t('reasonBeforeUpdate')
      if (reason === 'before-memory-sync') return t('reasonBeforeMemorySync')
      if (reason === 'before-restore') return t('reasonBeforeRestore')
      return t('reasonUnknown')
    }

    function errorText(result, t) {
      // Host errors carry the concrete reason (for example, the rejected cwd
      // when it is outside every enabled Hub workspace). Prefer that detail
      // and keep the localized code table only as a fallback for responses
      // that omit the message.
      if (result && typeof result.error === 'string' && result.error.trim().length > 0) {
        return result.error.trim()
      }
      const key = result && ERROR_KEYS[result.code]
      if (key) return t(key)
      return t('errGeneric')
    }

    async function readJson(response) {
      let data
      try { data = await response.json() } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok && !(data && typeof data.ok === 'boolean')) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data
    }

    async function fetchState() {
      const response = await fetch(API_PATH, {
        method: 'GET', cache: 'no-store', credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const data = await readJson(response)
      if (!response.ok || !data || data.ok !== true) {
        throw new Error((data && data.error) || `HTTP ${response.status}`)
      }
      return data
    }

    async function postAction(payload) {
      const response = await fetch(API_PATH, {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          [ACTION_HEADER]: '1',
        },
        body: JSON.stringify(payload),
      })
      return readJson(response)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES))
        const boundT = ctx.locale.bind(NS)
        const t = (key) => {
          const value = boundT(key)
          return typeof value === 'string' && value.length > 0 && value !== key ? value : (ZH[key] ?? key)
        }

        function SettingsPage(props) {
          const translate = typeof props.t === 'function' ? props.t : t
          const [state, setState] = useState(null)
          const [loading, setLoading] = useState(true)
          const [busy, setBusy] = useState(null)
          const [notice, setNotice] = useState(null)
          const [error, setError] = useState(null)
          const [expanded, setExpanded] = useState({})
          const [confirming, setConfirming] = useState(null)
          const [modelDraft, setModelDraft] = useState(null)
          const [controlsDraft, setControlsDraft] = useState(null)
          const mounted = useRef(true)
          const refreshing = useRef(false)

          useEffect(() => {
            mounted.current = true
            return () => { mounted.current = false }
          }, [])

          const refresh = useCallback(async (silent = false) => {
            if (refreshing.current) return
            refreshing.current = true
            if (!silent) setLoading(true)
            try {
              const next = await fetchState()
              if (!mounted.current) return
              setState(next)
              setError(null)
            } catch (failure) {
              if (!mounted.current) return
              setError(failure && failure.message ? failure.message : String(failure))
            } finally {
              refreshing.current = false
              if (mounted.current && !silent) setLoading(false)
            }
          }, [])

          useEffect(() => { refresh() }, [refresh])

          const locked = busy !== null || state?.busy === true

          async function syncSource(source) {
            if (locked) return
            setBusy('sync:' + source.id)
            setNotice(null)
            setConfirming(null)
            try {
              const result = await postAction({ action: 'sync', source: source.id })
              if (!mounted.current) return
              if (result && result.ok === true) {
                if (result.changed) {
                  let message = translate('syncDone')
                  if (typeof result.entriesUsed === 'number') {
                    message += ' ' + result.entriesUsed + '/' + result.entriesTotal + ' ' + translate('entriesUsed')
                    if (result.entriesOmitted > 0) message += ' · ' + result.entriesOmitted + ' ' + translate('entriesOmitted')
                  }
                  setNotice({ kind: 'success', text: message })
                } else {
                  setNotice({ kind: 'info', text: translate('syncNoop') })
                }
              } else {
                setNotice({ kind: 'error', text: translate('actionFailed') + errorText(result, translate) })
              }
            } catch (failure) {
              if (mounted.current) setNotice({ kind: 'error', text: translate('requestFailed') + (failure && failure.message ? failure.message : String(failure)) })
            } finally {
              if (mounted.current) {
                setBusy(null)
                setConfirming(null)
                await refresh(true)
              }
            }
          }

          async function saveModel() {
            if (locked || modelDraft === null) return
            const selection = decodeModelValue(modelDraft)
            if (selection === undefined) {
              setNotice({ kind: 'error', text: translate('actionFailed') + translate('modelUnavailable') })
              return
            }
            setBusy('model')
            setNotice(null)
            setConfirming(null)
            try {
              const result = await postAction({ action: 'set-model', model: selection })
              if (!mounted.current) return
              if (result && result.ok === true) {
                setModelDraft(null)
                setNotice({
                  kind: 'success',
                  text: selection === null
                    ? translate('modelFollowingSaved')
                    : translate('modelSaved') + ' ' + selection.provider + ' / ' + selection.model,
                })
              } else {
                setNotice({ kind: 'error', text: translate('actionFailed') + errorText(result, translate) })
              }
            } catch (failure) {
              if (mounted.current) {
                setNotice({ kind: 'error', text: translate('requestFailed') + (failure && failure.message ? failure.message : String(failure)) })
              }
            } finally {
              if (mounted.current) {
                setBusy(null)
                setConfirming(null)
                await refresh(true)
              }
            }
          }

          async function saveControls() {
            if (locked || !automationInfo || !automationDirty) return
            setBusy('controls')
            setNotice(null)
            setConfirming(null)
            try {
              const result = await postAction({ action: 'save-controls', controls: draftControls })
              if (!mounted.current) return
              if (result && result.ok === true) {
                setControlsDraft(null)
                setNotice({ kind: result.changed === false ? 'info' : 'success', text: translate('automationSaved') })
              } else {
                setNotice({ kind: 'error', text: translate('actionFailed') + errorText(result, translate) })
              }
            } catch (failure) {
              if (mounted.current) {
                setNotice({ kind: 'error', text: translate('requestFailed') + (failure && failure.message ? failure.message : String(failure)) })
              }
            } finally {
              if (mounted.current) {
                setBusy(null)
                setConfirming(null)
                await refresh(true)
              }
            }
          }

          async function restoreVersion(snapshot) {
            if (locked) return
            setBusy('restore:' + snapshot.version)
            setNotice(null)
            try {
              const result = await postAction({ action: 'restore', version: snapshot.version })
              if (!mounted.current) return
              if (result && result.ok === true) {
                if (result.changed) {
                  setNotice({ kind: 'success', text: translate('restoreDone') })
                } else {
                  setNotice({ kind: 'info', text: translate('restoreNoop') })
                }
              } else {
                setNotice({ kind: 'error', text: translate('actionFailed') + errorText(result, translate) })
              }
            } catch (failure) {
              if (mounted.current) setNotice({ kind: 'error', text: translate('requestFailed') + (failure && failure.message ? failure.message : String(failure)) })
            } finally {
              if (mounted.current) {
                setBusy(null)
                setConfirming(null)
                await refresh(true)
              }
            }
          }

          const digest = state?.digest ?? null
          const sources = Array.isArray(state?.sources) ? state.sources : []
          const snapshots = Array.isArray(state?.snapshots) ? state.snapshots : []
          const summary = digest && typeof digest.summary === 'string' ? digest.summary : ''
          const syncBusy = typeof busy === 'string' && busy.startsWith('sync:')
          const restoringVersion = typeof busy === 'string' && busy.startsWith('restore:')
            ? Number(busy.slice('restore:'.length)) : null
          const modelInfo = state?.auxiliaryModel && typeof state.auxiliaryModel === 'object'
            && !Array.isArray(state.auxiliaryModel) ? state.auxiliaryModel : null
          const modelGroups = Array.isArray(modelInfo?.groups) ? modelInfo.groups : []
          const selectedModel = modelInfo?.selected && typeof modelInfo.selected.provider === 'string'
            && typeof modelInfo.selected.model === 'string' ? modelInfo.selected : null
          const savedModelValue = encodeModelValue(selectedModel)
          const shownModelValue = modelDraft === null ? savedModelValue : modelDraft
          const modelDirty = modelDraft !== null && modelDraft !== savedModelValue
          const modelCatalogAvailable = modelInfo !== null && modelInfo.catalogAvailable !== false
          const modelBusy = busy === 'model'
          const selectedNotListed = selectedModel !== null && modelCatalogAvailable
            && !modelGroups.some((group) => group.id === selectedModel.provider
              && Array.isArray(group.models) && group.models.some((model) => model.id === selectedModel.model))
          const selectedGroup = selectedModel === null ? null : modelGroups.find((group) => group.id === selectedModel.provider) ?? null
          const selectedGroupModel = selectedGroup && Array.isArray(selectedGroup.models)
            ? selectedGroup.models.find((model) => model.id === selectedModel.model) ?? null : null
          const effectiveModelLabel = selectedModel === null
            ? translate('modelFollowingShort')
            : (selectedGroup && selectedGroupModel
              ? (selectedGroup.name || selectedGroup.id) + ' / ' + (selectedGroupModel.name || selectedGroupModel.id)
              : selectedModel.provider + ' / ' + selectedModel.model)
          const automationInfo = state?.automation && typeof state.automation === 'object'
            && !Array.isArray(state.automation) ? state.automation : null
          const savedControls = automationInfo ? {
            autoUpdate: typeof automationInfo.controls?.autoUpdate === 'boolean' ? automationInfo.controls.autoUpdate : null,
            dailyLimit: Number.isInteger(automationInfo.controls?.dailyLimit) && automationInfo.controls.dailyLimit >= 0
              ? automationInfo.controls.dailyLimit : 50,
            cooldownMs: Number.isInteger(automationInfo.controls?.cooldownMs) && automationInfo.controls.cooldownMs >= 0
              ? automationInfo.controls.cooldownMs : 0,
          } : null
          const draftControls = savedControls ? { ...savedControls, ...(controlsDraft ?? {}) } : null
          const automationDirty = Boolean(savedControls && controlsDraft !== null
            && (draftControls.autoUpdate !== savedControls.autoUpdate
              || draftControls.dailyLimit !== savedControls.dailyLimit
              || draftControls.cooldownMs !== savedControls.cooldownMs))
          const shownAutoUpdate = draftControls
            ? (typeof draftControls.autoUpdate === 'boolean' ? draftControls.autoUpdate : Boolean(automationInfo.effectiveAutoUpdate))
            : false
          const automationBusy = busy === 'controls'
          const usageInfo = automationInfo?.usage && typeof automationInfo.usage === 'object' ? automationInfo.usage : {}
          const dailyLimitOptions = [0, 10, 20, 50, 100, 200]
          if (savedControls && !dailyLimitOptions.includes(savedControls.dailyLimit)) dailyLimitOptions.push(savedControls.dailyLimit)
          dailyLimitOptions.sort((a, b) => a - b)
          const cooldownOptions = [0, 30000, 60000, 300000, 900000, 3600000]
          if (savedControls && !cooldownOptions.includes(savedControls.cooldownMs)) cooldownOptions.push(savedControls.cooldownMs)
          cooldownOptions.sort((a, b) => a - b)

          const header = h('header', { className: 'rm-header' },
            h('div', null,
              h('h2', null, translate('title')),
              h('p', { className: 'rm-subtitle' }, translate('subtitle')),
            ),
            h('button', {
              type: 'button', className: 'rm-btn',
              disabled: loading || busy !== null,
              'aria-busy': loading ? 'true' : undefined,
              onClick: () => { setNotice(null); refresh() },
            }, loading ? translate('refreshing') : translate('refresh')),
          )

          const noticeNodes = []
          if (notice) {
            noticeNodes.push(h('div', {
              key: 'action-notice', className: 'rm-notice rm-notice-' + notice.kind,
              role: notice.kind === 'error' ? 'alert' : 'status', 'aria-live': 'polite',
            }, notice.text))
          }
          if (error) {
            noticeNodes.push(h('div', { key: 'load-error', className: 'rm-notice rm-notice-error', role: 'alert' }, translate('requestFailed') + error))
          }
          if (state?.busy === true && busy === null) {
            noticeNodes.push(h('div', { key: 'other-busy', className: 'rm-notice rm-notice-info', role: 'status' }, translate('busyOther')))
          }

          const currentCard = digest ? h('section', { className: 'rm-card', 'aria-label': translate('current') },
            h('div', { className: 'rm-card-head' },
              h('h3', null, translate('current')),
            ),
            summary.length === 0
              ? h('div', { className: 'rm-empty' }, translate('emptySummary'))
              : h(React.Fragment, null,
                h('div', { className: 'rm-meta' },
                  h('span', null, translate('updatedAt') + '：', h('strong', null, formatTime(digest.updatedAt, translate))),
                  digest.lastChange
                    ? h('span', null, translate('lastChange') + '：', h('strong', null, actionLabel(digest.lastChange.action, translate)))
                    : null,
                  digest.lastSync
                    ? h('span', null, translate('lastSyncLabel') + '：', h('strong', null,
                      formatTime(digest.lastSync.at, translate) + ' · ' + digest.lastSync.source
                      + (typeof digest.lastSync.entryCount === 'number' ? ' · ' + digest.lastSync.entryCount : '')))
                    : null,
                ),
                h('pre', { className: 'rm-summary', tabIndex: 0 }, summary),
              ),
          ) : null

          const modelStatusNodes = []
          if (modelInfo && !modelCatalogAvailable) {
            modelStatusNodes.push(h('div', { key: 'model-catalog-unavailable', className: 'rm-model-status rm-model-warning', role: 'status' }, translate('modelCatalogUnavailable')))
          } else if (modelInfo && modelGroups.length === 0) {
            modelStatusNodes.push(h('div', { key: 'model-catalog-empty', className: 'rm-model-status rm-muted', role: 'status' }, translate('modelCatalogEmpty')))
          }
          if (selectedNotListed) {
            modelStatusNodes.push(h('div', { key: 'model-selected-unavailable', className: 'rm-model-status rm-model-warning', role: 'status' }, translate('modelUnavailable')))
          }
          if (modelInfo) {
            modelStatusNodes.push(h('div', { key: 'model-effective', className: 'rm-model-status rm-muted' },
              translate('modelEffective') + '：' + effectiveModelLabel))
            if (typeof modelInfo.unavailableProviders === 'number' && modelInfo.unavailableProviders > 0) {
              modelStatusNodes.push(h('div', { key: 'model-provider-failures', className: 'rm-model-status rm-muted' },
                String(modelInfo.unavailableProviders) + ' ' + translate('modelProviderFailures')))
            }
          }

          const modelCard = modelInfo ? h('section', { className: 'rm-card', 'aria-label': translate('sectionModel') },
            h('div', { className: 'rm-card-head' }, h('h3', null, translate('sectionModel'))),
            h('p', { className: 'rm-section-desc' }, translate('modelHint')),
            h('div', { className: 'rm-model-row' },
              h('label', { className: 'rm-model-field' },
                h('span', { className: 'rm-model-label' }, translate('modelLabel')),
                h('select', {
                  className: 'rm-select',
                  'aria-label': translate('modelLabel'),
                  value: shownModelValue,
                  disabled: locked,
                  onChange: (event) => { setModelDraft(event.target.value); setNotice(null) },
                },
                h('option', { value: '' }, translate('modelFollowDefault')),
                selectedNotListed && savedModelValue !== '' ? h('option', { value: savedModelValue, disabled: true },
                  selectedModel.provider + ' / ' + selectedModel.model + ' ' + translate('modelUnavailableSuffix')) : null,
                modelGroups.map((group) => h('optgroup', { key: group.id, label: typeof group.name === 'string' && group.name.length > 0 ? group.name : group.id },
                  (Array.isArray(group.models) ? group.models : []).map((model) => {
                    const label = typeof model.name === 'string' && model.name.length > 0 && model.name !== model.id
                      ? model.name + ' (' + model.id + ')' : model.id
                    return h('option', { key: group.id + '/' + model.id, value: encodeModelValue({ provider: group.id, model: model.id }) }, label)
                  }))),
                ),
              ),
              h('button', {
                type: 'button', className: 'rm-btn rm-btn-primary',
                disabled: locked || !modelDirty,
                'aria-busy': modelBusy ? 'true' : undefined,
                onClick: saveModel,
              }, modelBusy ? h(React.Fragment, null, h('span', { className: 'rm-spinner', 'aria-hidden': true }), translate('modelSaving')) : translate('modelApply')),
            ),
            ...modelStatusNodes,
          ) : null

          const usageCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0
          const todayUsed = usageCount(usageInfo.autoCallsToday)
          const todayLimit = savedControls ? savedControls.dailyLimit : 0
          const todayUsageText = translate('usageTodayLabel') + '：' + todayUsed + ' ' + translate('dailyUnit')
            + (todayLimit > 0 ? ' / ' + todayLimit : '（' + translate('dailyLimitUnlimited') + '）')
          const lifetimeText = translate('usageLifetimeLabel') + '：'
            + translate('usageAutoLabel') + ' ' + usageCount(usageInfo.autoCalls)
            + '（' + translate('usageUpdatesLabel') + ' ' + usageCount(usageInfo.autoUpdates)
            + ' / ' + translate('usageNoopsLabel') + ' ' + usageCount(usageInfo.autoNoops)
            + ' / ' + translate('usageFailuresLabel') + ' ' + usageCount(usageInfo.autoFailures)
            + ' / ' + translate('usageSkippedLimitLabel') + ' ' + usageCount(usageInfo.autoSkippedLimit)
            + ' / ' + translate('usageSkippedCooldownLabel') + ' ' + usageCount(usageInfo.autoSkippedCooldown) + '）'
            + ' · ' + translate('usageManualLabel') + ' ' + usageCount(usageInfo.manualSyncCalls)
            + '（' + translate('usageManualSuccessLabel') + ' ' + usageCount(usageInfo.manualSyncSuccesses)
            + ' / ' + translate('usageManualFailuresLabel') + ' ' + usageCount(usageInfo.manualSyncFailures) + '）'
            + ' · ' + translate('usageRestoresLabel') + ' ' + usageCount(usageInfo.restores)
          const lastUsageText = translate('usageLastAutoLabel') + '：'
            + (typeof usageInfo.lastAutoCallAt === 'string' ? formatTime(usageInfo.lastAutoCallAt, translate) : translate('usageNever'))
            + '　' + translate('usageLastManualLabel') + '：'
            + (typeof usageInfo.lastManualSyncAt === 'string' ? formatTime(usageInfo.lastManualSyncAt, translate) : translate('usageNever'))
          const automationCard = automationInfo && savedControls && draftControls ? h('section', { className: 'rm-card', 'aria-label': translate('sectionAutomation') },
            h('div', { className: 'rm-card-head' }, h('h3', null, translate('sectionAutomation'))),
            h('p', { className: 'rm-section-desc' }, translate('automationHint')),
            h('div', { className: 'rm-control-row' },
              h('div', { className: 'rm-control-field' },
                h('span', { className: 'rm-model-label' }, translate('autoUpdateLabel')),
                h('button', {
                  type: 'button', role: 'switch', className: 'rm-switch',
                  'aria-checked': shownAutoUpdate ? 'true' : 'false',
                  'aria-label': translate('autoUpdateLabel'),
                  disabled: locked,
                  onClick: () => {
                    const next = !shownAutoUpdate
                    const stored = savedControls.autoUpdate === null && next === Boolean(automationInfo.effectiveAutoUpdate) ? null : next
                    setControlsDraft((previous) => ({ ...(previous ?? {}), autoUpdate: stored }))
                    setNotice(null)
                  },
                }, h('span', { className: 'rm-switch-state' },
                  h('span', { className: 'rm-switch-dot', 'aria-hidden': true }),
                  shownAutoUpdate ? translate('autoUpdateOn') : translate('autoUpdateOff'))),
              ),
              h('label', { className: 'rm-control-field' },
                h('span', { className: 'rm-model-label' }, translate('dailyLimitLabel')),
                h('select', {
                  className: 'rm-select', 'aria-label': translate('dailyLimitLabel'),
                  value: String(draftControls.dailyLimit), disabled: locked,
                  onChange: (event) => {
                    setControlsDraft((previous) => ({ ...(previous ?? {}), dailyLimit: Number(event.target.value) }))
                    setNotice(null)
                  },
                }, dailyLimitOptions.map((limit) => h('option', { key: 'limit-' + limit, value: String(limit) },
                  limit === 0 ? translate('dailyLimitUnlimited') : limit + ' ' + translate('dailyUnit')))),
              ),
              h('label', { className: 'rm-control-field' },
                h('span', { className: 'rm-model-label' }, translate('cooldownLabel')),
                h('select', {
                  className: 'rm-select', 'aria-label': translate('cooldownLabel'),
                  value: String(draftControls.cooldownMs), disabled: locked,
                  onChange: (event) => {
                    setControlsDraft((previous) => ({ ...(previous ?? {}), cooldownMs: Number(event.target.value) }))
                    setNotice(null)
                  },
                }, cooldownOptions.map((ms) => h('option', { key: 'cooldown-' + ms, value: String(ms) }, formatCooldown(ms, translate)))),
              ),
              h('button', {
                type: 'button', className: 'rm-btn rm-btn-primary',
                disabled: locked || !automationDirty,
                'aria-busy': automationBusy ? 'true' : undefined,
                onClick: saveControls,
              }, automationBusy
                ? h(React.Fragment, null, h('span', { className: 'rm-spinner', 'aria-hidden': true }), translate('automationSaving'))
                : translate('automationApply')),
            ),
            h('div', { className: 'rm-model-status rm-muted' }, translate('autoUpdateConfigHint')),
            h('div', { className: 'rm-usage' },
              h('div', { className: 'rm-model-status' }, todayUsageText),
              h('div', { className: 'rm-model-status rm-muted' }, lifetimeText),
              h('div', { className: 'rm-model-status rm-muted' }, lastUsageText),
              typeof usageInfo.lastError === 'string' && usageInfo.lastError.length > 0
                ? h('div', { className: 'rm-model-status rm-model-warning', role: 'status' },
                  translate('usageLastErrorLabel') + '：' + usageInfo.lastError
                  + (typeof usageInfo.lastErrorAt === 'string' ? '（' + formatTime(usageInfo.lastErrorAt, translate) + '）' : ''))
                : null,
            ),
          ) : null

          const syncCard = h('section', { className: 'rm-card', 'aria-label': translate('sectionSync') },
            h('div', { className: 'rm-card-head' }, h('h3', null, translate('sectionSync'))),
            sources.length === 0
              ? h('div', { className: 'rm-empty' }, translate('noSources'))
              : sources.map((source) => {
                const isHub = source.id === 'memory-hub'
                const thisBusy = busy === 'sync:' + source.id
                return h('div', { key: source.id, className: 'rm-source' },
                  h('div', { className: 'rm-source-copy' },
                    h('div', { className: 'rm-source-title' }, isHub ? translate('hubTitle') : source.name),
                    h('div', { className: 'rm-source-desc' }, isHub ? translate('hubHint') : translate('sourceHint')),
                  ),
                  h('button', {
                    type: 'button', className: 'rm-btn rm-btn-primary',
                    disabled: locked,
                    'aria-busy': thisBusy ? 'true' : undefined,
                    onClick: () => syncSource(source),
                  }, thisBusy
                    ? h(React.Fragment, null, h('span', { className: 'rm-spinner', 'aria-hidden': true }), translate('syncing'))
                    : (isHub ? translate('syncHub') : translate('syncOnce') + ' ' + source.name)),
                )
              }),
          )

          const historyCard = h('section', { className: 'rm-card', 'aria-label': translate('sectionHistory') },
            h('div', { className: 'rm-card-head' },
              h('h3', null, translate('sectionHistory')),
              snapshots.length > 0 ? h('span', { className: 'rm-pill' }, String(snapshots.length)) : null,
            ),
            h('p', { className: 'rm-section-desc' }, translate('historyHint')),
            snapshots.length === 0
              ? h('div', { className: 'rm-empty' }, translate('historyEmpty'))
              : h('div', { className: 'rm-history-list' }, snapshots.map((snapshot) => {
                const open = expanded[snapshot.version] === true
                const thisRestoring = restoringVersion === snapshot.version
                const confirmingThis = confirming === snapshot.version
                return h('article', { key: snapshot.version, className: 'rm-history-item' },
                  h('div', { className: 'rm-history-head' },
                    h('div', { className: 'rm-history-title' },
                      h('span', null, translate('historyVersion')),
                      h('span', { className: 'rm-pill' }, reasonLabel(snapshot.reason, translate)),
                    ),
                    h('span', { className: 'rm-time' }, translate('savedAt') + '：' + formatTime(snapshot.savedAt, translate)),
                  ),
                  h('p', { className: 'rm-preview' }, previewSummary(snapshot.digest && snapshot.digest.summary)),
                  open ? h('pre', { className: 'rm-summary', tabIndex: 0 }, snapshot.digest && snapshot.digest.summary) : null,
                  h('div', { className: 'rm-actions' },
                    h('button', {
                      type: 'button', className: 'rm-btn',
                      'aria-expanded': open ? 'true' : 'false',
                      onClick: () => setExpanded((previous) => ({ ...previous, [snapshot.version]: !open })),
                    }, open ? translate('hide') : translate('preview')),
                    confirmingThis
                      ? h('div', { className: 'rm-confirm' },
                        h('button', {
                          type: 'button', className: 'rm-btn rm-btn-danger',
                          disabled: locked,
                          onClick: () => restoreVersion(snapshot),
                        }, thisRestoring ? translate('restoring') : translate('confirmRestore')),
                        h('button', {
                          type: 'button', className: 'rm-btn', disabled: locked,
                          onClick: () => setConfirming(null),
                        }, translate('cancel')),
                      )
                      : h('button', {
                        type: 'button', className: 'rm-btn rm-btn-danger', disabled: locked,
                        onClick: () => { setNotice(null); setConfirming(snapshot.version) },
                      }, translate('restore')),
                  ),
                )
              })),
          )

          return h('div', { className: 'rm-root' },
            h('style', null, CSS),
            header,
            ...noticeNodes,
            !state && loading ? h('div', { className: 'rm-empty', role: 'status' }, translate('loading')) : null,
            state ? currentCard : null,
            state ? modelCard : null,
            state ? automationCard : null,
            state ? syncCard : null,
            state ? historyCard : null,
          )
        }

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'memory-summary',
          order: 60,
          label: () => t('nav'),
          locale: NS,
        }, SettingsPage))

        function MemorySummaryPanel(props) {
          return h('div', { className: 'rm-main' }, h(SettingsPage, props))
        }

        function MemorySummaryIcon({ size }) {
          const edge = typeof size === 'number' && size > 0 ? size : 20
          return h('svg', {
            width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
            'aria-hidden': 'true', focusable: 'false',
          },
            h('rect', { x: 4.5, y: 3.5, width: 15, height: 17, rx: 3 }),
            h('path', { d: 'M8.5 3.8v16.4' }),
            h('path', { d: 'M12 8.5h4M12 12h4M12 15.5h2.5' }),
          )
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, MemorySummaryPanel))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 60,
          label: () => t('nav'),
          locale: NS,
        }, MemorySummaryIcon))
      },
    }
  },
})
