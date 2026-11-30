const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-admin-init-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function load(file, overrides = {}) {
    const filename = path.resolve(__dirname, '../dist', file);
    const realRequire = createRequire(filename);
    const sandbox = {
        require: name => overrides[name] || realRequire(name),
        module: { exports: {} }, exports: {}, process, console, Buffer,
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    return sandbox.module.exports;
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(root, 'instance-'));
    const file = path.join(dir, 'admin.json');
    const runtimePaths = { getDataFile: name => path.join(dir, name), ensureDataDir: () => fs.mkdirSync(dir, { recursive: true }) };
    const security = load('models/auth-security.js', { '../config/runtime-paths': runtimePaths });
    const reopen = (filesystem = fs) => load('models/admin-store.js', {
        'node:fs': filesystem,
        '../config/runtime-paths': runtimePaths,
        './auth-security': security,
    });
    return { dir, file, security, reopen, store: reopen() };
}

test('空实例不生成默认账号，首次创建后可登录且重启保留自定义用户名', () => {
    const { file, store, reopen } = fixture();
    assert.equal(fs.existsSync(file), false);
    assert.equal(store.getSetupStatus().initialized, false);
    assert.equal(store.getAdminInfo(), null);
    assert.equal(store.validateAdmin('admin', 'admin').error, 'setup_required');
    assert.equal(fs.existsSync(file), false);
    const info = store.initializeAdmin(' farm_owner ', 'SafePass42!');
    assert.equal(info.username, 'farm_owner');
    assert.equal(info.role, 'admin');
    assert.equal(info.mustChangePassword, false);
    assert.equal(info.password, undefined);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).admin;
    assert.notEqual(saved.password, 'SafePass42!');
    assert.equal(saved.password.includes(':'), true);
    const restarted = reopen();
    assert.equal(restarted.getSetupStatus().initialized, true);
    assert.equal(restarted.validateAdmin('farm_owner', 'SafePass42!').role, 'admin');
    assert.equal(restarted.validateAdmin('admin', 'admin').error, 'invalid_credentials');
});

test('非法输入、弱密码不创建账号；初始化请求遵守频率限制', () => {
    const { file, store } = fixture();
    for (const [username, password] of [[{}, 'SafePass42!'], ['a', 'SafePass42!'], ['a b', 'SafePass42!'], ['owner', 123], ['owner', '123456'], ['owner', 'a'.repeat(129)]]) {
        assert.equal(store.initializeAdmin(username, password).error, 'invalid_input');
        assert.equal(fs.existsSync(file), false);
    }
    for (let i = 0; i < 10; i++) store.initializeAdmin('', '', 'limited');
    assert.equal(store.initializeAdmin('owner', 'SafePass42!', 'limited').error, 'rate_limit');
    assert.equal(fs.existsSync(file), false);
});

