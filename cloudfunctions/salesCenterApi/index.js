'use strict';

// 2026-12-01：云端 runtime 实际 Nodejs16.13，无原生 FormData；
// 部署时 latest SDK 依赖它上传文件，缺失会导致 uploadEvidenceImage 报 FormData is not defined。
// 这里用 undici（Node16 内置依赖）兜底，不影响其他 action。
if (typeof globalThis.FormData === 'undefined') {
  try { globalThis.FormData = require('form-data'); } catch (_) {}
}

// 2026-10-26 L3：建联截图内容指纹（服务端兜底，需 crypto 算 md5）
const crypto = require('crypto');

const ENV_ID = 'adq-tuoke-2-d9gktr9mn2e462acd';
const VERSION = 'v6.7-audit-idempotency-20260703';
// R12.1 (2026-07-03): 靶向品牌覆盖上限 3 次(跨销售累计). source in TARGET_SOURCES 且 brand 非空 才计数
const TARGET_SOURCES = ['26年4月后竞媒靶向名单'];
const BRAND_LIMIT = 3;
// Q1+Q2+Q3 (2026-07-03): 幂等键 + audit_log + traceId 三件套
const WRITE_ACTIONS = ['upsertRecord', 'deleteRecord', 'registerCustomer', 'updateAttribution', 'updateProgress', 'bulkImportCustomers', 'writeKpiSnapshot', 'uploadBlobSubCollection'];
const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000; // 24h
const DEFAULT_V2_VERSION = '20260622_v2_light';
const DEFAULT_V3_VERSION = '20260622_v3_big';
const COLLECTIONS = {
  snapshot: 'sc_snapshot_daily',
  top: 'sc_top_metrics',
  records: 'sc_customer_records',
  lookup: 'sc_customer_lookup',
  index: 'sc_customer_index',
  jobs: 'sc_import_jobs',
  progress: 'redspot_progress',
  legacyRecords: 'tuoke_records',
  sessions: 'user_sessions',
  customers: 'sc_customers',
  attributionLog: 'sc_attribution_log',
  // R5.2 KPI 快照集合（不可变，append-only）
  kpiSnapshots: 'sc_kpi_snapshots',
  // R5.5.6-8 (2026-06-25) 子集合 BFF 化, 替代 4MB 静态 .js
  customerLinks: 'sc_customer_links',          // 客户投放链路 (直播/小店/share)
  registerLookup: 'sc_register_lookup',         // 登记查重字典 (主体→简称 mapping + 老客标记)
  customerDiag: 'sc_customer_diag',             // 客户诊断指标
  // 2026-10-26 L3：建联截图指纹索引（fp → 绑定记录，用于拦截「一图多用」）
  evidenceFingerprints: 'sc_evidence_fingerprints',
  // Q1+Q2+Q3 (2026-07-03) 写操作可观测三件套
  auditLog: 'sc_audit_log',                     // 通用审计日志(所有写操作,含 traceId+idempotencyKey)
  idempotency: 'sc_idempotency',                // 幂等键缓存(24h 窗口,同 key 直接回放结果)
  // 2026-07-17 拓客登记同步审计：每个销售端浏览器自检上报「本机未同步记录」
  syncAudit: 'tuoke_sync_audit',
  // 2026-07-17h 销售实时登记集合（免登录直写，单一可信源 for 销售侧 live 登记）
  userRecords: 'tuoke_user_records'
};
const SALES = ['grettazhao', 'Jonzhu', 'kaikaigenli', 'kinsleyjin', 'lijunwu', 'ruilingzhan', 'yvaineechen'];

let cloudbase = null;
try { cloudbase = require('@cloudbase/node-sdk'); } catch (err) { cloudbase = null; }
let app = null;
let db = null;

function ok(action, data, meta) {
  return { ok: true, action, data: data || {}, meta: Object.assign({ env: ENV_ID, version: VERSION, ts: Date.now() }, meta || {}) };
}
function fail(action, code, message, detail) {
  return { ok: false, action, error: { code, message, detail: detail || null }, meta: { env: ENV_ID, version: VERSION, ts: Date.now() } };
}
function getDb() {
  if (!cloudbase) { const err = new Error('@cloudbase/node-sdk is not installed.'); err.code = 'DB_SDK_NOT_AVAILABLE'; throw err; }
  if (!app) app = cloudbase.init({ env: ENV_ID });
  if (!db) db = app.database();
  return db;
}
// 幂等建表：集合不存在时尝试创建（CloudBase 部分环境允许云函数内建表）
async function ensureCollection(name) {
  try {
    const database = getDb();
    await database.createCollection(name);
    return true;
  } catch (e) {
    // 已存在或无权建表 → 视为已就绪（写入时若仍失败会报错）
    console.warn('[ensureCollection] ' + name + ' create skipped:', e && e.message);
    return false;
  }
}
function rowsToMap(rows) { const out = {}; (rows || []).forEach((row) => { if (row && row.type) out[row.type] = row.payload; }); return out; }
function cleanChunk(row) { if (!row) return row; const out = Object.assign({}, row); delete out.payload; delete out.keys; return out; }
function cleanDoc(row) { if (!row) return row; return Object.assign({}, row); }
function safeLimit(n, def, max) { n = Number(n || def); if (!Number.isFinite(n)) n = def; return Math.min(max, Math.max(1, Math.floor(n))); }
function getActor(params, context) {
  return String((params && (params.operator || params.rtx || params.user || params._rtx)) || (context && context.OPENID) || 'unknown').trim() || 'unknown';
}

async function queryByTypes(collectionName, types, params) {
  const database = getDb();
  const _ = database.command;
  const where = {};
  if (params && params.snapshotVersion) where.snapshotVersion = params.snapshotVersion;
  if (params && params.dataDate) where.dataDate = params.dataDate;
  if (types && types.length) where.type = _.in(types);
  const res = await database.collection(collectionName).where(where).limit(100).get();
  return res && res.data ? res.data : [];
}
async function getLatestVersion(phase) {
  const database = getDb();
  const where = phase ? { phase } : {};
  const res = await database.collection(COLLECTIONS.jobs).where(where).orderBy('generatedAt', 'desc').limit(1).get();
  const list = res && res.data ? res.data : [];
  return list[0] || null;
}
async function getBootstrap(params) {
  params = params || {}; params.snapshotVersion = params.snapshotVersion || DEFAULT_V2_VERSION;
  const types = params.types || ['center_daily_kpi', 'center_quarter_summary', 'dashboard_runtime_summary', 'center_sales_summary', 'current_rising'];
  const rows = await queryByTypes(COLLECTIONS.snapshot, types, params);
  return ok('getBootstrap', { mode: 'cloud', records: rows, payload: rowsToMap(rows), count: rows.length }, { collection: COLLECTIONS.snapshot });
}
async function getTopMetrics(params) {
  params = params || {}; params.snapshotVersion = params.snapshotVersion || DEFAULT_V2_VERSION;
  const types = params.types || ['top80_effective_metrics', 'top_status_data', 'top_status_list', 'redblack_data', 'top_rising_data', 'yest_new_customer_tasks', 'enough_candidates'];
  const rows = await queryByTypes(COLLECTIONS.top, types, params);
  return ok('getTopMetrics', { mode: 'cloud', records: rows, payload: rowsToMap(rows), count: rows.length }, { collection: COLLECTIONS.top });
}

// R8.3 (2026-06-25): tuoke_records 全量导出 (agent 端拉云端到本地, 替代浏览器 cloud.download)
// 服务端分页拉, 默认 1000/页 (CloudBase 单次查询硬上限), 客户端用 nextCursor 翻页
async function exportAllRecords(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  const pageSize = Math.min(Math.max(1, Number(params.pageSize) || 1000), 1000);
  const cursor = params.cursor;
  const q = database.collection(COLLECTIONS.legacyRecords);
  const query = cursor ? q.where({ _id: _.gt(String(cursor)) }) : q;
  const res = await query.orderBy('_id', 'asc').limit(pageSize).get();
  const rows = (res && res.data) || [];
  const lastId = rows.length ? rows[rows.length - 1]._id : null;
  return ok('exportAllRecords', {
    rows: rows,
    count: rows.length,
    hasMore: rows.length === pageSize,
    nextCursor: lastId
  }, { collection: COLLECTIONS.legacyRecords });
}

