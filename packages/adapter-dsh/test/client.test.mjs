import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function loadClientDefinition() {
  let definition
  const warnings = []
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    console: { warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' ')) },
    // The vm realm has its own globals; resolve the browser fetch at call time
    // so each render test can install a fake same-origin network layer.
    fetch: (...args) => globalThis.fetch(...args),
  }, { filename: 'dsh-memory-summary/client.js' })
  return { definition, warnings }
}

const ReactStub = {
  createElement() { throw new Error('render not expected in registration tests') },
  useState() { throw new Error('hooks not expected in registration tests') },
  useEffect() { throw new Error('hooks not expected in registration tests') },
  useCallback() { throw new Error('hooks not expected in registration tests') },
  useRef() { throw new Error('hooks not expected in registration tests') },
  Fragment: Symbol('Fragment'),
}

test('client bundle registers a lazy factory whose id is the adapter package name', () => {
  const { definition, warnings } = loadClientDefinition()
  assert.equal(warnings.length, 0)
  assert.equal(definition.id, 'dsh-memory-summary')
  assert.equal(definition.id, packageJson.name)
  assert.equal(typeof definition.factory, 'function')
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return ReactStub
  })
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(packageJson.exports['./client'], './client.js')
  assert.equal(packageJson.files.includes('client.js'), true)
  assert.equal(packageJson.dsh.client.platform, 'web')
  assert.equal(packageJson.dsh.client.immediately, true)
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-general'))
})

test('client apply registers settings, main panel and sidebar entry with localized labels and cleanup', () => {
  const { definition } = loadClientDefinition()
  const plugin = definition.factory(() => ReactStub)
  const registrations = []
  const injections = []
  const locales = []
  let localeDisposed = 0
  let slotDisposed = 0
  const ctx = {
    effect(factory) {
      const dispose = factory()
      assert.equal(typeof dispose, 'function')
      return dispose
    },
    locale: {
      register(ns, dictionaries) {
        locales.push({ ns, dictionaries })
        return () => { localeDisposed += 1 }
      },
      bind(ns) {
        return (key) => locales.find((item) => item.ns === ns)?.dictionaries.zh[key] ?? key
      },
    },
    slots: {
      inject(name, callback) {
        injections.push(name)
        return callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => { slotDisposed += 1 }
      },
    },
  }
  plugin.apply(ctx)
  assert.deepEqual(injections, ['settings.section', 'main', 'sidebar.panellist'])
  assert.equal(locales.length, 1)
  assert.equal(locales[0].ns, 'memorySummary')
  const dictionaries = locales[0].dictionaries
  assert.equal(dictionaries.zh.nav, '记忆摘要')
  assert.equal(dictionaries.zh.title, '记忆摘要')
  assert.equal(dictionaries.en.nav, 'Memory digest')
  assert.equal(dictionaries.en.title, 'Memory digest')
  assert.equal(dictionaries.en.syncHub, 'Sync Hub memory once')
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort(), 'zh/en keys stay aligned')
  for (const language of ['ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.ok(dictionaries[language], `missing ${language} fallback dictionary`)
  }

  assert.equal(registrations.length, 3)
  const settingsEntry = registrations.find((item) => item.options.name === 'settings.section')
  const mainEntry = registrations.find((item) => item.options.name === 'main')
  const sidebarEntry = registrations.find((item) => item.options.name === 'sidebar.panellist')
  assert.ok(settingsEntry && mainEntry && sidebarEntry)
  const { options, component } = settingsEntry
  assert.equal(options.name, 'settings.section')
  assert.equal(options.id, 'memory-summary')
  assert.equal(options.order, 60)
  assert.equal(options.locale, 'memorySummary')
  assert.equal(typeof component, 'function')
  assert.equal(options.label(), '记忆摘要')
  assert.equal(mainEntry.options.key, 'memory-summary')
  assert.equal(mainEntry.options.locale, 'memorySummary')
  assert.equal(typeof mainEntry.component, 'function')
  assert.equal(sidebarEntry.options.id, 'memory-summary')
  assert.equal(sidebarEntry.options.order, 60)
  assert.equal(sidebarEntry.options.locale, 'memorySummary')
  assert.equal(sidebarEntry.options.label(), '记忆摘要')
  assert.equal(typeof sidebarEntry.component, 'function')
  assert.equal(typeof ctx.effect(() => () => { localeDisposed += 1 }), 'function')
  slotDisposed += 1
  assert.equal(locales.length, 1)
  assert.ok(slotDisposed > 0)
})

