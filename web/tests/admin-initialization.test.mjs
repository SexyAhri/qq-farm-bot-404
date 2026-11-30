import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// 沿用项目的 Node 内置测试运行器。
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const vue = require('vue')
const { parse, compileScript } = require('vue/compiler-sfc')

const { descriptor } = parse(readFileSync(new URL('../src/views/Login.vue', import.meta.url), 'utf8'))
const { content } = compileScript(descriptor, { id: 'login-test' })
const { outputText } = ts.transpileModule(content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

function harness(api) {
  let mounted
  const token = vue.ref('')
  const redirects = []
  const imports = {
    'vue': { ...vue, onMounted: callback => mounted = callback, onBeforeUnmount() {} },
    '@vueuse/core': { useStorage: () => token },
    'vue-router': { useRoute: () => ({ query: {} }), useRouter: () => ({ replace: async path => redirects.push(path) }) },
    '@/api': { default: api },
    '@/components/ui/BaseButton.vue': { default: {} },
    '@/components/ui/BaseInput.vue': { default: {} },
    '@/stores/app': { useAppStore: () => ({ loginPageConfig: {} }) },
  }
  const module = { exports: {} }
  // 编译实际页面逻辑，仅替换 HTTP、路由和生命周期，不连接真实服务端。
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', 'setInterval', outputText)(
    id => imports[id] || require(id),
    module,
    module.exports,
    () => 1,
  )
  const state = module.exports.default.setup({}, { expose() {} })
  return { state, token, redirects, mount: () => mounted() }
}

test('首次检查完成前不能提交，未初始化必须确认密码，创建成功自动进入', async () => {
  const calls = []
  const h = harness({
    get: async () => ({ data: { ok: true, data: { initialized: false } } }),
    post: async (url, body) => {
      calls.push({ url, body })
      return { data: { ok: true, data: { token: 'created-token' } } }
    },
  })
  const s = h.state
  s.username.value = 'owner'
  s.password.value = 'SafePass42!'
  assert.equal(s.canSubmit.value, false)
  await h.mount()
  assert.equal(s.setupRequired.value, true)
  assert.equal(s.canSubmit.value, false)
  s.setupPasswordConfirmation.value = 'different'
  assert.equal(s.setupPasswordMismatch.value, true)
  s.setupPasswordConfirmation.value = s.password.value
  assert.equal(s.canSubmit.value, true)
  await s.submit()
  assert.equal(calls[0].url, '/api/setup')
  assert.equal(calls[0].body.username, 'owner')
  assert.equal(h.token.value, 'created-token')
  assert.deepEqual(h.redirects, ['/'])
})

test('状态读取失败禁止提交，重试后已有实例走普通登录', async () => {
  let fail = true
  const calls = []
  const h = harness({
    get: async () => {
      if (fail)
        throw new Error('连接失败')
      return { data: { ok: true, data: { initialized: true } } }
    },
    post: async (url) => {
      calls.push(url)
      return { data: { ok: true, data: { token: 'login-token' } } }
    },
  })
  await h.mount()
  h.state.username.value = 'owner'
  h.state.password.value = 'SafePass42!'
  assert.equal(h.state.setupError.value, '连接失败')
  await h.state.submit()
  assert.equal(calls.length, 0)
  fail = false
  await h.state.checkSetup()
  await h.state.submit()
  assert.deepEqual(calls, ['/api/login'])
})

test('创建在途禁止重复提交，另一客户端已完成时切回登录并保留用户名', async () => {
  let rejectRequest
  let count = 0
  const h = harness({
    get: async () => ({ data: { ok: true, data: { initialized: false } } }),
    post: () => {
      count++
      return new Promise((resolve, reject) => rejectRequest = reject)
    },
  })
  await h.mount()
  const s = h.state
  s.username.value = 'owner'
  s.password.value = s.setupPasswordConfirmation.value = 'SafePass42!'
  const pending = s.submit()
  await s.submit()
  assert.equal(count, 1)
  rejectRequest({ response: { data: { errorType: 'setup_complete', error: '管理员已创建，请登录' } } })
  await pending
  assert.equal(s.submitting.value, false)
  assert.equal(s.setupRequired.value, false)
  assert.equal(s.username.value, 'owner')
  assert.equal(s.errorMessage.value, '管理员已创建，请登录')
  assert.equal(h.token.value, '')
  assert.deepEqual(h.redirects, [])
})

test('创建保存失败保留输入和创建模式，允许重试', async () => {
  const h = harness({
    get: async () => ({ data: { ok: true, data: { initialized: false } } }),
    post: async () => { throw Object.assign(new Error('保存失败'), { response: { data: { error: '保存失败' } } }) },
  })
  await h.mount()
  const s = h.state
  s.username.value = 'owner'
  s.password.value = s.setupPasswordConfirmation.value = 'SafePass42!'
  await s.submit()
  assert.equal(s.setupRequired.value, true)
  assert.equal(s.canSubmit.value, true)
  assert.equal(s.password.value, 'SafePass42!')
  assert.equal(s.errorMessage.value, '保存失败')
  assert.equal(h.token.value, '')
})
