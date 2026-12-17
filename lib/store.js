// 存储层：零依赖 JSON 文件存储（学习用，生产环境可替换为 SQLite/MySQL）
// 数据文件默认为 data/store.json，写入采用「临时文件 + 原子重命名」避免半写损坏。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const LOG_LIMIT = 1000; // 日志最多保留条数

export function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const got = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(hash, 'hex'));
}

function nowIso() {
  return new Date().toISOString();
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function defaultData(adminPassword) {
  return {
    meta: {
      createdAt: nowIso(),
      secret: crypto.randomBytes(32).toString('hex'),
      adminPassword: hashPassword(adminPassword),
      userQuota: 20000, // 初始额度（学习演示：1 额度 = 100 tokens）
      siteName: 'MinMax AI',
    },
    channels: [],
    tokens: [],
    logs: [],
    pricing: {}, // { [model]: { inputRatio, outputRatio } } 自定义倍率
    redemptions: [], // 兑换码
    quotaLogs: [], // 充值/消费记录
    counters: { day: todayStr(), requests: 0, promptTokens: 0, completionTokens: 0, quotaUsed: 0 },
  };
}

export class JsonStore {
  constructor(filePath) {
    this.path = filePath;
    this.data = null;
    this._saveTimer = null;
  }

  load(adminPassword) {
    try {
      this.data = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      this.data.meta ||= {};
      this.data.meta.secret ||= crypto.randomBytes(32).toString('hex');
      // 环境变量指定了初始密码时，以它为准（便于运维重置）
      if (adminPassword) {
        this.data.meta.adminPassword = hashPassword(adminPassword);
      }
    } catch {
      this.data = defaultData(adminPassword);
      this.saveNow();
    }
    // 结构兜底
    this.data.channels ||= [];
    this.data.tokens ||= [];
    this.data.logs ||= [];
    this.data.pricing ||= {};
    this.data.redemptions ||= [];
    this.data.quotaLogs ||= [];
    this.data.counters ||= { day: todayStr(), requests: 0, promptTokens: 0, completionTokens: 0, quotaUsed: 0 };
    this.rollCountersIfNeeded();
    return this.data;
  }

  get() {
    return this.data;
  }

  // mutate(fn) 修改数据后自动防抖落盘
  mutate(fn) {
    fn(this.data);
    this.scheduleSave();
  }

  scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 150);
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = this.path + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.path);
  }

  rollCountersIfNeeded() {
    if (this.data.counters.day !== todayStr()) {
      this.data.counters = { day: todayStr(), requests: 0, promptTokens: 0, completionTokens: 0, quotaUsed: 0 };
    }
  }

  addLog(entry) {
    this.rollCountersIfNeeded();
    const c = this.data.counters;
    c.requests += 1;
    c.promptTokens += entry.promptTokens || 0;
    c.completionTokens += entry.completionTokens || 0;
    c.quotaUsed += entry.cost || 0;
    this.data.logs.unshift(entry);
    if (this.data.logs.length > LOG_LIMIT) this.data.logs.length = LOG_LIMIT;
    this.scheduleSave();
  }

  clearLogs() {
    this.mutate((d) => {
      d.logs = [];
      d.counters = { day: todayStr(), requests: 0, promptTokens: 0, completionTokens: 0, quotaUsed: 0 };
    });
  }

  static genId(prefix) {
    return prefix + '_' + crypto.randomBytes(8).toString('hex');
  }

  static genTokenKey() {
    // 与主流服务一致：sk- 开头，64 位十六进制随机
    return 'sk-' + crypto.randomBytes(32).toString('hex');
  }

  static maskSecret(s) {
    if (!s) return '';
    if (s.length <= 10) return s.slice(0, 3) + '***';
    return s.slice(0, 6) + '***' + s.slice(-4);
  }
}