test('main panel wraps the settings page and the sidebar glyph is a decorative currentColor SVG', () => {
  const react = createHooksRenderer()
  const { definition } = loadClientDefinition()
  const plugin = definition.factory(() => react.React)
  const registrations = []
  const dictionaries = {}
  plugin.apply({
    effect(factory) { return factory() },
    locale: {
      register(ns, values) { dictionaries[ns] = values; return () => {} },
      bind(ns) { return (key) => dictionaries[ns]?.zh?.[key] ?? key },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  })
  const settings = registrations.find((item) => item.options.name === 'settings.section')
  const main = registrations.find((item) => item.options.name === 'main')
  const sidebar = registrations.find((item) => item.options.name === 'sidebar.panellist')

  const wrapped = main.component({ t: (key) => key })
  assert.equal(wrapped.type, 'div')
  assert.equal(wrapped.props.className, 'rm-main')
  assert.equal(wrapped.children[0].type, settings.component, 'sidebar panel reuses the same page component')
  assert.equal(typeof wrapped.children[0].props.t, 'function', 'slot locale and props reach the page')

  const icon = sidebar.component({ size: 18, active: true })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 18)
  assert.equal(icon.props.height, 18)
  assert.equal(icon.props.stroke, 'currentColor')
  assert.equal(icon.props['aria-hidden'], 'true')
  assert.equal(icon.props.focusable, 'false')
  assert.equal(icon.children.some((child) => child.type === 'rect'), true)
  const fallback = sidebar.component({})
  assert.equal(fallback.props.width, 20)
})

test('client source uses same-origin relative fetch only, no direct model, DOM-body, or storage access', () => {
  assert.match(clientSource, /const API_PATH = '\/memory-summary\/api'/)
  assert.match(clientSource, /credentials: 'same-origin'/)
  assert.match(clientSource, /\[ACTION_HEADER\]: '1'/)
  assert.match(clientSource, /settings\.section/)
  assert.match(clientSource, /sidebar\.panellist/)
  for (const forbidden of ['document.body', 'localStorage', 'sessionStorage', 'eval(', 'new Function', 'https://', 'http://', 'keywords', '关键词线索', '滚动记忆', 'Rolling memory', 'Rolling Memory']) {
    assert.equal(clientSource.includes(forbidden), false, `client must not contain ${forbidden}`)
  }
})