async function queryRecords(params) {
  params = params || {};
  const database = getDb();
  const snapshotVersion = params.snapshotVersion || DEFAULT_V3_VERSION;
  const page = Math.max(1, Number(params.page || 1));
  const pageSize = safeLimit(params.pageSize, 50, 500);
  const chunkSize = 500;
  const offset = (page - 1) * pageSize;
  const firstChunk = Math.floor(offset / chunkSize);
  const lastOffset = offset + pageSize - 1;
  const lastChunk = Math.floor(lastOffset / chunkSize);
  const rows = [];
  let totalRecords = 0;
  let chunksMeta = [];
  for (let chunkIndex = firstChunk; chunkIndex <= lastChunk; chunkIndex += 1) {
    const res = await database.collection(COLLECTIONS.records).where({ snapshotVersion, type: 'tuoke_real_records', chunkIndex }).limit(1).get();
    const chunk = res && res.data && res.data[0] ? res.data[0] : null;
    if (!chunk) continue;
    totalRecords = chunk.totalRecords || totalRecords;
    const payload = Array.isArray(chunk.payload) ? chunk.payload : [];
    const start = chunkIndex === firstChunk ? offset % chunkSize : 0;
    const need = pageSize - rows.length;
    rows.push.apply(rows, payload.slice(start, start + need));
    chunksMeta.push(cleanChunk(chunk));
    if (rows.length >= pageSize) break;
  }
  return ok('queryRecords', { mode: 'cloud', snapshotVersion, page, pageSize, chunkIndex: firstChunk, count: rows.length, totalRecords, rows, chunks: chunksMeta }, { collection: COLLECTIONS.records });
}
async function getLookupRows(type, snapshotVersion, key, chunkIndex) {
  const database = getDb();
  const where = { snapshotVersion };
  if (type) where.type = type;
  if (key) where.keys = key;
  if (typeof chunkIndex !== 'undefined' && chunkIndex !== null) where.chunkIndex = Number(chunkIndex);
  const res = await database.collection(COLLECTIONS.lookup).where(where).limit(key || typeof chunkIndex !== 'undefined' ? 5 : 100).get();
  return res && res.data ? res.data : [];
}
async function queryLookup(params) {
  params = params || {};
  const snapshotVersion = params.snapshotVersion || DEFAULT_V3_VERSION;
  const type = params.type || 'mapping_data';
  const includePayload = !!params.includePayload;
  const keys = Array.isArray(params.keys) ? params.keys : (params.key ? [params.key] : []);
  if (!keys.length) {
    const chunks = await getLookupRows(type, snapshotVersion, null, params.chunkIndex);
    return ok('queryLookup', { mode: 'cloud', snapshotVersion, type, count: chunks.length, chunks: chunks.map(includePayload ? cleanDoc : cleanChunk) }, { collection: COLLECTIONS.lookup });
  }
  const found = {};
  for (const key of keys) {
    const chunks = await getLookupRows(type, snapshotVersion, key);
    chunks.forEach((chunk) => {
      const payload = chunk && chunk.payload ? chunk.payload : {};
      if (Object.prototype.hasOwnProperty.call(payload, key)) found[key] = payload[key];
    });
  }
  return ok('queryLookup', { mode: 'cloud', snapshotVersion, type, requested: keys.length, foundCount: Object.keys(found).length, payload: found }, { collection: COLLECTIONS.lookup });
}
async function getCustomerIndex(name, snapshotVersion) {
  const database = getDb();
  const res = await database.collection(COLLECTIONS.index).where({ snapshotVersion, type: 'customer_name_index', keys: name }).limit(5).get();
  const chunks = res && res.data ? res.data : [];
  for (const chunk of chunks) { const payload = chunk && chunk.payload ? chunk.payload : {}; if (Object.prototype.hasOwnProperty.call(payload, name)) return { refs: payload[name], chunk: cleanChunk(chunk) }; }
  return { refs: [], chunk: null };
}
async function getRecordByRef(ref, snapshotVersion) {
  if (!ref || typeof ref.chunkIndex === 'undefined') return null;
  const database = getDb();
  const res = await database.collection(COLLECTIONS.records).where({ snapshotVersion, type: 'tuoke_real_records', chunkIndex: ref.chunkIndex }).limit(1).get();
  const chunk = res && res.data && res.data[0] ? res.data[0] : null;
  const payload = chunk && Array.isArray(chunk.payload) ? chunk.payload : [];
  let row = payload[ref.rowIndex];
  if (!row || (ref._id && row._id !== ref._id)) row = payload.find((r) => (ref._id && r._id === ref._id) || (ref.id && r.id === ref.id)) || null;
  return row ? { row, chunk: cleanChunk(chunk) } : null;
}
async function getCustomerDetail(params) {
  params = params || {};
  const name = params.name || params.shortName || params.customerName;
  if (!name) return fail('getCustomerDetail', 'MISSING_NAME', 'name/shortName is required');
  const snapshotVersion = params.snapshotVersion || DEFAULT_V3_VERSION;
  const lookupTypes = params.lookupTypes || ['mapping_data', 'customer_link_data', 'customer_main_product'];
  const detail = { name, lookup: {} };
  for (const type of lookupTypes) { const res = await queryLookup({ snapshotVersion, type, keys: [name] }); detail.lookup[type] = res.data && res.data.payload ? res.data.payload[name] : undefined; }
  const indexResult = await getCustomerIndex(name, snapshotVersion);
  detail.indexRefs = indexResult.refs || []; detail.indexChunk = indexResult.chunk;
  if (detail.indexRefs.length) { const recordResult = await getRecordByRef(detail.indexRefs[0], snapshotVersion); detail.record = recordResult ? recordResult.row : null; detail.recordChunk = recordResult ? recordResult.chunk : null; }
  return ok('getCustomerDetail', { mode: 'cloud', snapshotVersion, detail, foundLookup: Object.values(detail.lookup).some((v) => typeof v !== 'undefined'), foundRecord: !!detail.record, indexRefCount: detail.indexRefs.length }, { collection: COLLECTIONS.index });
}
async function getProgress(params) {
  params = params || {};
  const database = getDb();
  const where = {};
  if (params.dateKey) where.dateKey = String(params.dateKey);
  if (params.taskKey) where.taskKey = String(params.taskKey);
  if (params.taskType) where.taskType = String(params.taskType);
  const limit = safeLimit(params.limit, 200, 500);
  const res = await database.collection(COLLECTIONS.progress).where(where).orderBy('ts', 'desc').limit(limit).get();
  const rows = res && res.data ? res.data : [];
  return ok('getProgress', { rows, count: rows.length, query: where }, { collection: COLLECTIONS.progress });
}
async function updateProgress(params, context) {
  params = params || {};
  const database = getDb();
  const taskKey = params.taskKey || (params.customerName ? 'mobile:' + params.customerName : '');
  if (!taskKey) return fail('updateProgress', 'MISSING_TASK_KEY', 'taskKey or customerName is required');
  const doc = Object.assign({}, params.payload || {}, {
    taskKey: String(taskKey),
    customerName: params.customerName || (params.payload && params.payload.customerName) || '',
    taskType: params.taskType || (params.payload && params.payload.taskType) || 'top_drop_customer',
    status: params.status || (params.payload && params.payload.status) || 'done',
    dateKey: params.dateKey || (params.payload && params.payload.dateKey) || new Date().toISOString().slice(0, 10),
    operator: getActor(params, context),
    ts: Date.now(),
    source: 'salesCenterApi'
  });
  const res = await database.collection(COLLECTIONS.progress).add(doc);
  return ok('updateProgress', { id: res && res.id, record: doc }, { collection: COLLECTIONS.progress });
}
async function upsertRecord(params, context) {
  params = params || {};
  const database = getDb();
  const record = Object.assign({}, params.record || params.payload || {});
  if (!record.name && !record.shortName) return fail('upsertRecord', 'MISSING_NAME', 'record.name or record.shortName is required');
  const now = Date.now();
  record.name = record.name || record.shortName;
  record.shortName = record.shortName || record.name;
  record._updatedAt = now;
  record._recorded_by = record._recorded_by || record.sale || getActor(params, context);
  record._rtx = record._rtx || record.sale || getActor(params, context);
  if (!record.id) record.id = now;
  if (!record._createdAt) record._createdAt = now;
  let updated = false;
  let updatedId = '';
  if (params._id || record._id) {
    const id = params._id || record._id;
    try { await database.collection(COLLECTIONS.legacyRecords).doc(id).update(record); updated = true; updatedId = id; } catch (_) {}
  }
  if (!updated && params.id) {
    const res = await database.collection(COLLECTIONS.legacyRecords).where({ id: params.id }).limit(1).get();
    const row = res && res.data && res.data[0];
    if (row && row._id) { await database.collection(COLLECTIONS.legacyRecords).doc(row._id).update(record); updated = true; updatedId = row._id; }
  }
  if (updated) {
    // R6.3 审计日志: 如果 record 改了 sale, 自动 append attribution_log
    try {
      if (record.sale || record._rtx) {
        await database.collection(COLLECTIONS.attributionLog).add({
          customerId: record.customerId || '', primaryName: record.name || record.shortName || '',
          shortName: record.shortName || '', fromSale: '', toSale: record.sale || record._rtx || '',
          operator: getActor(params, context), reason: 'upsertRecord:update',
          ts: now, action: 'upsertRecord', source: 'tuoke_records', _id_target: updatedId
        });
      }
    } catch (_) { /* 不阻断主流程 */ }
    return ok('upsertRecord', { updated: true, id: updatedId, record }, { collection: COLLECTIONS.legacyRecords });
  }
  const addRes = await database.collection(COLLECTIONS.legacyRecords).add(record);
  // R6.3 审计日志: 新增登记也记一条
  try {
    if (record.sale || record._rtx) {
      await database.collection(COLLECTIONS.attributionLog).add({
        customerId: record.customerId || '', primaryName: record.name || record.shortName || '',
        shortName: record.shortName || '', fromSale: '', toSale: record.sale || record._rtx || '',
        operator: getActor(params, context), reason: 'upsertRecord:insert',
        ts: now, action: 'upsertRecord', source: 'tuoke_records', _id_target: addRes && addRes.id
      });
    }
  } catch (_) { /* 不阻断 */ }
  return ok('upsertRecord', { updated: false, id: addRes && addRes.id, record }, { collection: COLLECTIONS.legacyRecords });
}
async function deleteRecord(params, context) {
  params = params || {};
  if (!params._id) return fail('deleteRecord', 'MISSING_ID', '_id is required');
  const database = getDb();
  const soft = params.soft !== false;
  if (soft) {
    const patch = { _deleted: true, _deletedAt: Date.now(), _deletedBy: getActor(params, context) };
    await database.collection(COLLECTIONS.legacyRecords).doc(params._id).update(patch);
    return ok('deleteRecord', { soft: true, id: params._id }, { collection: COLLECTIONS.legacyRecords });
  }
  await database.collection(COLLECTIONS.legacyRecords).doc(params._id).remove();
  return ok('deleteRecord', { soft: false, id: params._id }, { collection: COLLECTIONS.legacyRecords });
}
async function exportRecords(params) {
  params = params || {};
  const database = getDb();
  const limit = safeLimit(params.limit, 100, 500);
  const page = Math.max(1, Number(params.page || 1));
  const skip = (page - 1) * limit;
  const res = await database.collection(COLLECTIONS.legacyRecords).skip(skip).limit(limit).get();
  const rows = res && res.data ? res.data : [];
  return ok('exportRecords', { page, limit, rows, count: rows.length }, { collection: COLLECTIONS.legacyRecords });
}
async function listVersions() {
  const latest = await getLatestVersion(); const latestV2 = await getLatestVersion('v2_light'); const latestV3 = await getLatestVersion('v3_big'); const latestV31 = await getLatestVersion('v3_1_customer_index');
  return ok('listVersions', { latest: latest ? latest.snapshotVersion : null, latestV2: latestV2 ? latestV2.snapshotVersion : DEFAULT_V2_VERSION, latestV3: latestV3 ? latestV3.snapshotVersion : DEFAULT_V3_VERSION, latestV31: latestV31 ? latestV31.snapshotVersion : DEFAULT_V3_VERSION, versions: [latest, latestV2, latestV3, latestV31].filter(Boolean), collection: COLLECTIONS.jobs });
}

