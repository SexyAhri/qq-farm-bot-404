export {};
const fs = require('node:fs');
const { getDataFile, ensureDataDir } = require('../config/runtime-paths');
const security = require('./auth-security');
const { readJsonFileStrict, writeJsonFileAtomic, storageError } = require('../services/json-db');

const ADMIN_FILE: string = getDataFile('admin.json');

interface AdminRecord {
    username: string;
    password: string;
    createdAt: number;
    mustChangePassword?: boolean;
}

let admin: AdminRecord | null = null;

function normalizeAdmin(raw: any): AdminRecord | null {
    if (!raw || typeof raw !== 'object' || !String(raw.password || '').trim()) return null;
    return {
        username: String(raw.username || 'admin').trim() || 'admin',
        password: String(raw.password),
        createdAt: Number(raw.createdAt) || Date.now(),
        mustChangePassword: raw.mustChangePassword === true || undefined,
    };
}

function saveAdmin(next: AdminRecord): void {
    ensureDataDir();
    writeJsonFileAtomic(ADMIN_FILE, { admin: next });
    admin = next;
}

function loadAdmin(): AdminRecord | null {
    if (admin) return admin;
    const missing = Symbol('missing');
    const data = readJsonFileStrict(ADMIN_FILE, () => missing);
    if (data === missing) return null;
    const loaded = normalizeAdmin(data?.admin || data);
    if (!loaded) throw storageError('读取', ADMIN_FILE, new Error('Invalid administrator record'));
    admin = loaded;
    return admin;
}

function getAdminInfo(): { username: string; role: 'admin'; mustChangePassword: boolean } | null {
    const current = loadAdmin();
    if (!current) return null;
    return { username: current.username, role: 'admin', mustChangePassword: current.mustChangePassword === true };
}

function getSetupStatus(): { initialized: boolean } {
    return { initialized: loadAdmin() !== null };
}

function initializeAdmin(username: unknown, password: unknown, ip: string = 'unknown'): any {
    if (loadAdmin()) return { error: 'setup_complete', message: '管理员已创建，请使用已有账号登录' };
    security.loadLoginAttempts();
    const rateLimit = security.checkRateLimit(ip);
    if (!rateLimit.allowed) return { error: 'rate_limit', ...rateLimit };
    if (typeof username !== 'string' || !/^[\w-]{3,32}$/.test(username.trim())) {
        return { error: 'invalid_input', message: '用户名需为 3–32 位字母、数字、下划线或短横线' };
    }
    if (typeof password !== 'string') return { error: 'invalid_input', message: '请输入密码' };
    const validation = security.validatePasswordStrength(password);
    if (!validation.valid) return { error: 'invalid_input', message: validation.errors.join('；') };
    const next: AdminRecord = {
        username: username.trim(),
        password: security.hashPassword(password),
        createdAt: Date.now(),
    };
    ensureDataDir();
    try {
        // 排他创建：另一请求/进程先完成初始化时，绝不能覆盖其管理员凭据。
        fs.writeFileSync(ADMIN_FILE, JSON.stringify({ admin: next }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error: any) {
        if (error.code === 'EEXIST') return { error: 'setup_complete', message: '管理员已创建，请使用已有账号登录' };
        throw storageError('保存', ADMIN_FILE, error);
    }
    admin = next;
    return getAdminInfo();
}

function validateAdmin(username: string, password: string, ip: string = 'unknown'): any {
    const current = loadAdmin();
    if (!current) return { error: 'setup_required', message: '请先创建管理员账号' };
    security.loadLoginAttempts();
    const rateLimit = security.checkRateLimit(ip);
    if (!rateLimit.allowed) return { error: 'rate_limit', ...rateLimit };
    const lockout = security.checkAdminLockout();
    if (lockout.locked) return { error: 'locked', ...lockout };

    if (username !== current.username || !security.verifyPassword(password, current.password)) {
        const attempt = security.recordFailedAttempt();
        return attempt.locked
            ? { error: 'locked', message: attempt.message }
            : { error: 'invalid_credentials', message: `用户名或密码错误，剩余尝试次数: ${attempt.remainingAttempts}` };
    }

    security.clearFailedAttempts();
    if (security.needsRehash(current.password)) {
        saveAdmin({ ...current, password: security.hashPassword(password) });
    }
    return getAdminInfo();
}

function changePassword(oldPassword: string, newPassword: string): { ok: boolean; error?: string; message?: string } {
    const current = loadAdmin();
    if (!current) return { ok: false, error: '请先创建管理员账号' };
    if (!security.verifyPassword(oldPassword, current.password)) return { ok: false, error: '当前密码错误' };
    const validation = security.validatePasswordStrength(newPassword);
    if (!validation.valid) return { ok: false, error: validation.errors.join('；') };
    const next = { ...current, password: security.hashPassword(newPassword) };
    delete next.mustChangePassword;
    saveAdmin(next);
    return { ok: true, message: '密码修改成功' };
}

module.exports = { getAdminInfo, getSetupStatus, initializeAdmin, validateAdmin, changePassword };