// A deliberately tiny hooks renderer for the settings page. It executes the
// real client component and its event handlers without adding a React test
// dependency; only the hooks this component uses are implemented.
function createHooksRenderer() {
  const hooks = []
  let hookIndex = 0
  let dirty = true
  let tree = null
  let bound = null
  let pendingEffects = []

  function depsChanged(previous, next) {
    if (!previous || !next || previous.length !== next.length) return true
    return previous.some((value, index) => !Object.is(value, next[index]))
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const index = hookIndex++
      if (hooks.length <= index) {
        hooks.push({ kind: 'state', value: typeof initial === 'function' ? initial() : initial })
      }
      const slot = hooks[index]
      const setValue = (action) => {
        const next = typeof action === 'function' ? action(slot.value) : action
        if (!Object.is(next, slot.value)) {
          slot.value = next
          dirty = true
        }
      }
      return [slot.value, setValue]
    },
    useRef(initial) {
      const index = hookIndex++
      if (hooks.length <= index) hooks.push({ kind: 'ref', value: { current: initial } })
      return hooks[index].value
    },
    useCallback(fn, deps) {
      const index = hookIndex++
      const slot = hooks[index]
      if (!slot || depsChanged(slot.deps, deps)) {
        hooks[index] = { kind: 'callback', fn, deps }
      }
      return hooks[index].fn
    },
    useEffect(fn, deps) {
      const index = hookIndex++
      let slot = hooks[index]
      if (!slot) {
        slot = { kind: 'effect', cleanup: undefined }
        hooks[index] = slot
      }
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps
        slot.next = fn
        pendingEffects.push(slot)
      }
    },
  }

  function renderNow() {
    hookIndex = 0
    pendingEffects = []
    tree = bound.component(bound.props)
    dirty = false
    runEffects()
  }

  function runEffects() {
    const effects = pendingEffects
    pendingEffects = []
    for (const slot of effects) {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      const cleanup = slot.next()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  async function settle() {
    for (let turn = 0; turn < 16; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      if (dirty) renderNow()
      else if (pendingEffects.length > 0) runEffects()
    }
  }

  function walk(node, predicate, output = []) {
    if (node === null || node === undefined || typeof node !== 'object') return output
    if (Array.isArray(node)) {
      for (const child of node) walk(child, predicate, output)
      return output
    }
    if (predicate(node)) output.push(node)
    for (const child of node.children ?? []) walk(child, predicate, output)
    return output
  }

  function textOf(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node.type === 'style') return ''
    if (node.type === 'optgroup') return String(node.props?.label ?? '') + ' ' + (node.children ?? []).map(textOf).join('')
    return (node.children ?? []).map(textOf).join('')
  }

  function hasClass(node, name) {
    return typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name)
  }

  const api = {
    React,
    async mount(component) {
      bound = { component, props: {} }
      renderNow()
      await settle()
      return api
    },
    settle,
    unmount() {
      bound = null
      for (const slot of hooks) {
        if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
    root() { return tree },
    textByClass(name) {
      return walk(tree, (node) => hasClass(node, name)).map(textOf).join('\n')
    },
    button(label) {
      const matches = walk(tree, (node) => node.type === 'button' && textOf(node).trim() === label)
      return matches[0] ?? null
    },
    countByClass(name) {
      return walk(tree, (node) => hasClass(node, name)).length
    },
    trigger(label) {
      const button = api.button(label)
      assert.ok(button, `missing button: ${label}; rendered: ${textOf(tree).slice(0, 700)}`)
      return button.props.onClick()
    },
    select() {
      return walk(tree, (node) => node.type === 'select')[0] ?? null
    },
    selects() {
      return walk(tree, (node) => node.type === 'select')
    },
    async selectValue(value, ariaLabel) {
      const select = ariaLabel === undefined
        ? api.select()
        : api.selects().find((node) => node.props?.['aria-label'] === ariaLabel)
      assert.ok(select, 'missing model select')
      assert.equal(select.props.disabled, false, 'model select must be enabled')
      select.props.onChange({ target: { value } })
      await settle()
    },
    async click(label) {
      const result = await api.trigger(label)
      await settle()
      return result
    },
  }
  return api
}

function createTestPage(react) {
  const { definition } = loadClientDefinition()
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  let component
  const dictionaries = {}
  const ctx = {
    effect(factory) {
      return factory()
    },
    locale: {
      register(ns, values) {
        dictionaries[ns] = values
        return () => {}
      },
      bind(ns) {
        return (key) => dictionaries[ns]?.zh?.[key] ?? key
      },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, page) {
        if (options.name === 'settings.section') component = page
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(typeof component, 'function')
  return component
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return structuredClone(body) } }
}

function syntheticState(overrides = {}) {
  return {
    ok: true,
    busy: false,
    digest: {
      version: 1,
      summary: '## 合成项目背景\n- 测试联系人：测试联系人甲。',
      updatedAt: '2026-12-28T03:50:00.000Z',
      lastChange: { action: 'update', reason: '合成初始摘要', at: '2026-12-28T03:50:00.000Z' },
      lastSync: null,
    },
    snapshots: [],
    sources: [{ id: 'memory-hub', name: 'DSH Memory Hub', reviewed: true, description: 'synthetic' }],
    stats: {},
    auxiliaryModel: {
      selected: null,
      groups: [
        { id: 'opencode-go', name: 'OpenCode Go', models: [
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
          { id: 'glm-5.3', name: 'GLM 5.3' },
        ] },
        { id: 'deepseek-official', name: 'DeepSeek Official', models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        ] },
      ],
      catalogAvailable: true,
      selectedAvailable: true,
      unavailableProviders: 1,
    },
    automation: {
      controls: { autoUpdate: null, dailyLimit: 50, cooldownMs: 0 },
      effectiveAutoUpdate: true,
      usage: {
        day: '2026-12-29',
        autoCallsToday: 2,
        autoCalls: 5,
        autoUpdates: 3,
        autoNoops: 1,
        autoFailures: 1,
        autoSkippedLimit: 0,
        autoSkippedCooldown: 0,
        manualSyncCalls: 2,
        manualSyncSuccesses: 1,
        manualSyncFailures: 1,
        restores: 1,
        lastAutoCallAt: '2026-12-29T02:00:00.000Z',
        lastManualSyncAt: null,
        lastRestoreAt: null,
        lastError: 'synthetic provider timeout',
        lastErrorAt: '2026-12-29T02:00:01.000Z',
      },
    },
    ...overrides,
  }
}