/* ============ R2: customers 主集合 (单一可信源, 归属与KPI解耦) ============ */
function normName(s) { return String(s || '').trim(); }
async function findCustomerByName(database, name) {
  const _ = database.command;
  name = normName(name);
  if (!name) return null;
  let res = await database.collection(COLLECTIONS.customers).where({ primaryName: name }).limit(1).get();
  if (res && res.data && res.data[0]) return res.data[0];
  res = await database.collection(COLLECTIONS.customers).where({ aliases: _.elemMatch(_.eq(name)) }).limit(1).get();
  if (res && res.data && res.data[0]) return res.data[0];
  return null;
}
async function checkCustomer(params) {
  params = params || {};
  const database = getDb();
  const name = normName(params.name || params.primaryName || params.shortName);
  if (!name) return fail('checkCustomer', 'MISSING_NAME', 'name is required');
  const existing = await findCustomerByName(database, name);
  return ok('checkCustomer', {
    name: name,
    exists: !!existing,
    alreadyAttributed: !!(existing && existing.sale),
    currentSale: existing ? existing.sale : '',
    customerId: existing ? existing.customerId : '',
    firstRegisterBy: existing ? existing.firstRegisterBy : '',
    firstRegisterAt: existing ? existing.firstRegisterAt : 0,
    isOld24: existing ? !!existing.isOld24 : false,
    firstQuarter: existing ? (existing.firstQuarter || '') : '',
    aliases: existing ? (existing.aliases || []) : []
  }, { collection: COLLECTIONS.customers });
}
async function registerCustomer(params, context) {
  params = params || {};
  const database = getDb();
  const name = normName(params.name || params.primaryName || params.shortName);
  const sale = normName(params.sale);
  if (!name) return fail('registerCustomer', 'MISSING_NAME', 'name is required');
  if (sale && SALES.indexOf(sale) < 0) return fail('registerCustomer', 'INVALID_SALE', 'sale not in known list: ' + sale);
  const actor = getActor(params, context);
  const now = Date.now();
  const existing = await findCustomerByName(database, name);
  if (existing) {
    const patch = {};
    const incomingAlias = normName(params.shortName);
    if (incomingAlias && incomingAlias !== existing.primaryName && (existing.aliases || []).indexOf(incomingAlias) < 0) {
      patch.aliases = (existing.aliases || []).concat([incomingAlias]);
    }
    if (Object.keys(patch).length) { patch._updatedAt = now; await database.collection(COLLECTIONS.customers).doc(existing._id).update(patch); }
    return ok('registerCustomer', {
      created: false, alreadyExists: true, alreadyAttributed: !!existing.sale,
      customerId: existing.customerId, currentSale: existing.sale,
      firstRegisterBy: existing.firstRegisterBy, message: existing.sale ? ('已被 ' + existing.sale + ' 认领, 本次不改归属') : '已存在但未归属'
    }, { collection: COLLECTIONS.customers });
  }
  const doc = {
    customerId: 'c_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 8),
    primaryName: name,
    aliases: params.shortName && normName(params.shortName) !== name ? [normName(params.shortName)] : [],
    sale: sale || '',
    saleSource: sale ? 'register_lock' : 'unassigned',
    saleLockedAt: sale ? now : 0,
    firstRegisterAt: now,
    firstRegisterBy: actor,
    cat: normName(params.cat),
    source: normName(params.source),
    channel: normName(params.channel),
    firstQuarter: normName(params.firstQuarter),
    isOld24: !!params.isOld24,
    recordCount: 1,
    legacyIds: [],
    _createdAt: now,
    _updatedAt: now
  };
  const res = await database.collection(COLLECTIONS.customers).add(doc);
  if (sale) {
    await database.collection(COLLECTIONS.attributionLog).add({
      customerId: doc.customerId, primaryName: name, fromSale: '', toSale: sale,
      operator: actor, reason: 'register_lock 首次登记锁定', ts: now, action: 'register'
    });
  }
  return ok('registerCustomer', { created: true, customerId: doc.customerId, sale: doc.sale, docId: res && res.id }, { collection: COLLECTIONS.customers });
}
async function updateAttribution(params, context) {
  params = params || {};
  const database = getDb();
  const newSale = normName(params.sale || params.newSale);
  if (newSale && SALES.indexOf(newSale) < 0) return fail('updateAttribution', 'INVALID_SALE', 'sale not in known list: ' + newSale);
  const actor = getActor(params, context);
  const now = Date.now();
  let target = null;
  if (params.customerId) {
    const res = await database.collection(COLLECTIONS.customers).where({ customerId: String(params.customerId) }).limit(1).get();
    target = res && res.data && res.data[0];
  } else if (params.name || params.primaryName || params.shortName) {
    target = await findCustomerByName(database, params.name || params.primaryName || params.shortName);
  }
  if (!target) return fail('updateAttribution', 'CUSTOMER_NOT_FOUND', 'no customer matched');
  const fromSale = target.sale || '';
  await database.collection(COLLECTIONS.customers).doc(target._id).update({
    sale: newSale, saleSource: 'manual_update', saleLockedAt: target.saleLockedAt || now, _updatedAt: now,
    _lastAttrBy: actor, _lastAttrReason: normName(params.reason) || 'manual_update'
  });
  await database.collection(COLLECTIONS.attributionLog).add({
    customerId: target.customerId, primaryName: target.primaryName, fromSale: fromSale, toSale: newSale,
    operator: actor, reason: normName(params.reason) || 'manual_update', ts: now, action: 'update'
  });
  return ok('updateAttribution', { customerId: target.customerId, primaryName: target.primaryName, fromSale: fromSale, toSale: newSale, operator: actor }, { collection: COLLECTIONS.customers });
}
async function queryCustomers(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  const where = {};
  if (params.sale) where.sale = String(params.sale);
  if (params.q) where.primaryName = new RegExp(String(params.q));
  const limit = safeLimit(params.pageSize, 100, 100);
  const page = Math.max(1, Number(params.page || 1));
  const skip = (page - 1) * limit;
  const cntRes = await database.collection(COLLECTIONS.customers).where(where).count();
  const res = await database.collection(COLLECTIONS.customers).where(where).skip(skip).limit(limit).get();
  const rows = res && res.data ? res.data : [];
  return ok('queryCustomers', { page, pageSize: limit, count: rows.length, total: cntRes && cntRes.total, rows }, { collection: COLLECTIONS.customers });
}
async function getAttributionLog(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  const where = {};
  if (params.customerId) where.customerId = String(params.customerId);
  if (params.primaryName) where.primaryName = String(params.primaryName);
  if (params.shortName) where.shortName = String(params.shortName);
  if (params.operator) where.operator = String(params.operator);
  // R6.3 时间窗
  if (params.since || params.until) {
    const range = {};
    if (params.since) range.$gte = Number(params.since);
    if (params.until) range.$lte = Number(params.until);
    where.ts = range;
  }
  const limit = safeLimit(params.limit, 50, 500);
  const res = await database.collection(COLLECTIONS.attributionLog).where(where).orderBy('ts', 'desc').limit(limit).get();
  const rows = res && res.data ? res.data : [];
  return ok('getAttributionLog', { rows, count: rows.length }, { collection: COLLECTIONS.attributionLog });
}
// R6.3 别名: getAuditLog (语义更通用, 兼容 attribution_log)
async function getAuditLog(params) {
  return getAttributionLog(params);
}
async function customersCount() {
  const database = getDb();
  const res = await database.collection(COLLECTIONS.customers).count();
  return ok('customersCount', { total: res && res.total }, { collection: COLLECTIONS.customers });
}
async function bulkImportCustomers(params) {
  params = params || {};
  const database = getDb();
  const rows = Array.isArray(params.rows) ? params.rows : [];
  const replace = !!params.replace;
  if (!rows.length && !replace) return fail('bulkImportCustomers', 'EMPTY_ROWS', 'rows is empty');
  let removed = 0;
  if (replace && params.replaceConfirm === 'YES') {
    while (true) {
      let list = [];
      try {
        const res = await database.collection(COLLECTIONS.customers).limit(100).get();
        list = (res && res.data) || [];
      } catch (e) { break; }
      if (!list.length) break;
      for (const r of list) { await database.collection(COLLECTIONS.customers).doc(r._id).remove(); removed++; }
      if (removed > 50000) break;
    }
  }
  let added = 0, failed = 0, firstErr = '';
  for (const c of rows) {
    try { await database.collection(COLLECTIONS.customers).add(c); added++; } catch (e) { failed++; if (!firstErr) firstErr = e && e.message ? e.message : String(e); }
  }
  return ok('bulkImportCustomers', { removed, added, failed, requested: rows.length, firstErr }, { collection: COLLECTIONS.customers });
}

// ===== R5.2 (2026-06-25): KPI 快照 不可变 append-only =====
// schema 见 /Users/duziqing/WorkBuddy/2026-06-25-11-11-19/docs/sc_kpi_snapshots_schema_v1.md
function _validateKpiSnapshotPayload(payload) {
  if (!payload || typeof payload !== 'object') return 'payload must be object';
  const required = ['dataDate', 'reportDate', 'q2PassedDays', 'q2RemainDays', 'centerDailyKpi', 'centerQuarterSummary'];
  for (const k of required) {
    if (!(k in payload)) return 'missing field: ' + k;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.dataDate)) return 'invalid dataDate format';
  if (!Array.isArray(payload.centerQuarterSummary)) return 'centerQuarterSummary must be array';
  if (typeof payload.centerDailyKpi !== 'object') return 'centerDailyKpi must be object';
  return null;
}

async function writeKpiSnapshot(params, context) {
  params = params || {};
  const payload = params.payload || params.snapshot;
  const err = _validateKpiSnapshotPayload(payload);
  if (err) return fail('writeKpiSnapshot', 'INVALID_PAYLOAD', err);
  const database = getDb();
  // 0. 集合不存在 → 自动建
  // CloudBase SDK 用 db.createCollection 或 app.callOpenAPI
  let createMsg = '';
  try {
    if (typeof database.createCollection === 'function') {
      await database.createCollection(COLLECTIONS.kpiSnapshots);
      createMsg = 'createCollection ok';
    } else {
      createMsg = 'createCollection method not found';
    }
  } catch (e) {
    createMsg = 'createCollection err: ' + (e && e.message ? e.message : String(e));
  }
  // 1. 查同 dataDate 的最大 version
  let nextVersion = 1;
  try {
    const res = await database.collection(COLLECTIONS.kpiSnapshots)
      .where({ dataDate: payload.dataDate })
      .orderBy('version', 'desc')
      .limit(1)
      .get();
    const rows = (res && res.data) || [];
    if (rows.length && typeof rows[0].version === 'number') {
      nextVersion = rows[0].version + 1;
    }
  } catch (e) { /* 集合首次写入时可能查询失败,忽略 */ }
  // 2. 强制元数据
  const doc = Object.assign({}, payload, {
    snapshotId: 'kpi_' + payload.dataDate + '_v' + nextVersion + '_' + Date.now(),
    version: nextVersion,
    calculatedAt: Date.now(),
    immutable: true,
    writtenBy: getActor(params, context)
  });
  let addRes;
  try {
    addRes = await database.collection(COLLECTIONS.kpiSnapshots).add(doc);
  } catch (e) {
    return fail('writeKpiSnapshot', 'ADD_FAILED', (e && e.message) || String(e), { createMsg });
  }
  return ok('writeKpiSnapshot', {
    snapshotId: doc.snapshotId,
    dataDate: payload.dataDate,
    version: nextVersion,
    _id: addRes && addRes.id,
    createMsg
  }, { collection: COLLECTIONS.kpiSnapshots });
}

// R5.5.2 (2026-06-25): 看板首屏 BFF - 从 sc_kpi_snapshots 最新快照里取出几个核心字段直接返
// 前端 data_adapter.js 走云模式时, 不再加载 data/center_*.js, 直接调本 action
async function getCenterData(params) {
  params = params || {};
  const database = getDb();
  let dataDate = params.dataDate;
  // 默认拿最新快照 (排除 2099 测试 doc)
  if (!dataDate) {
    const _ = database.command;
    const r = await database.collection(COLLECTIONS.kpiSnapshots)
      .where({ dataDate: _.lt('2099-01-01') })
      .orderBy('dataDate', 'desc').limit(1).get();
    const rows = (r && r.data) || [];
    if (!rows.length) return fail('getCenterData', 'NO_SNAPSHOT', 'no snapshot yet');
    dataDate = rows[0].dataDate;
  }
  const r2 = await database.collection(COLLECTIONS.kpiSnapshots)
    .where({ dataDate }).orderBy('version', 'desc').limit(1).get();
  const snap = ((r2 && r2.data) || [])[0];
  if (!snap) return fail('getCenterData', 'NOT_FOUND', 'dataDate=' + dataDate + ' not found');
  // 按 type 切片返回, 避免一次拉太大
  const t = params.type || 'all';
  const out = { dataDate: snap.dataDate, reportDate: snap.reportDate, version: snap.version,
                q2PassedDays: snap.q2PassedDays, q2RemainDays: snap.q2RemainDays };
  if (t === 'daily' || t === 'all') out.centerDailyKpi = snap.centerDailyKpi;
  if (t === 'quarter' || t === 'all') out.centerQuarterSummary = snap.centerQuarterSummary;
  if (t === 'runtime' || t === 'all') out.dashboardRuntime = snap.dashboardRuntime;
  // R5.5.4: top 三件套切片
  if (t === 'topStatus' || t === 'all') out.topStatusData = snap.topStatusData;
  if (t === 'topRising' || t === 'all') out.topRisingData = snap.topRisingData;
  if (t === 'top80' || t === 'all') out.top80Metrics = snap.top80Metrics;
  return ok('getCenterData', out, { collection: COLLECTIONS.kpiSnapshots, type: t });
}

// R5.5.4 (2026-06-25): 看板 Top 三件套独立 BFF, 单独拉某一个时省流量
async function getTopMetricsFromSnapshot(params) {
  params = params || {};
  const t = params.type;  // 'status' | 'rising' | 'top80'
  if (!t) return fail('getTopMetrics', 'MISSING_TYPE', 'type=status|rising|top80');
  const database = getDb();
  const _ = database.command;
  let dataDate = params.dataDate;
  if (!dataDate) {
    const r = await database.collection(COLLECTIONS.kpiSnapshots)
      .where({ dataDate: _.lt('2099-01-01') })
      .orderBy('dataDate', 'desc').limit(1).get();
    const rows = (r && r.data) || [];
    if (!rows.length) return fail('getTopMetrics', 'NO_SNAPSHOT');
    dataDate = rows[0].dataDate;
  }
  const r2 = await database.collection(COLLECTIONS.kpiSnapshots)
    .where({ dataDate }).orderBy('version', 'desc').limit(1).get();
  const snap = ((r2 && r2.data) || [])[0];
  if (!snap) return fail('getTopMetrics', 'NOT_FOUND', 'dataDate=' + dataDate);
  let data;
  if (t === 'status') data = snap.topStatusData || {};
  else if (t === 'rising') data = snap.topRisingData || [];
  else if (t === 'top80') data = snap.top80Metrics || [];
  else return fail('getTopMetrics', 'INVALID_TYPE', 'type must be status|rising|top80');
  return ok('getTopMetrics', { dataDate: snap.dataDate, version: snap.version, type: t, data },
            { collection: COLLECTIONS.kpiSnapshots });
}