test('已有记录禁止第二次创建，两个已打开的 store 也不能覆盖首个管理员', () => {
    const { file, store, reopen } = fixture();
    const other = reopen();
    assert.equal(other.getSetupStatus().initialized, false);
    store.initializeAdmin('first', 'SafePass42!');
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(other.initializeAdmin('second', 'OtherPass42!').error, 'setup_complete');
    assert.equal(store.initializeAdmin('second', 'OtherPass42!').error, 'setup_complete');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('文件排他创建拒绝检查之后出现的管理员记录', () => {
    const { file, reopen } = fixture();
    const existing = JSON.stringify({ admin: { username: 'first', password: 'existing-hash' } });
    const store = reopen({ ...fs, writeFileSync(target, value, options) {
        if (target === file) fs.writeFileSync(file, existing);
        return fs.writeFileSync(target, value, options);
    } });
    assert.equal(store.initializeAdmin('second', 'SafePass42!').error, 'setup_complete');
    assert.equal(fs.readFileSync(file, 'utf8'), existing);
});

test('损坏或结构无效的记录不能重新认领管理员', () => {
    const { file, reopen } = fixture();
    for (const content of ['{broken', '{}', 'null', '{"admin":{"username":"owner"}}']) {
        fs.writeFileSync(file, content);
        const store = reopen();
        assert.throws(() => store.getSetupStatus(), error => error.code === 'STORAGE_READ_FAILED');
        assert.throws(() => store.initializeAdmin('replacement', 'SafePass42!'), error => error.code === 'STORAGE_READ_FAILED');
        assert.equal(fs.readFileSync(file, 'utf8'), content);
    }
});

test('写入失败不会发布内存账号，恢复存储后可以重试', () => {
    const { file, reopen } = fixture();
    let fail = true;
    const store = reopen({ ...fs, writeFileSync(target, value, options) {
        if (target === file && fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return fs.writeFileSync(target, value, options);
    } });
    assert.throws(() => store.initializeAdmin('owner', 'SafePass42!'), error => error.code === 'STORAGE_WRITE_FAILED');
    assert.equal(store.getSetupStatus().initialized, false);
    assert.equal(fs.existsSync(file), false);
    fail = false;
    assert.equal(store.initializeAdmin('owner', 'SafePass42!').role, 'admin');
});

test('已有管理员及旧版默认改密标记兼容，改密后保留用户名', () => {
    const { file, security, reopen } = fixture();
    fs.writeFileSync(file, JSON.stringify({ admin: { username: 'legacy', password: security.hashPassword('admin'), createdAt: 123, mustChangePassword: true } }));
    const store = reopen();
    assert.equal(store.validateAdmin('legacy', 'admin').mustChangePassword, true);
    assert.equal(store.initializeAdmin('other', 'SafePass42!').error, 'setup_complete');
    assert.equal(store.changePassword('admin', 'SafePass42!').ok, true);
    assert.equal(reopen().validateAdmin('legacy', 'SafePass42!').mustChangePassword, false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).admin.createdAt, 123);
});

test('真实 HTTP 初始化、并发提交、登录与鉴权闭环', async (t) => {
    const { store } = fixture();
    const express = require('express');
    const app = express();
    app.use(express.json());
    const { mountAuthRoutes } = load('controllers/admin/auth-routes.js', {
        '../../models/admin-store': store,
        '../../services/logger': { createModuleLogger: () => ({ info() {}, warn() {} }) },
    });
    const ctx = { tokens: new Set() };
    mountAuthRoutes(app, ctx);
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (endpoint, body) => fetch(base + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const initial = await fetch(`${base  }/api/setup/status`);
    assert.equal(initial.headers.get('cache-control'), 'no-store');
    assert.equal((await initial.json()).data.initialized, false);
    assert.equal((await fetch(`${base  }/api/user/me`)).status, 401);
    const prematureLogin = await post('/api/login', { username: 'admin', password: 'admin' });
    assert.equal(prematureLogin.status, 409);
    assert.equal((await prematureLogin.json()).errorType, 'setup_required');
    assert.equal((await post('/api/setup', { username: 'owner', password: '123456' })).status, 400);
    const attempts = await Promise.all([
        post('/api/setup', { username: 'owner', password: 'SafePass42!' }),
        post('/api/setup', { username: 'owner', password: 'SafePass42!' }),
    ]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
    const result = await attempts.find(r => r.status === 200).json();
    assert.equal(result.data.role, 'admin');
    assert.equal(ctx.tokens.size, 1);
    const me = await fetch(`${base  }/api/user/me`, { headers: { 'x-admin-token': result.data.token } });
    assert.equal((await me.json()).data.username, 'owner');
    assert.equal((await (await fetch(`${base  }/api/setup/status`)).json()).data.initialized, true);
    assert.equal((await fetch(`${base  }/api/user/me`)).status, 401);
    assert.equal((await post('/api/login', { username: 'owner', password: 'SafePass42!' })).status, 200);
});