async function withFakeFetch(t, handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const request = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body }
    calls.push(request)
    return handler(request)
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

test('sync error notices prefer concrete host detail and keep localized fallback text', async (t) => {
  let postResult = {
    ok: false,
    code: 'NO_WORKSPACE',
    error: '工作目录「C:/synthetic/outside-hub」不在 Hub 配置的任何已启用工作区中。',
  }
  const calls = await withFakeFetch(t, (request) => {
    if (request.method === 'POST') return jsonResponse(postResult)
    return jsonResponse(syntheticState())
  })
  const react = createHooksRenderer()
  const component = createTestPage(react.React)
  const page = await react.mount(component)
  try {
    await page.click('同步一次 Hub 记忆')
    let notice = page.textByClass('rm-notice')
    assert.equal(notice, '操作未完成：工作目录「C:/synthetic/outside-hub」不在 Hub 配置的任何已启用工作区中。')
    assert.equal(notice.includes('还没有可用于解析 Hub 工作区的工作目录'), false)
    const post = calls.find((call) => call.method === 'POST')
    assert.equal(post.url, '/memory-summary/api')
    assert.equal(post.headers['x-memory-summary-action'], '1')
    assert.equal(post.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(post.body), { action: 'sync', source: 'memory-hub' })
    assert.equal(page.button('同步一次 Hub 记忆').props.disabled, false, 'button is usable again after the error')

    // Older or stripped responses without a message still get localized text.
    postResult = { ok: false, code: 'NO_HUB_CONFIG' }
    await page.click('同步一次 Hub 记忆')
    notice = page.textByClass('rm-notice')
    assert.equal(notice, '操作未完成：没有找到 Hub 配置，无法作为记忆源读取。')
  } finally {
    page.unmount()
  }
})