// R5.5.1 (2026-06-25): 登记记录分页 API - tuoke_real_records.js 9MB 拆解
// 前端按需拉 (默认拉最近 100 条, 支持 since/sale/name filter)
// R5.5.6 (2026-06-25): 客户投放链路 BFF (替代 customer_link_data.js 4.4MB)
// 文档 schema (压缩存储): 1 个 _id='customer_link_blob' 的 doc, 字段 data={shortName: [...]}, _ts: ms
// 单 doc 上限 16MB, 4.4MB 完全装得下
async function getCustomerLinks(params) {
  params = params || {};
  const database = getDb();
  const res = await database.collection(COLLECTIONS.customerLinks).limit(1).get();
  const rows = (res && res.data) || [];
  if (!rows.length) return ok('getCustomerLinks', { data: {}, _ts: 0 }, { collection: COLLECTIONS.customerLinks, mode: 'empty' });
  const blob = rows[0];
  // 切片返回 (避免大 payload)
  if (params.shortName) {
    const data = blob.data || {};
    const v = data[String(params.shortName)] || null;
    return ok('getCustomerLinks', { shortName: params.shortName, links: v, _ts: blob._ts },
              { collection: COLLECTIONS.customerLinks, mode: 'single' });
  }
  if (params.shortNames && Array.isArray(params.shortNames)) {
    const data = blob.data || {};
    const out = {};
    for (const k of params.shortNames) out[String(k)] = data[String(k)] || null;
    return ok('getCustomerLinks', { data: out, _ts: blob._ts },
              { collection: COLLECTIONS.customerLinks, mode: 'batch', requested: params.shortNames.length });
  }
  // 默认 full
  return ok('getCustomerLinks', { data: blob.data || {}, _ts: blob._ts },
            { collection: COLLECTIONS.customerLinks, mode: 'full', count: Object.keys(blob.data || {}).length });
}

// R5.5.7 (2026-06-25): 登记查重字典 BFF (替代 register_lookup_data.js 4.2MB)
async function getRegisterLookup(params) {
  params = params || {};
  const database = getDb();
  const res = await database.collection(COLLECTIONS.registerLookup).limit(1).get();
  const rows = (res && res.data) || [];
  if (!rows.length) return ok('getRegisterLookup', { mapping:{}, registered:{}, _ts:0 }, { collection: COLLECTIONS.registerLookup, mode:'empty' });
  const blob = rows[0];
  if (params.name) {
    const n = String(params.name);
    return ok('getRegisterLookup', {
      name: n,
      mapping: (blob.mapping || {})[n] || null,
      registered: (blob.registered || {})[n] || null,
      _ts: blob._ts
    }, { collection: COLLECTIONS.registerLookup, mode: 'single' });
  }
  // 默认返全集 (4MB, 看板首屏走灰度时按需)
  return ok('getRegisterLookup', {
    mapping: blob.mapping || {},
    registered: blob.registered || {},
    _ts: blob._ts
  }, { collection: COLLECTIONS.registerLookup, mode: 'full',
       mappingCount: Object.keys(blob.mapping || {}).length,
       registeredCount: Object.keys(blob.registered || {}).length });
}

// R5.5.8 (2026-06-25): 客户诊断指标 BFF (替代 customer_diag_metrics.js 3.3MB)
async function getCustomerDiag(params) {
  params = params || {};
  const database = getDb();
  const res = await database.collection(COLLECTIONS.customerDiag).limit(1).get();
  const rows = (res && res.data) || [];
  if (!rows.length) return ok('getCustomerDiag', { data:{}, _ts:0 }, { collection: COLLECTIONS.customerDiag, mode:'empty' });
  const blob = rows[0];
  if (params.shortName) {
    const v = (blob.data || {})[String(params.shortName)] || null;
    return ok('getCustomerDiag', { shortName: params.shortName, metrics: v, _ts: blob._ts },
              { collection: COLLECTIONS.customerDiag, mode: 'single' });
  }
  return ok('getCustomerDiag', { data: blob.data || {}, _ts: blob._ts },
            { collection: COLLECTIONS.customerDiag, mode: 'full', count: Object.keys(blob.data || {}).length });
}

// R5.5.6-8 通用 blob 上传 action (一次写一个超大 doc, 16MB 内安全)
async function uploadBlobSubCollection(params, context) {
  params = params || {};
  const collKey = params.collection;
  if (!collKey || !COLLECTIONS[collKey]) return fail('uploadBlobSubCollection', 'INVALID_COLLECTION');
  if (!params.blob) return fail('uploadBlobSubCollection', 'MISSING_BLOB');
  const database = getDb();
  // 自动建集合
  try {
    const a = app && app.database ? app.database() : null;
    if (a && a.createCollection) { try { await a.createCollection(COLLECTIONS[collKey]); } catch(_){} }
    else if (database && database.createCollection) { try { await database.createCollection(COLLECTIONS[collKey]); } catch(_){} }
  } catch(_){}
  // 先清空 (单 blob doc 模式)
  try {
    let total = 0;
    while (true) {
      const r = await database.collection(COLLECTIONS[collKey]).limit(100).get();
      const list = (r && r.data) || [];
      if (!list.length) break;
      for (const x of list) {
        try { await database.collection(COLLECTIONS[collKey]).doc(x._id).remove(); total++; }
        catch(_){}
      }
      if (list.length < 100) break;
    }
  } catch(_){}
  // 写新 doc
  const doc = Object.assign({}, params.blob, {
    _ts: Date.now(),
    _writtenBy: getActor(params, context),
    _generator: params.generator || 'upload_subcollections.py'
  });
  const addRes = await database.collection(COLLECTIONS[collKey]).add(doc);
  return ok('uploadBlobSubCollection', { collection: collKey, _id: addRes && addRes.id, blob_keys: Object.keys(params.blob).filter(k=>k!=='_id') },
            { collection: COLLECTIONS[collKey] });
}

/**
 * reportPending — 销售端浏览器自检上报「本机未同步记录」
 * 前端在页面加载（已登录）时调用：统计 localStorage 中尚未 push 到 CloudBase 的记录，
 * 上报 {rtx, pendingCount, pendingNames}。每个 rtx 保留一条最新记录，供管理端大排查。
 * 权限：销售本人（rtx 来自 CloudBase 登录态，可信）。
 */
async function reportPending(params, context) {
  params = params || {};
  const rtx = String(params.rtx || getActor(params, context) || '').trim();
  if (!rtx) return fail('reportPending', 'MISSING_RTX', 'rtx is required');
  if (!SALES.includes(rtx)) return fail('reportPending', 'INVALID_RTX', 'rtx not in SALES list');
  const database = getDb();
  await ensureCollection(COLLECTIONS.syncAudit); // 幂等建表
  const now = Date.now();
  const count = Number(params.pendingCount) || 0;
  const names = Array.isArray(params.pendingNames) ? params.pendingNames.slice(0, 200) : [];
  const doc = {
    rtx,
    pendingCount: count,
    pendingNames: names,
    lastSeen: params.lastSeen || new Date(now).toISOString(),
    clientVersion: String(params.clientVersion || ''),
    serverTime: now,
    _updatedAt: now
  };
  // upsert by rtx
  const res = await database.collection(COLLECTIONS.syncAudit).where({ rtx }).limit(1).get();
  const row = res && res.data && res.data[0];
  if (row && row._id) {
    await database.collection(COLLECTIONS.syncAudit).doc(row._id).update(doc);
    return ok('reportPending', { rtx, pendingCount: count, updated: true, _id: row._id });
  }
  const addRes = await database.collection(COLLECTIONS.syncAudit).add(doc);
  return ok('reportPending', { rtx, pendingCount: count, created: true, _id: addRes && addRes.id });
}

/**
 * listSyncAudit — 管理端大排查：返回每个销售的最近一次自检上报
 * 支持 params.withPendingOnly=true 只返回仍有遗留记录的销售。
 */
async function listSyncAudit(params, context) {
  params = params || {};
  const database = getDb();
  await ensureCollection(COLLECTIONS.syncAudit); // 幂等建表
  const res = await database.collection(COLLECTIONS.syncAudit).limit(1000).get();
  const rows = (res && res.data) || [];
  // 按 rtx 取最新一条
  const latest = {};
  for (const r of rows) {
    if (!latest[r.rtx] || (r.serverTime || 0) > (latest[r.rtx].serverTime || 0)) latest[r.rtx] = r;
  }
  let list = Object.values(latest);
  if (params.withPendingOnly) list = list.filter(r => (r.pendingCount || 0) > 0);
  list.sort((a, b) => (b.serverTime || 0) - (a.serverTime || 0));
  const withPending = list.filter(r => (r.pendingCount || 0) > 0);
  return ok('listSyncAudit', {
    totalReported: list.length,
    withPending: withPending.length,
    clean: list.length - withPending.length,
    reports: list
  });
}

// 幂等建表（供首次部署后调用一次）
async function ensureSyncAuditCollection(params, context) {
  const created = await ensureCollection(COLLECTIONS.syncAudit);
  // 验证可读
  let readable = false;
  try {
    const res = await getDb().collection(COLLECTIONS.syncAudit).limit(1).get();
    readable = !!(res && res.data);
  } catch (e) { /* ignore */ }
  return ok('ensureSyncAuditCollection', { collection: COLLECTIONS.syncAudit, created: !!created, readable });
}

/* ============ 2026-07-17h 销售实时登记（免登录直写单一可信源） ============ */
// 设计：前端登记即 callFunction('saveUserRecord')，云函数用服务端密钥直写 tuoke_user_records，
// 不依赖销售登录态。Display = 静态种子(__TUOKE_REAL_RECORDS__) + 本集合(实时) 合并。
// 该集合与官方底表 tuoke_records(legacy) 解耦：legacy 由 AI 维护的历史种子，本集合是销售 live 登记。
async function ensureUserRecordsCollection() {
  return await ensureCollection(COLLECTIONS.userRecords);
}
async function saveUserRecord(params, context) {
  params = params || {};
  const record = Object.assign({}, params.record || params.payload || params);
  const rawName = record.name || record.shortName || params.name || params.shortName;
  if (!rawName) return fail('saveUserRecord', 'MISSING_NAME', 'name/shortName required');
  const name = normName(rawName);
  const sale = normName(record.sale || params.sale || '');
  const actor = getActor(params, context) || sale || 'unknown';
  const now = Date.now();
  const id = (record.id != null) ? String(record.id) : (now + '_' + Math.random().toString(36).slice(2, 8));
  const rec = {
    id: id,
    name: name,
    shortName: normName(record.shortName || record.name || params.shortName || params.name) || name,
    sale: sale,
    _rtx: sale || actor,
    _recorded_by: sale || actor,
    cat: normName(record.cat || params.cat || ''),
    source: normName(record.source || params.source || 'sales_register'),
    channel: normName(record.channel || params.channel || ''),
    firstQuarter: normName(record.firstQuarter || params.firstQuarter || ''),
    deliverySide: normName(record.deliverySide || params.deliverySide || ''),
    date: normName(record.date || params.date) || new Date(now).toISOString().slice(0, 10),
    link: normName(record.link || params.link || ''),
    brand: normName(record.brand || params.brand || ''),
    // 2026-10-13 产业带登记强制字段：销售自填的「产业带类目(细项)」+「规范化省市(省-市)」
    //   前端 kanban_embed.html 在 source='26年4月后产业带拓客' 时强制填写，此前云函数字段白名单会丢弃 → 补上
    beltCat: normName(record.beltCat || params.beltCat || ''),
    beltLoc: normName(record.beltLoc || params.beltLoc || ''),
    zone: normName(record.zone || params.zone || ''),
    agent: normName(record.agent || record.resource || params.agent || params.resource || ''),
    isRising: !!(record.isRising),
    isTarget: !!(record.isTarget),
    isNew: !!(record.isNew),
    isLaoke: !!(record.isLaoke),
    evidenceImages: Array.isArray(record.evidenceImages) ? record.evidenceImages : [],
    // 2026-10-23 直传云存储：图只落存储，文档里只留 fileID（约 60B），供日后续期临时链接
    evidenceFileIds: Array.isArray(record.evidenceFileIds) ? record.evidenceFileIds : [],
    // 2026-10-23 登记入口埋点：modal=弹窗逐条登记(强制截图) / batch=批量粘贴 / api=接口导入 / unknown
    // 用途：每天对账「走弹窗的登记数」与「截图数」是否一一对应，缺图时能立刻定位是哪条路径进来的
    entry: normName(record.entry || params.entry || '') || 'unknown',
    // 🔴 2026-12-14 子青拍板「补上这个功能 而且在看板上生效」· 断点 A 根治
    //   前端 submitRecord(kanban_embed.html:5184-5188) 改归属时写 rec.saleHistory / rec.saleEffectiveAt,
    //   旧白名单把两者丢掉 → attribution.py 的 L1 handover 永不命中 → 销售改归属从不生效。
    //   saleHistory 格式(前端 recordSaleChange): {who, when, before, after}
    saleHistory: Array.isArray(record.saleHistory || params.saleHistory)
      ? (record.saleHistory || params.saleHistory).filter(h => h && typeof h === 'object')
      : [],
    ...((Number(record.saleEffectiveAt || params.saleEffectiveAt) > 0)
      ? { saleEffectiveAt: Number(record.saleEffectiveAt || params.saleEffectiveAt) } : {}),
    _clientVersion: String(params.clientVersion || record.clientVersion || ''),
    _createdAt: now,
    _updatedAt: now
  };
  const database = getDb();
  await ensureUserRecordsCollection();
  // 去重：同 id 更新，否则新增
  let updated = false;
  let fromSale = '';  // 🔴 2026-12-14：归属日志带原销售，才能区分「改归属」与「改其它字段」
  try {
    const res = await database.collection(COLLECTIONS.userRecords).where({ id: String(rec.id) }).limit(1).get();
    const row = res && res.data && res.data[0];
    if (row) fromSale = normName(row.sale || '');
    if (row && row._id) {
      // 🔴 2026-10-23 P0 防清空兜底（事故复盘：selfHealLocalOnly 用 localStorage 剥离版批量回写，
      //    把云端 33 张已回补的建联截图覆盖成空数组；10-21 00:13 发生过同类事故）
      //    规则：本次写入「无图」而云端「已有图」→ 保留云端原图，绝不用空数组覆盖。
      //    正常登记/编辑路径带图上传不受影响（incomingImgs.length > 0 时照常写入）。
      const incomingImgs = Array.isArray(rec.evidenceImages) ? rec.evidenceImages : [];
      const existImgs = Array.isArray(row.evidenceImages) ? row.evidenceImages : [];
      if (!incomingImgs.length && existImgs.length) {
        rec.evidenceImages = existImgs;
        rec.evidenceCount = existImgs.length;
        console.warn('[saveUserRecord] 空图写入被拦截，保留云端原图', JSON.stringify({ id: rec.id, kept: existImgs.length }));
      }
      // _createdAt 是文档创建时间，update 时不应被覆盖（原实现每次回写都重置，导致无法判断真实登记入库时间）
      if (row._createdAt) rec._createdAt = row._createdAt;
      // 入口埋点同理：后续回写若没带 entry，保留首次记录的入口，避免把 modal 洗成 unknown
      if (rec.entry === 'unknown' && row.entry) rec.entry = row.entry;
      // 🔴 2026-12-14 断点 A：归属交接留痕只 append 不覆盖，防止后续编辑把 history 洗成空数组
      const incomingHist = Array.isArray(rec.saleHistory) ? rec.saleHistory : [];
      const existHist = Array.isArray(row.saleHistory) ? row.saleHistory : [];
      if (!incomingHist.length && existHist.length) {
        rec.saleHistory = existHist;
      } else if (incomingHist.length && existHist.length) {
        const seen = {}, merged = [];
        existHist.concat(incomingHist).forEach(function (h) {
          const k = [h && h.who, h && h.when, h && h.before, h && h.after].join('|');
          if (!seen[k]) { seen[k] = 1; merged.push(h); }
        });
        rec.saleHistory = merged;
      }
      if (!rec.saleEffectiveAt && row.saleEffectiveAt) rec.saleEffectiveAt = row.saleEffectiveAt;
      await database.collection(COLLECTIONS.userRecords).doc(row._id).update(rec);
      updated = true;
    }
  } catch (e) {
    // 2026-10-10：不再静默吞异常（旧实现掩盖了查询/更新失败，导致难定位与重复插入）
    console.error('[saveUserRecord] 查询或更新已有记录失败', e && e.message, JSON.stringify({ id: rec.id }));
  }
  let docId = '';
  if (!updated) {
    const addRes = await database.collection(COLLECTIONS.userRecords).add(rec);
    docId = (addRes && addRes.id) || '';
  }
  // 2026-10-10 根治「假成功」：没有任何写入凭证就必须报错，不能返回 ok:true
  //   旧逻辑 add 失败/静默异常时 docId='' 仍返回成功 → 前端弹「✅ 已入云端」但云端实际无记录
  if (!updated && !docId) {
    console.error('[saveUserRecord] 写入无凭证(可能未成功)', JSON.stringify({ id: rec.id, name: name, sale: sale }));
    return fail('saveUserRecord', 'WRITE_NO_DOCID', '写入未返回 docId，登记可能未成功，请重试');
  }
  // 归属留痕
  if (sale) {
    try {
      await database.collection(COLLECTIONS.attributionLog).add({
        customerId: '', primaryName: name, fromSale: fromSale, toSale: sale,
        operator: actor, reason: 'saveUserRecord', ts: now, action: 'saveUserRecord', source: COLLECTIONS.userRecords
      });
    } catch (_) { /* 不阻断 */ }
  }
  return ok('saveUserRecord', { updated: updated, id: rec.id, docId: docId, name: name, sale: sale });
}
async function saveUserRecordsBatch(params, context) {
  params = params || {};
  const records = Array.isArray(params.records) ? params.records : (Array.isArray(params) ? params : []);
  let okN = 0, failN = 0;
  for (const r of records) {
    try {
      const res = await saveUserRecord({ record: r, clientVersion: params.clientVersion }, context);
      if (res && res.ok) okN++; else failN++;
    } catch (_) { failN++; }
  }
  return ok('saveUserRecordsBatch', { requested: records.length, ok: okN, failed: failN });
}
// 2026-10-21 建联截图回补（P0 数据恢复）：只合并 evidenceImages，绝不覆盖其他业务字段。
// 背景：2026-10-19 为修「销售看不到自己登记」把 listUserRecords 改成剥离 evidenceImages（只回 evidenceCount），
//   随后 2026-10-21 00:13 的一次全量批量回写，用剥离版数据把云端原图覆盖成了空数组
//   → 26Q4 344 条登记只剩 1 张截图。本机 localStorage 可能仍保有原图，故提供本接口做「只增不删」的合并回补。
// 安全约束：
//   ① 只 update evidenceImages / evidenceCount / _updatedAt 三个字段（CloudBase update 是部分更新，其余字段不动）
//   ② 已有图片一律保留，按字符串去重后追加，任何情况下不写入空数组
//   ③ 只接受 data:image/ 开头的 dataURL，防脏数据
/* ============ 2026-10-26 L3 服务端兜底：建联截图内容指纹 ============
   背景（10-23 事故）：前端 fallback 队列 bug 把 11 张图铺给了 24 条记录，
   8 个不同客户挂着同一张群聊截图 —— 建联证据被污染且无法找回（污染前本就无图）。
   结论：前端补传逻辑已被证明会出错，同类 bug 还会换形态再出现。
   必须把「同一张图不能属于多个客户」这条规则下沉到服务端，
   不再依赖前端正确性 —— 前端再写错，云端也能兜住。

   三条规则：
     ① 指纹：dataURL 取 base64 正文 md5；http(s) 直链取「去查询参数后的路径」md5
        （临时签名每次都变，必须剥掉，否则同一张图会算出不同指纹）
     ② 一图多用拦截：指纹已绑定到【其他记录】→ 标记 DUPLICATE_ACROSS_RECORDS
     ③ 最小尺寸：短边 < 300px 或 面积 < 15 万像素 → 标记 TOO_SMALL

   ⚠ 容错原则：索引集合不可用时【放行】，兜底逻辑绝不能反过来阻断业务登记。

   🔴 模式开关（2026-10-26 子青拍板：先宽松跑 1~2 周，观察命中率后再决定是否转严格）：
      EVIDENCE_GUARD_STRICT = false → 只记录 rejected 供审计，**照常放行**（零误伤）
      EVIDENCE_GUARD_STRICT = true  → 真正拒绝写入（彻底堵死污染）
      为什么要先宽松：8 张重复图的内容是「ADQ 直客对接(7)」群聊截图，
      若销售确在同一群里对接多个客户，同图是【合法】的 —— 直接拒绝会把正常登记卡死。
      转严格前先看 rejected 里 DUPLICATE 的真实命中量与集中度。
*/
const EVIDENCE_GUARD_STRICT = false;
async function _ensureEvidenceFingerprintsCollection() {
  try { await ensureCollection(COLLECTIONS.evidenceFingerprints); } catch (e) {}
}

function _fpOfImage(x) {
  if (typeof x !== 'string' || !x) return '';
  try {
    if (x.indexOf('data:image/') === 0) {
      const b64 = (x.split(',')[1] || '').trim();
      if (!b64) return '';
      return crypto.createHash('md5').update(b64).digest('hex');
    }
    if (x.indexOf('http://') === 0 || x.indexOf('https://') === 0) {
      return crypto.createHash('md5').update(x.split('?')[0]).digest('hex');
    }
    if (x.indexOf('cloud://') === 0) {
      return crypto.createHash('md5').update(x).digest('hex');
    }
  } catch (e) {}
  return '';
}

function _sizeOfImage(x) {
  if (typeof x !== 'string' || x.indexOf('data:image/') !== 0) return null;
  try {
    const buf = Buffer.from((x.split(',')[1] || ''), 'base64');
    if (buf.length < 32) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0xFF && buf[1] === 0xD8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xFF) { i++; continue; }
        const m = buf[i + 1];
        if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
        if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
  } catch (e) {}
  return null;
}

async function guardEvidenceImages(database, recordId, imgs, exist) {
  const allow = [], rejected = [];
  const existFps = new Set((exist || []).map(_fpOfImage).filter(Boolean));
  const seenInBatch = new Set();
  const rows = [];
  for (const x of imgs) {
    const fp = _fpOfImage(x);
    if (!fp) { rejected.push({ fp: '', reason: 'UNFINGERPRINTABLE' }); continue; }
    if (existFps.has(fp) || seenInBatch.has(fp)) continue;
    const sz = _sizeOfImage(x);
    if (sz && (Math.min(sz.w, sz.h) < 300 || sz.w * sz.h < 150000)) {
      rejected.push({ fp: fp, reason: 'TOO_SMALL', size: sz.w + 'x' + sz.h,
                      mode: EVIDENCE_GUARD_STRICT ? 'BLOCKED' : 'WARN_ONLY' });
      if (EVIDENCE_GUARD_STRICT) continue;   // 宽松模式：照常放行，只标记
    }
    rows.push({ img: x, fp: fp });
    seenInBatch.add(fp);
  }
  if (!rows.length) return { allow: allow, rejected: rejected };

  try {
    await _ensureEvidenceFingerprintsCollection();
    const fps = rows.map(function (r) { return r.fp; });
    const res = await database.collection(COLLECTIONS.evidenceFingerprints)
      .where({ fp: database.command.in(fps) }).limit(200).get();
    const bound = {};
    ((res && res.data) || []).forEach(function (d) { bound[d.fp] = d.recordId; });
    for (const r of rows) {
      const b = bound[r.fp];
      if (b && String(b) !== String(recordId)) {
        rejected.push({ fp: r.fp, reason: 'DUPLICATE_ACROSS_RECORDS', boundTo: String(b),
                        mode: EVIDENCE_GUARD_STRICT ? 'BLOCKED' : 'WARN_ONLY' });
        if (EVIDENCE_GUARD_STRICT) continue;   // 宽松模式：只记录，照常放行
      }
      allow.push(r.img);
      if (!b) {
        try {
          await database.collection(COLLECTIONS.evidenceFingerprints).add({
            data: { fp: r.fp, recordId: String(recordId), ts: Date.now() }
          });
        } catch (e) {}
      }
    }
  } catch (e) {
    console.warn('[guardEvidenceImages] 指纹索引不可用，已放行（兜底不阻断业务）', e && e.message);
    return { allow: rows.map(function (r) { return r.img; }), rejected: rejected };
  }
  return { allow: allow, rejected: rejected };
}