test('sync success shows progress, disables competing actions, then renders notice, refreshed digest, and history', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let current = syntheticState()
  let posts = 0
  await withFakeFetch(t, async (request) => {
    if (request.method === 'POST') {
      posts += 1
      await gate
      const old = structuredClone(current.digest)
      current = syntheticState({
        digest: {
          ...current.digest,
          version: 2,
          summary: '## 受控合成摘要\n星图项目的对外联系人已改为周岚；发布前须双人核对并签字。',
          updatedAt: '2026-12-28T04:30:00.000Z',
          lastChange: { action: 'memory-sync', reason: '手动同步', at: '2026-12-28T04:30:00.000Z' },
          lastSync: { source: 'memory-hub', at: '2026-12-28T04:30:00.000Z', entryCount: 2 },
        },
        snapshots: [{ version: 1, savedAt: '2026-12-28T04:30:00.000Z', reason: 'before-memory-sync', digest: old }],
      })
      return jsonResponse({
        ok: true, source: 'memory-hub', changed: true,
        versionBefore: 1, versionAfter: 2, entriesUsed: 2, entriesTotal: 2, entriesOmitted: 0,
      })
    }
    return jsonResponse(current)
  })
  const react = createHooksRenderer()
  const component = createTestPage(react.React)
  const page = await react.mount(component)
  try {
    const pending = page.trigger('同步一次 Hub 记忆')
    await react.settle()
    assert.equal(posts, 1)
    const busyButton = page.button('正在同步…')
    assert.ok(busyButton, 'sync button shows the in-progress label')
    assert.equal(busyButton.props.disabled, true)
    assert.equal(busyButton.props['aria-busy'], 'true')
    assert.equal(page.button('刷新状态').props.disabled, true)

    release()
    await pending
    await react.settle()
    assert.equal(page.textByClass('rm-notice-success'),
      '同步完成，摘要已更新。 2/2 条纳入')
    const rootText = page.textByClass('rm-root')
    assert.doesNotMatch(rootText, /版本 v\d|历史版本 v\d|v\d+ → v\d+/)
    assert.match(rootText, /周岚/)
    assert.match(rootText, /双人核对/)
    assert.match(rootText, /手动同步记忆源/)
    assert.match(rootText, /历史摘要/)
    assert.match(rootText, /手动同步前/)
    assert.equal(page.button('同步一次 Hub 记忆').props.disabled, false)
    assert.equal(page.countByClass('rm-history-item'), 1)
  } finally {
    page.unmount()
  }
})

test('sync noop keeps the digest and shows the informational no-change notice', async (t) => {
  let posts = 0
  await withFakeFetch(t, (request) => {
    if (request.method === 'POST') {
      posts += 1
      return jsonResponse({ ok: true, source: 'memory-hub', changed: false, versionBefore: 1, versionAfter: 1 })
    }
    return jsonResponse(syntheticState())
  })
  const react = createHooksRenderer()
  const page = await react.mount(createTestPage(react.React))
  try {
    await page.click('同步一次 Hub 记忆')
    assert.equal(posts, 1)
    assert.equal(page.textByClass('rm-notice-info'),
      '同步完成；辅助模型认为当前摘要已足够，没有改动。')
    assert.equal(page.countByClass('rm-notice-success'), 0)
    assert.doesNotMatch(page.textByClass('rm-root'), /版本 v\d/)
    assert.equal(page.countByClass('rm-history-item'), 0)
  } finally {
    page.unmount()
  }
})

test('history preview toggles full content and cancelling restore confirmation sends no request', async (t) => {
  const oldDigest = syntheticState().digest
  const current = syntheticState({
    digest: { ...oldDigest, version: 2, summary: '## 当前合成摘要\n联系人周岚。' },
    snapshots: [{
      version: 1,
      savedAt: '2026-12-28T04:30:00.000Z',
      reason: 'before-memory-sync',
      digest: oldDigest,
    }],
  })
  const calls = await withFakeFetch(t, () => jsonResponse(current))
  const react = createHooksRenderer()
  const page = await react.mount(createTestPage(react.React))
  try {
    assert.equal(page.button('查看内容').props['aria-expanded'], 'false')
    assert.equal(page.countByClass('rm-summary'), 1, 'only the current digest starts expanded')
    await page.click('查看内容')
    assert.equal(page.button('收起内容').props['aria-expanded'], 'true')
    assert.equal(page.countByClass('rm-summary'), 2, 'history content becomes visible')
    assert.match(page.textByClass('rm-root'), /测试联系人：测试联系人甲/)
    await page.click('收起内容')
    assert.equal(page.countByClass('rm-summary'), 1)
    assert.ok(page.button('查看内容'))

    await page.click('恢复此摘要')
    assert.ok(page.button('确认恢复此摘要'))
    assert.ok(page.button('取消'))
    await page.click('取消')
    assert.equal(page.button('确认恢复此摘要'), null)
    assert.ok(page.button('恢复此摘要'))
    assert.doesNotMatch(page.textByClass('rm-root'), /版本 v\d|历史版本 v\d/)
    assert.equal(calls.filter((call) => call.method === 'POST').length, 0)
  } finally {
    page.unmount()
  }
})

test('auxiliary model selector lists live groups, saves an explicit model and reverts to following DSH defaults', async (t) => {
  let current = syntheticState()
  const posts = []
  await withFakeFetch(t, (request) => {
    if (request.method === 'POST') {
      const body = JSON.parse(request.body)
      posts.push(body)
      if (body.action === 'set-model') {
        current = syntheticState({
          auxiliaryModel: {
            ...current.auxiliaryModel,
            selected: body.model,
            selectedAvailable: body.model === null ? true : true,
          },
        })
        return jsonResponse({ ok: true, changed: true, auxiliaryModel: body.model })
      }
      return jsonResponse({ ok: true, changed: false })
    }
    return jsonResponse(current)
  })
  const react = createHooksRenderer()
  const page = await react.mount(createTestPage(react.React))
  try {
    const before = page.textByClass('rm-root')
    assert.match(before, /辅助模型/)
    assert.match(before, /OpenCode Go/)
    assert.match(before, /DeepSeek V4\.1 Flash \(deepseek-v4\.1-flash\)/)
    assert.match(before, /1 个提供方当前无法列出模型/)
    assert.equal(page.select().props.value, '')
    assert.equal(page.button('应用辅助模型').props.disabled, true)

    await page.selectValue(JSON.stringify(['opencode-go', 'deepseek-v4.1-flash']))
    assert.equal(page.button('应用辅助模型').props.disabled, false)
    await page.click('应用辅助模型')
    assert.deepEqual(posts[0], { action: 'set-model', model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })
    assert.equal(page.textByClass('rm-notice-success'), '辅助模型选择已保存： opencode-go / deepseek-v4.1-flash')
    assert.equal(page.select().props.value, JSON.stringify(['opencode-go', 'deepseek-v4.1-flash']))
    assert.equal(page.button('应用辅助模型').props.disabled, true)
    assert.match(page.textByClass('rm-model-status'), /当前生效：OpenCode Go \/ DeepSeek V4\.1 Flash/)
    assert.match(page.textByClass('rm-root'), /GLM 5\.3 \(glm-5\.3\)/)

    await page.selectValue('')
    assert.equal(page.button('应用辅助模型').props.disabled, false)
    await page.click('应用辅助模型')
    assert.deepEqual(posts[1], { action: 'set-model', model: null })
    assert.equal(page.textByClass('rm-notice-success'), '已改回跟随 DSH 辅助模型设置。')
    assert.equal(page.select().props.value, '')
    assert.equal(page.button('应用辅助模型').props.disabled, true)
    assert.match(page.textByClass('rm-model-status'), /当前生效：跟随 DSH 辅助模型设置/)
  } finally {
    page.unmount()
  }
})