async function mergeEvidenceImages(params, context) {
  params = params || {};
  const database = getDb();
  await ensureUserRecordsCollection();
  const items = Array.isArray(params.items) ? params.items : [];
  if (!items.length) return fail('mergeEvidenceImages', 'EMPTY_ITEMS', 'items is required');
  let merged = 0, skipped = 0, notFound = 0;
  const errs = [];
  const rejectedList = [];   // 2026-10-26 L3：被服务端拦截的截图明细
  for (const it of items) {
    const id = (it && it.id != null) ? String(it.id) : '';
    const rawImgs = (it && Array.isArray(it.evidenceImages)) ? it.evidenceImages : [];
    // 2026-10-23：兼容三种形态 —— 旧 dataURL、云存储 fileID(cloud://)、临时直链(https)
    const clean = rawImgs.filter(function (x) {
      if (typeof x !== 'string' || !x) return false;
      return x.indexOf('data:image/') === 0 || x.indexOf('cloud://') === 0
        || x.indexOf('https://') === 0 || x.indexOf('http://') === 0;
    });
    if (!id || !clean.length) { skipped++; continue; }
    try {
      const res = await database.collection(COLLECTIONS.userRecords).where({ id: id }).limit(1).get();
      const row = res && res.data && res.data[0];
      if (!row || !row._id) { notFound++; continue; }
      const exist = Array.isArray(row.evidenceImages) ? row.evidenceImages : [];
      const seen = new Set(exist);
      const cand = clean.filter(function (x) { return !seen.has(x); });
      if (!cand.length) { skipped++; continue; }
      // 2026-10-26 L3 服务端兜底：一图多用拦截 + 截屏碎片拒收
      const g = await guardEvidenceImages(database, id, cand, exist);
      if (g.rejected && g.rejected.length) {
        rejectedList.push({ id: id, items: g.rejected.slice(0, 5) });
        console.warn('[mergeEvidenceImages] 截图被服务端拦截',
          JSON.stringify({ id: id, n: g.rejected.length, reasons: g.rejected.map(function (r) { return r.reason; }) }));
      }
      const add = (g.allow || []).filter(function (x) { return !seen.has(x); });
      if (!add.length) { skipped++; continue; }
      await database.collection(COLLECTIONS.userRecords).doc(row._id).update({
        evidenceImages: exist.concat(add),
        evidenceCount: exist.length + add.length,
        _updatedAt: Date.now()
      });
      merged++;
    } catch (e) {
      errs.push(id + ':' + ((e && e.message) || 'unknown'));
    }
  }
  return ok('mergeEvidenceImages',
    { requested: items.length, merged: merged, skipped: skipped, notFound: notFound,
      rejected: rejectedList,   // 2026-10-26 L3：一图多用 / 尺寸过小 被拦截的明细
      errors: errs.slice(0, 5) },
    { collection: COLLECTIONS.userRecords, actor: getActor(params, context) });
}

/* ============ 2026-10-23 建联截图「直传云存储」（P0 架构改造） ============
   背景：原方案把 base64 直接塞进 tuoke_user_records 文档 + 存 localStorage，
   ① 单文档膨胀、listUserRecords 被迫剥离图片（6MB 响应体上限）
   ② localStorage 只有 5MB，每人 100+ 条登记根本存不下 → 图丢
   ③ 剥离版回写会把云端原图覆盖成空数组（10-21 / 10-23 两次事故）
   新方案：图只落云存储，文档里只存 fileID（约 60 字节），彻底绕开上面三个问题。
   兼容：旧数据仍是 data:image/... base64，读取侧必须两种都能渲染，不能一刀切。 */
async function uploadEvidenceImage(params, context) {
  params = params || {};
  if (!cloudbase) return fail('uploadEvidenceImage', 'SDK_NOT_AVAILABLE', '@cloudbase/node-sdk missing');
  if (!app) app = cloudbase.init({ env: ENV_ID });
  const raw = String(params.dataUrl || params.base64 || '');
  const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/.exec(raw);
  if (!m) return fail('uploadEvidenceImage', 'BAD_DATAURL', '需要 data:image/xxx;base64 格式');
  const ext = String(m[1] || '').toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return fail('uploadEvidenceImage', 'EMPTY_IMAGE', '图片内容为空');
  if (buf.length > 8 * 1024 * 1024) return fail('uploadEvidenceImage', 'TOO_LARGE', '单张不能超过 8MB');
  // 2026-12-01 修复：前端取不到 rtx 时不要直接落 unknown，先用 getActor 兜底
  const sale = normName(params.sale || getActor(params, context)) || 'unknown';
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const cloudPath = 'evidence/' + sale + '/' + day + '_' + Date.now()
    + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext;
  let up = null;
  try {
    up = await app.uploadFile({ cloudPath: cloudPath, fileContent: buf });
  } catch (e) {
    return fail('uploadEvidenceImage', 'UPLOAD_FAILED', (e && e.message) || 'upload failed');
  }
  const fileID = (up && up.fileID) || '';
  if (!fileID) return fail('uploadEvidenceImage', 'NO_FILEID', '上传未返回 fileID');
  // 换一个长期临时链接，前端可直接 <img src>；拿不到也不影响，前端可再换
  let tempUrl = '';
  try {
    const t = await app.getTempFileURL({ fileList: [{ fileID: fileID, maxAge: 365 * 24 * 3600 }] });
    const it = t && t.fileList && t.fileList[0];
    if (it && it.tempFileURL) tempUrl = it.tempFileURL;
  } catch (_) { /* 不阻断 */ }
  return ok('uploadEvidenceImage',
    { fileID: fileID, tempUrl: tempUrl, cloudPath: cloudPath, bytes: buf.length },
    { collection: 'cloud-storage', actor: getActor(params, context) });
}

/* 2026-10-23 临时链接续期：云存储里的文件本身永久，但 tempUrl 默认 1 年到期。
   本接口按 evidenceFileIds 重新换取长期 tempUrl 并回写，保证截图「永久可读」。
   安全：只改 evidenceImages 中的远程直链部分，内联 dataURL 原样保留；绝不删图。 */
async function refreshEvidenceUrls(params, context) {
  params = params || {};
  if (!cloudbase) return fail('refreshEvidenceUrls', 'SDK_NOT_AVAILABLE', '@cloudbase/node-sdk missing');
  if (!app) app = cloudbase.init({ env: ENV_ID });
  const database = getDb();
  await ensureUserRecordsCollection();
  let q = database.collection(COLLECTIONS.userRecords).where({ evidenceFileIds: database.command.exists(true) });
  const onlyIds = Array.isArray(params.ids) ? params.ids.map(String) : [];
  if (onlyIds.length) q = database.collection(COLLECTIONS.userRecords).where({ id: database.command.in(onlyIds) });
  const limit = Math.min(Number(params.limit) || 200, 1000);
  const skip = Math.max(Number(params.skip) || 0, 0);
  const res = skip ? await q.skip(skip).limit(limit).get() : await q.limit(limit).get();
  const rows = (res && res.data) || [];
  let updated = 0, skipped = 0, failed = 0;
  const errs = [];
  const doneIds = [];   // 2026-10-23 审计用：记录本次真正续期的客户 id，便于事后核对
  for (const row of rows) {
    const fids = Array.isArray(row.evidenceFileIds) ? row.evidenceFileIds.filter(function (x) { return typeof x === 'string' && x.indexOf('cloud://') === 0; }) : [];
    if (!fids.length) { skipped++; continue; }
    try {
      const t = await app.getTempFileURL({ fileList: fids.map(function (fileID) { return { fileID: fileID, maxAge: 365 * 24 * 3600 }; }) });
      const list = (t && t.fileList) || [];
      const map = {};
      list.forEach(function (it) { if (it && it.fileID && it.tempFileURL) map[it.fileID] = it.tempFileURL; });
      const fresh = fids.map(function (f) { return map[f] || ''; }).filter(Boolean);
      if (!fresh.length) { skipped++; continue; }
      // 保留内联 dataURL，远程部分整体替换为新链接
      const oldImgs = Array.isArray(row.evidenceImages) ? row.evidenceImages : [];
      const inline = oldImgs.filter(function (x) { return typeof x === 'string' && x.indexOf('data:image/') === 0; });
      const merged = inline.concat(fresh);
      await database.collection(COLLECTIONS.userRecords).doc(row._id).update({
        evidenceImages: merged, evidenceCount: merged.length, _updatedAt: Date.now()
      });
      updated++;
      if (doneIds.length < 50) doneIds.push(String(row.id));
    } catch (e) {
      failed++;
      if (errs.length < 5) errs.push(String(row.id) + ':' + ((e && e.message) || 'unknown'));
    }
  }
  return ok('refreshEvidenceUrls',
    { scanned: rows.length, updated: updated, skipped: skipped, failed: failed, errors: errs, updatedIds: doneIds },
    { collection: COLLECTIONS.userRecords, actor: getActor(params, context) });
}

// 2026-10-23 建联截图防清空「探针」：供一键自检脚本查询某条记录的真实图数（不走剥离逻辑）。
async function evidenceProbe(params) {
  params = params || {};
  const id = (params.id != null) ? String(params.id) : '';
  if (!id) return fail('evidenceProbe', 'MISSING_ID', 'id required');
  const database = getDb();
  await ensureUserRecordsCollection();
  const res = await database.collection(COLLECTIONS.userRecords).where({ id: id }).limit(1).get();
  const row = res && res.data && res.data[0];
  const imgs = (row && Array.isArray(row.evidenceImages)) ? row.evidenceImages : [];
  return ok('evidenceProbe', {
    id: id,
    found: !!(row && row._id),
    images: imgs.length,
    evidenceCount: (row && row.evidenceCount) || 0,
    firstHead: imgs.length ? String(imgs[0]).slice(0, 30) : ''
  });
}