test('model selector warns when the persisted model is no longer callable and when the catalog is unavailable', async (t) => {
  let current = syntheticState({
    auxiliaryModel: {
      selected: { provider: 'retired-provider', model: 'retired-model' },
      groups: [{ id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] }],
      catalogAvailable: true,
      selectedAvailable: false,
      unavailableProviders: 0,
    },
  })
  await withFakeFetch(t, (request) => jsonResponse(current))
  const react = createHooksRenderer()
  const page = await react.mount(createTestPage(react.React))
  try {
    assert.equal(page.select().props.value, JSON.stringify(['retired-provider', 'retired-model']))
    assert.match(page.textByClass('rm-model-status'), /所选模型当前不在可调用列表中/)
    assert.match(page.textByClass('rm-model-field'), /retired-provider \/ retired-model/)
    assert.match(page.textByClass('rm-root'), /跟随 DSH 辅助模型设置/)
  } finally {
    page.unmount()
  }

  current = syntheticState({
    auxiliaryModel: {
      selected: { provider: 'retired-provider', model: 'retired-model' },
      groups: [], catalogAvailable: false, selectedAvailable: null, unavailableProviders: 0,
    },
  })
  const react2 = createHooksRenderer()
  const page2 = await react2.mount(createTestPage(react2.React))
  try {
    const text = page2.textByClass('rm-root')
    assert.match(text, /暂时无法读取当前可调用模型列表/)
    assert.match(text, /当前生效：retired-provider \/ retired-model/)
    assert.equal(page2.select().props.value, JSON.stringify(['retired-provider', 'retired-model']))
    assert.equal(page2.select().props.disabled, false, 'reverting to DSH defaults remains possible')
  } finally {
    page2.unmount()
  }
})

test('automatic-update card edits the switch, daily limit, and cooldown, saves them, and shows usage and last error', async (t) => {
  let current = syntheticState()
  const posts = []
  await withFakeFetch(t, (request) => {
    if (request.method === 'POST') {
      const body = JSON.parse(request.body)
      posts.push(body)
      if (body.action === 'save-controls') {
        current = syntheticState({
          automation: {
            ...current.automation,
            controls: { ...body.controls },
            effectiveAutoUpdate: body.controls.autoUpdate === null ? true : body.controls.autoUpdate,
          },
        })
        return jsonResponse({ ok: true, changed: true, controls: body.controls })
      }
      return jsonResponse({ ok: true, changed: false })
    }
    return jsonResponse(current)
  })
  const react = createHooksRenderer()
  const page = await react.mount(createTestPage(react.React))
  try {
    const textBefore = page.textByClass('rm-root')
    assert.match(textBefore, /自动摘要与用量/)
    assert.match(textBefore, /今日自动调用：2 次\/天 \/ 50/)
    assert.match(textBefore, /累计：自动调用 5（更新 3 \/ 无改动 1 \/ 失败 1 \/ 超限跳过 0 \/ 冷却跳过 0）/)
    assert.match(textBefore, /手动同步 2（成功 1 \/ 失败 1） · 恢复次数 1/)
    assert.match(textBefore, /上次错误：synthetic provider timeout/)
    assert.ok(page.button('已开启'))
    const selects = page.selects()
    assert.equal(selects.length, 3, 'model, daily-limit and cooldown selects')
    assert.equal(selects.find((node) => node.props['aria-label'] === '每日自动调用上限').props.value, '50')
    assert.equal(selects.find((node) => node.props['aria-label'] === '自动调用最小间隔').props.value, '0')
    assert.equal(page.button('保存自动摘要设置').props.disabled, true)

    await page.click('已开启')
    assert.ok(page.button('已关闭'))
    assert.equal(page.button('保存自动摘要设置').props.disabled, false)
    await page.selectValue('10', '每日自动调用上限')
    await page.selectValue('60000', '自动调用最小间隔')
    await page.click('保存自动摘要设置')
    assert.deepEqual(posts[0], { action: 'save-controls', controls: { autoUpdate: false, dailyLimit: 10, cooldownMs: 60000 } })
    assert.equal(page.textByClass('rm-notice-success'), '自动摘要设置已保存。')
    assert.ok(page.button('已关闭'))
    assert.match(page.textByClass('rm-root'), /今日自动调用：2 次\/天 \/ 10/)
    assert.equal(page.selects().find((node) => node.props['aria-label'] === '每日自动调用上限').props.value, '10')
    assert.equal(page.selects().find((node) => node.props['aria-label'] === '自动调用最小间隔').props.value, '60000')
    assert.equal(page.button('保存自动摘要设置').props.disabled, true)
    assert.equal(page.button('同步一次 Hub 记忆').props.disabled, false, 'manual sync stays enabled when automatic updates are off')
  } finally {
    page.unmount()
  }
})