async function listUserRecords(params) {
  params = params || {};
  const database = getDb();
  await ensureUserRecordsCollection();
  const _ = database.command;
  const where = {};
  if (params.sale) where.sale = String(params.sale);
  if (params.since) where._updatedAt = _.gte(Number(params.since));
  // R37 (2026-08-09): 上限 1000 → 3000. 云端一次批量补录 kaikai/Jonzhu 300+ 条,
  // 加上其他销售当天登记, 1000 完全不够, 前端能拉但看不到本人 08-09 记录
  // 🔴 2026-10-19 二次放宽：剥离 evidenceImages 后单条实测 613 字节，
  //   6000 条 ≈ 3.7MB，仍在 CloudBase 6MB 响应上限内（62%），
  //   足以一次覆盖云端全量（当时 5,643 条），彻底消除「翻页不全 → 漏拉 → 显示未登记」。
  // 🔴 2026-11-04 三次放宽（子青拍板）：6000 → 8000。
  //   云端真实 6,012 条（11-04 分页实测），6000 上限已触顶、最旧 12 条被截断，
  //   会让每日全量对账出现「有图数看起来变少」的假告警。
  //   体积实测（11-04，剥离后）：单条均 716 字节，6000 条 = 4.10MB / 3.44M 字符；
  //   8000 条 ≈ 5.46MB（6MB 上限的 91%）/ 4.59M 字符。
  //   ⚠️ 下方 4.5M 字符体积熔断保持不动，它是逼近 6MB 时的安全护栏：
  //   数据涨到约 7800 条会提前停止翻页并置 truncated=true，这是保护，不是 bug。
  //   前端 pullCloudOnBoot 仍传 6000（避免整包 406 复发），只有 tcb CLI 侧全量统计传 8000。
  const limit = safeLimit(params.limit, 500, 8000);
  // 🔴 2026-10-19：CloudBase 单次 get() 硬上限 1000 条，而云端已 5600+ 条，
  //   旧实现 limit=3000 实际只回 1000 条 → 稍早的登记永远拉不回来（同样表现为「看不到」）。
  //   改为按 _updatedAt 游标翻页，直到凑满 limit 或无更多数据。
  //   （剥离 evidenceImages 后单条 0.57KB，3000 条仅 1.7MB，远低于 6MB 上限）
  // 🔴 2026-10-19 P0 根治：列表接口必须剥离 evidenceImages（base64 建联截图）。
  //   实测单条均 5.6KB → 前端 pullCloudOnBoot 的 limit=3000 约 17.4MB，远超 CloudBase
  //   HTTP 响应 6MB 上限 → 云函数返回 406 → 前端 `if (!cloudList.length) return` 静默吞错
  //   → 销售刷新后看不到自己刚提交的登记 → 反复提交 → 云端产生同一客户多条重复记录
  //   （2026-10-19「嘉兴羽畅服饰有限公司」被 Jonzhu 连提 5 次）。
  //   修法：列表只回 evidenceCount；建联截图按需走 getCustomerDetail 单独取。
  // 🔴 注意：必须在翻页循环「内」就剥离，否则体积熔断量到的是含图裸记录
  //   （1000 条即 5.6MB，会误判超限直接截断 —— 2026-10-19 实测踩坑）。
  const strip = function (r) {
    if (!r || typeof r !== 'object') return r;
    var imgs = Array.isArray(r.evidenceImages) ? r.evidenceImages : [];
    var o = Object.assign({}, r);
    delete o.evidenceImages;
    o.evidenceCount = imgs.length;
    return o;
  };
  const rows = [];
  let lastTs = null;
  let truncated = false;
  while (rows.length < limit) {
    const size = Math.min(1000, limit - rows.length);
    const w = Object.assign({}, where);
    if (lastTs != null) {
      w._updatedAt = (params.since && _.gte) ? _.gte(Number(params.since)).lt(lastTs) : _.lt(lastTs);
    }
    const res = await database.collection(COLLECTIONS.userRecords).where(w).orderBy('_updatedAt', 'desc').limit(size).get();
    const batch = (res && res.data) || [];
    if (!batch.length) break;
    const rawLast = batch[batch.length - 1]._updatedAt;
    for (const b of batch) rows.push(strip(b));
    lastTs = rawLast;
    // 🔴 体积熔断：逼近 6MB 响应上限时主动停止翻页，避免整包 406（宁可少回，不可全丢）
    try {
      if (JSON.stringify(rows).length > 4.5 * 1024 * 1024) { truncated = true; break; }
    } catch (_e) { truncated = true; break; }
    if (batch.length < size) break;
  }
  const light = rows;
  return ok('listUserRecords',
    { count: light.length, records: light, truncated: truncated },
    { collection: COLLECTIONS.userRecords, strippedImages: true, limit: limit });
}
// R34 (2026-08-07): 匿名会话读redspot_progress 集合会被行级安全拦截 (每次徽章卡 "☁️ 同步中")
// 用云函数 admin 凭证读,绕过行级安全, 所有销售的 done 状态互相可见
async function listRedspotProgress(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  const where = {};
  if (params.dateKey) where.dateKey = String(params.dateKey);
  if (params.taskKeyPrefix) where.taskKey = database.RegExp({ regexp: '^' + escapeRegExp(String(params.taskKeyPrefix)), options: 'i' });
  const limit = safeLimit(params.limit, 1000, 2000);
  const res = await database.collection(COLLECTIONS.progress).where(where).orderBy('ts', 'desc').limit(limit).get();
  const rows = (res && res.data) || [];
  return ok('listRedspotProgress', { count: rows.length, records: rows }, { collection: COLLECTIONS.progress, dateKey: params.dateKey || null });
}
function escapeRegExp(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// R14 (2026-07-29): 死规矩 -8 修复 · tuoke_user_records 分页全量导出
// 与 exportAllRecords 完全对齐 (按 _id asc 游标翻页, 1000/页)
// 用途: agent 端 daily_run 合并 tuoke_records ∪ tuoke_user_records → tuoke_real_records.js
async function exportAllUserRecords(params) {
  params = params || {};
  const database = getDb();
  await ensureUserRecordsCollection();
  const _ = database.command;
  // 🔴 2026-10-19：原上限 1000 —— 实测本集合 1000 条含建联截图约 5.6MB，已占 CloudBase
  //   6MB 上限的 93%，再涨一点就 406 → rebuild 拉不全云端（「CloudBase 导出永不完整」的真因）。
  //   压到 500（约 2.8MB，安全区）；调用方传 1000 同样被压，多翻几页即可。
  const pageSize = Math.min(Math.max(1, Number(params.pageSize) || 500), 500);
  const cursor = params.cursor;
  const q = database.collection(COLLECTIONS.userRecords);
  const query = cursor ? q.where({ _id: _.gt(String(cursor)) }) : q;
  const res = await query.orderBy('_id', 'asc').limit(pageSize).get();
  const rows = (res && res.data) || [];
  const lastId = rows.length ? rows[rows.length - 1]._id : null;
  return ok('exportAllUserRecords', {
    rows: rows,
    count: rows.length,
    hasMore: rows.length === pageSize,
    nextCursor: lastId
  }, { collection: COLLECTIONS.userRecords });
}
// 删除单条销售登记（按 id 或 _id）。用于清理测试数据/纠错。
async function deleteUserRecord(params, context) {
  params = params || {};
  const database = getDb();
  const key = params.id != null ? String(params.id) : (params._id ? String(params._id) : '');
  if (!key) return fail('deleteUserRecord', 'MISSING_ID', 'id or _id required');
  let removed = 0;
  try {
    const res = await database.collection(COLLECTIONS.userRecords).where({ id: key }).limit(1).get();
    const row = res && res.data && res.data[0];
    if (row && row._id) {
      await database.collection(COLLECTIONS.userRecords).doc(row._id).remove();
      removed = 1;
    }
  } catch (e) {
    // 2026-10-10：不再静默吞异常（旧实现掩盖了查询/更新失败，导致难定位与重复插入）
    console.error('[saveUserRecord] 查询或更新已有记录失败', e && e.message, JSON.stringify({ id: rec.id }));
  }
  if (!removed && params._id) {
    try { await database.collection(COLLECTIONS.userRecords).doc(String(params._id)).remove(); removed = 1; } catch (_) {}
  }
  return ok('deleteUserRecord', { removed: removed, id: key });
}


async function getRegisterRecords(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  const where = {};
  if (params.sale) where.sale = String(params.sale);
  if (params.name) where.name = String(params.name);
  if (params.shortName) where.shortName = String(params.shortName);
  if (params.since || params.until) {
    const range = {};
    if (params.since) range.$gte = String(params.since);  // date 字符串比较 YYYY-MM-DD
    if (params.until) range.$lte = String(params.until);
    where.date = range;
  }
  const limit = safeLimit(params.limit, 100, 500);
  const skip = Math.max(0, Number(params.offset) || 0);
  const orderField = params.orderBy === 'date' ? 'date' : '_updatedAt';
  const orderDir = params.orderDir === 'asc' ? 'asc' : 'desc';
  const res = await database.collection(COLLECTIONS.legacyRecords)
    .where(where).orderBy(orderField, orderDir).skip(skip).limit(limit).get();
  const rows = (res && res.data) || [];
  // 可选 total (耗时, 仅当 params.withTotal=true 才查)
  let total = null;
  if (params.withTotal) {
    try {
      const c = await database.collection(COLLECTIONS.legacyRecords).where(where).count();
      total = c && c.total;
    } catch (_) {}
  }
  return ok('getRegisterRecords', { rows, count: rows.length, offset: skip, limit, total },
            { collection: COLLECTIONS.legacyRecords });
}

async function getKpiSnapshot(params) {
  params = params || {};
  if (!params.dataDate) return fail('getKpiSnapshot', 'MISSING_DATA_DATE', 'dataDate is required');
  const database = getDb();
  const query = database.collection(COLLECTIONS.kpiSnapshots).where({ dataDate: params.dataDate });
  // version 不传 → 最新; 传则精确匹配
  if (typeof params.version === 'number') {
    const res = await database.collection(COLLECTIONS.kpiSnapshots)
      .where({ dataDate: params.dataDate, version: params.version })
      .limit(1)
      .get();
    const rows = (res && res.data) || [];
    if (!rows.length) return fail('getKpiSnapshot', 'NOT_FOUND', 'no snapshot for ' + params.dataDate + ' v' + params.version);
    return ok('getKpiSnapshot', { snapshot: rows[0] }, { collection: COLLECTIONS.kpiSnapshots });
  }
  // 拿最新
  const res = await query.orderBy('version', 'desc').limit(1).get();
  const rows = (res && res.data) || [];
  if (!rows.length) return fail('getKpiSnapshot', 'NOT_FOUND', 'no snapshot for ' + params.dataDate);
  return ok('getKpiSnapshot', { snapshot: rows[0] }, { collection: COLLECTIONS.kpiSnapshots });
}

async function _fetchSnap(database, dataDate) {
  const res = await database.collection(COLLECTIONS.kpiSnapshots)
    .where({ dataDate: dataDate })
    .orderBy('version', 'desc')
    .limit(1)
    .get();
  const rows = (res && res.data) || [];
  return rows[0] || null;
}

async function diffKpiSnapshot(params) {
  params = params || {};
  if (!params.from || !params.to) return fail('diffKpiSnapshot', 'MISSING_DATES', 'from and to required');
  const database = getDb();
  const fromSnap = await _fetchSnap(database, params.from);
  const toSnap = await _fetchSnap(database, params.to);
  if (!fromSnap) return fail('diffKpiSnapshot', 'FROM_NOT_FOUND', 'from snapshot missing: ' + params.from);
  if (!toSnap) return fail('diffKpiSnapshot', 'TO_NOT_FOUND', 'to snapshot missing: ' + params.to);
  const diff = {};
  const alerts = [];
  // 中心日耗顶层关键字段
  const topKeys = ['q2NewCount', 'q2ValidCount', 'q2RisingCount', 'q2NewYestCost', 'q2NewDayDelta'];
  const fromTop = fromSnap.centerDailyKpi || {};
  const toTop = toSnap.centerDailyKpi || {};
  for (const k of topKeys) {
    const f = Number(fromTop[k] || 0);
    const t = Number(toTop[k] || 0);
    const delta = t - f;
    const deltaRate = f ? delta / f : 0;
    diff[k] = { from: f, to: t, delta: delta, deltaRate: Number(deltaRate.toFixed(4)) };
    if (Math.abs(deltaRate) > 0.2 && f > 100) {
      alerts.push({ field: k, msg: '变化超 20% (' + (deltaRate * 100).toFixed(1) + '%)', from: f, to: t });
    }
  }
  // 剩余天数变化必须 = (to.dataDate - from.dataDate)
  const fromRD = Number(fromSnap.q2RemainDays || 0);
  const toRD = Number(toSnap.q2RemainDays || 0);
  const fromDate = new Date(params.from);
  const toDate = new Date(params.to);
  const dayDelta = Math.round((toDate - fromDate) / 86400000);
  const expectedRDDelta = -dayDelta;
  diff.q2RemainDays = { from: fromRD, to: toRD, delta: toRD - fromRD, expectedDelta: expectedRDDelta };
  if (toRD - fromRD !== expectedRDDelta) {
    alerts.push({ field: 'q2RemainDays', msg: '剩余天数变化不符: 应为 ' + expectedRDDelta + ' 实际为 ' + (toRD - fromRD), from: fromRD, to: toRD });
  }
  return ok('diffKpiSnapshot', {
    from: { dataDate: fromSnap.dataDate, version: fromSnap.version },
    to: { dataDate: toSnap.dataDate, version: toSnap.version },
    diff: diff,
    alerts: alerts,
    alertCount: alerts.length
  }, { collection: COLLECTIONS.kpiSnapshots });
}

async function listKpiSnapshots(params) {
  params = params || {};
  const database = getDb();
  const limit = safeLimit(params.limit, 30, 100);
  const res = await database.collection(COLLECTIONS.kpiSnapshots)
    .orderBy('dataDate', 'desc').orderBy('version', 'desc')
    .limit(limit)
    .field({ snapshotId: true, dataDate: true, version: true, calculatedAt: true, writtenBy: true, q2PassedDays: true, q2RemainDays: true })
    .get();
  return ok('listKpiSnapshots', { rows: (res && res.data) || [] }, { collection: COLLECTIONS.kpiSnapshots });
}

// R12.1 (2026-07-03): 靶向品牌覆盖计数 - 全池一次拉，前端 UI 灰置已满 3 次品牌
async function getTargetBrandCounts(params) {
  params = params || {};
  const database = getDb();
  const _ = database.command;
  // 拉 source 命中 TARGET_SOURCES && brand 非空 && !_deleted 的所有 tuoke_records
  // 已知云端 tuoke_records 约 1700 条, 靶向占比极小(<5%), cursor 翻页拉全量
  const where = {
    source: _.in(TARGET_SOURCES),
    brand: _.exists(true).and(_.neq('')),
    _deleted: _.neq(true)
  };
  const counts = {};   // brand -> count
  const occupied = {}; // brand -> [{sale, name, date, _id}]
  let cursor = null;
  const pageSize = 1000;
  let total = 0;
  for (let page = 0; page < 30; page++) {
    const q = cursor
      ? database.collection(COLLECTIONS.legacyRecords).where(Object.assign({}, where, { _id: _.gt(String(cursor)) }))
      : database.collection(COLLECTIONS.legacyRecords).where(where);
    const res = await q.orderBy('_id', 'asc').limit(pageSize).get();
    const rows = (res && res.data) || [];
    if (!rows.length) break;
    for (const r of rows) {
      const b = String(r.brand || '').trim();
      if (!b) continue;
      counts[b] = (counts[b] || 0) + 1;
      if (!occupied[b]) occupied[b] = [];
      occupied[b].push({
        sale: r.sale || r._rtx || '',
        name: r.name || r.shortName || '',
        date: r.date || '',
        _id: r._id
      });
      total++;
    }
    cursor = rows[rows.length - 1]._id;
    if (rows.length < pageSize) break;
  }
  return ok('getTargetBrandCounts', {
    counts, occupied, total,
    limit: BRAND_LIMIT,
    targetSources: TARGET_SOURCES,
    brandsFull: Object.keys(counts).filter(b => counts[b] >= BRAND_LIMIT)
  }, { collection: COLLECTIONS.legacyRecords });
}

// R12.1 (2026-07-03): 单品牌事务式复核 - 提交前 last-check, 避免并发多写
async function checkBrandLimit(params) {
  params = params || {};
  const brand = String(params.brand || '').trim();
  if (!brand) return fail('checkBrandLimit', 'MISSING_BRAND', 'brand is required');
  const database = getDb();
  const _ = database.command;
  const where = {
    source: _.in(TARGET_SOURCES),
    brand: brand,
    _deleted: _.neq(true)
  };
  const res = await database.collection(COLLECTIONS.legacyRecords).where(where).limit(20).get();
  const rows = (res && res.data) || [];
  const count = rows.length;
  const occupiedBy = rows.map(r => ({
    sale: r.sale || r._rtx || '',
    name: r.name || r.shortName || '',
    date: r.date || '',
    _id: r._id
  }));
  return ok('checkBrandLimit', {
    brand, count, allowed: count < BRAND_LIMIT, limit: BRAND_LIMIT,
    occupiedBy
  }, { collection: COLLECTIONS.legacyRecords });
}

/* ============ Q1+Q2+Q3 (2026-07-03) 写操作可观测三件套 ============ */
// Q1: 幂等键 - 相同 idempotencyKey 24h 内重复请求直接回放上次结果
async function tryIdempotencyReplay(idempotencyKey, action) {
  if (!idempotencyKey) return null;
  try {
    const database = getDb();
    const res = await database.collection(COLLECTIONS.idempotency)
      .where({ key: String(idempotencyKey) }).limit(1).get();
    const row = res && res.data && res.data[0];
    if (!row) return null;
    // 过期?
    if (row.expireAt && row.expireAt < Date.now()) return null;
    // action 必须一致(防串)
    if (row.action && row.action !== action) return null;
    return row.result || null;
  } catch (_) { return null; }
}
async function saveIdempotencyResult(idempotencyKey, action, result, traceId) {
  if (!idempotencyKey) return;
  try {
    const database = getDb();
    const now = Date.now();
    await database.collection(COLLECTIONS.idempotency).add({
      key: String(idempotencyKey), action: action, result: result,
      traceId: traceId || '', createdAt: now, expireAt: now + IDEMPOTENCY_TTL_MS
    });
  } catch (_) { /* 不阻断 */ }
}
// Q2: audit_log - 所有写操作追加通用审计
async function appendAuditLog(entry) {
  try {
    const database = getDb();
    await database.collection(COLLECTIONS.auditLog).add(Object.assign({ ts: Date.now() }, entry));
  } catch (_) { /* 不阻断 */ }
}
// Q3: traceId - 若未提供则生成
function ensureTraceId(params, context) {
  const t = (params && params.traceId) || (context && context.requestId);
  if (t) return String(t);
  return 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}
function isWriteAction(action) { return WRITE_ACTIONS.indexOf(action) >= 0; }

async function handle(action, params, context) {
  switch (action) {
    case 'healthcheck': return ok(action, { status: 'ok', service: 'salesCenterApi', mode: 'v4-read-write-bff', collections: COLLECTIONS, cloudbaseSdkReady: !!cloudbase, received: params || {} }, { requestId: context && context.requestId ? context.requestId : undefined });
    case 'getTargetBrandCounts': return await getTargetBrandCounts(params);
    case 'checkBrandLimit': return await checkBrandLimit(params);
    case 'listVersions': return await listVersions();
    case 'getBootstrap': return await getBootstrap(params);
    case 'getTopMetrics': return await getTopMetrics(params);
    case 'queryRecords': return await queryRecords(params);
    case 'queryLookup': return await queryLookup(params);
    case 'getCustomerDetail': return await getCustomerDetail(params);
    case 'getProgress': return await getProgress(params);
    case 'updateProgress': return await updateProgress(params, context);
    case 'upsertRecord': return await upsertRecord(params, context);
    case 'deleteRecord': return await deleteRecord(params, context);
    case 'exportRecords': return await exportRecords(params);
    case 'checkCustomer': return await checkCustomer(params);
    case 'registerCustomer': return await registerCustomer(params, context);
    case 'updateAttribution': return await updateAttribution(params, context);
    case 'queryCustomers': return await queryCustomers(params);
    case 'getAttributionLog': return await getAttributionLog(params);
    case 'getAuditLog': return await getAuditLog(params);
    case 'customersCount': return await customersCount();
    case 'bulkImportCustomers': return await bulkImportCustomers(params);
    // R5.2 KPI 快照
    case 'writeKpiSnapshot': return await writeKpiSnapshot(params, context);
    case 'getKpiSnapshot': return await getKpiSnapshot(params);
    case 'getCenterData': return await getCenterData(params);
    case 'getTopMetricsFromSnapshot': return await getTopMetricsFromSnapshot(params);
    case 'getRegisterRecords': return await getRegisterRecords(params);
    case 'exportAllRecords': return await exportAllRecords(params);
    // R5.5.6-8
    case 'getCustomerLinks': return await getCustomerLinks(params);
    case 'getRegisterLookup': return await getRegisterLookup(params);
    case 'getCustomerDiag': return await getCustomerDiag(params);
    case 'uploadBlobSubCollection': return await uploadBlobSubCollection(params, context);
    case 'reportPending': return await reportPending(params, context);
    case 'listSyncAudit': return await listSyncAudit(params, context);
    case 'ensureSyncAuditCollection': return await ensureSyncAuditCollection(params, context);
    // 2026-07-17h 销售实时登记（免登录直写单一可信源）
    case 'saveUserRecord': return await saveUserRecord(params, context);
    case 'saveUserRecordsBatch': return await saveUserRecordsBatch(params, context);
    case 'listUserRecords': return await listUserRecords(params);
    case 'exportAllUserRecords': return await exportAllUserRecords(params);
    case 'deleteUserRecord': return await deleteUserRecord(params, context);
    case 'mergeEvidenceImages': return await mergeEvidenceImages(params, context);
    case 'evidenceProbe': return await evidenceProbe(params);
    case 'uploadEvidenceImage': return await uploadEvidenceImage(params, context);
    case 'refreshEvidenceUrls': return await refreshEvidenceUrls(params, context);
    case 'diffKpiSnapshot': return await diffKpiSnapshot(params);
    case 'listKpiSnapshots': return await listKpiSnapshots(params);
    case 'listRedspotProgress': return await listRedspotProgress(params);
    default: return fail(action, 'UNKNOWN_ACTION', 'Unsupported action: ' + action);
  }
}
exports.main = async function (event, context) {
  const action = event && event.action ? String(event.action) : 'healthcheck';
  const params = event && event.params ? event.params : {};
  const ctx = context || {};
  // Q3: traceId 全链路
  const traceId = ensureTraceId(params, ctx);
  const actor = getActor(params, ctx);
  const idempotencyKey = params.idempotencyKey || params._idempotencyKey || '';
  const t0 = Date.now();
  const isWrite = isWriteAction(action);
  // Q1: 幂等回放(仅写操作)
  if (isWrite && idempotencyKey) {
    const cached = await tryIdempotencyReplay(idempotencyKey, action);
    if (cached) {
      // 补 meta 标记
      const replayed = Object.assign({}, cached);
      replayed.meta = Object.assign({}, replayed.meta || {}, { replayed: true, traceId: traceId, idempotencyKey: idempotencyKey });
      return replayed;
    }
  }
  let result = null; let errFlag = false;
  try {
    result = await handle(action, params, ctx);
  } catch (err) {
    errFlag = true;
    result = fail(action, err && err.code ? err.code : 'INTERNAL_ERROR', err && err.message ? err.message : String(err));
  }
  // 附加 traceId 到 meta
  try { result.meta = Object.assign({}, result.meta || {}, { traceId: traceId }); } catch (_) {}
  const durMs = Date.now() - t0;
  // Q2: 所有写操作落 audit_log (只读操作不记,避免爆量)
  if (isWrite) {
    // 参数摘要(避免存整条 record 大字段)
    const paramSummary = {
      name: params.name || params.primaryName || (params.record && (params.record.name || params.record.shortName)) || '',
      shortName: params.shortName || (params.record && params.record.shortName) || '',
      sale: params.sale || (params.record && params.record.sale) || '',
      source: params.source || (params.record && params.record.source) || '',
      brand: params.brand || (params.record && params.record.brand) || '',
      customerId: params.customerId || '',
      _id: params._id || (params.record && params.record._id) || '',
      taskKey: params.taskKey || '', dataDate: params.dataDate || ''
    };
    await appendAuditLog({
      action: action, traceId: traceId, idempotencyKey: idempotencyKey,
      operator: actor, ok: !!(result && result.ok), errCode: (result && result.error && result.error.code) || '',
      durMs: durMs, params: paramSummary,
      resultId: (result && result.data && (result.data.id || result.data.customerId || result.data.docId)) || '',
      version: VERSION
    });
    // Q1: 成功且带 idempotencyKey 时写入回放缓存
    if (idempotencyKey && result && result.ok) {
      await saveIdempotencyResult(idempotencyKey, action, result, traceId);
    }
  }
  return result;
};
