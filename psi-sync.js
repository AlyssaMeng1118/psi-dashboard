/**
 * PSI 看板 · 云端鉴权与同步适配器（第一期）
 *
 * 职责：
 *   1. 登录 / 会话恢复 / 退出（Supabase Auth；mock 模式为本地演示）
 *   2. 按 customer_id 拉取云端数据并回填 v3 看板 state
 *   3. 包装 v3 的 save()，防抖把五类数据 upsert 到云端
 *   4. 软删除对账（本地已删除的行在云端标记 deleted_at，不物理删除）
 *   5. dealer 角色只读限制 + 状态条
 *
 * 重要边界：
 *   - mock 模式只在浏览器 localStorage 模拟，不是真实云端，不代表数据已上云。
 *   - 第一期为单编辑器、手动导入；多设备并发编辑的冲突合并、ERP/WMS 同步未实现。
 *   - OCR 图片(gallery)、导入草稿(imDraft)、语言/配置(cfg) 不参与云端同步。
 */
(function () {
  'use strict';

  var CFG = window.PSI_CONFIG || {};
  var MODE = CFG.mode === 'supabase' ? 'supabase' : 'mock';
  var SESSION_KEY = 'psi_cloud_session_v1';
  var MOCK_PREFIX = 'psi_cloud_data_v1_';
  var PUSH_DEBOUNCE = 1200;

  // v3 看板的五类数据与云端表的映射
  var TABLES = [
    {
      key: 'rows', table: 'po_lines',
      // 复合业务键：SKU + PI + 提单 + 行号 + 柜号 + 船名 + 航次。
      // 同一 SKU/数量但 PI 不同（或柜号/行号不同）必须是独立 PO 行。
      // ETD/ETA 属于可修订的船期属性，不放进键，避免改船期时整行被软删重建。
      ext: function (r) { return poExt(r, true); },
      legacyExt: function (r) { return poExt(r, false); },
      cols: function (r) {
        return {
          sku: r.sku || null, pi: r.pi || null, bl_no: r.blNo || null,
          line_no: r.lineNo || null,
          ctr: r.ctr || null, vessel: r.vessel || null, voyage: r.voyage || null,
          etd: r.etd || null, eta: r.eta || null,
          po: num(r.po), loaded: num(r.loaded), sailed: num(r.sailed),
          arrived: num(r.arrived), customs: num(r.customs), instock: num(r.instock),
          wholesale: num(r.wholesale), src: r.src || null, note: r.note || null
        };
      }
    },
    {
      key: 'dealers', table: 'dealers',
      ext: function (r) { return String(r.name || '').trim().toLowerCase(); },
      cols: function (r) {
        return {
          name: r.name || '', name_en: r.nameEn || null, state_code: r.stateCode || null,
          tw: r.tw || null, addr: r.addr || null, tel: r.tel || null,
          stock: num(r.stock), inbound: num(r.inbound), sold30: num(r.sold30),
          last_date: r.last || null, status: r.status || 'active', note: r.note || null
        };
      }
    },
    {
      key: 'stores', table: 'stores',
      ext: function (r) { return String(r.name || '').trim().toLowerCase(); },
      cols: function (r) {
        return {
          name: r.name || '', name_en: r.en || null,
          addr: r.addr || null, state_code: r.stateCode || null
        };
      }
    },
    {
      key: 'smove', table: 'allocations',
      ext: function (r) { return String(r.sku || '') + '|' + String(r.store || ''); },
      cols: function (r) {
        return {
          sku_id: r.sku || null, store_id: r.store || null,
          alloc: num(r.alloc), stock: num(r.stock), at_date: dayStr(r.at)
        };
      }
    },
    {
      key: 'daily', table: 'daily_sales',
      ext: function (r) { return [dayStr(r.date), r.store, r.sku].join('|'); },
      cols: function (r) {
        return {
          sale_date: dayStr(r.date), store_id: r.store || null,
          sku_id: r.sku || null, qty: num(r.qty)
        };
      }
    },
    {
      // 期初库存：独立于 PO/入库/销售，只作为初始余额参与库存与去化计算。
      // 业务键 = SKU + 位置类型 + 位置 + 期初日期；同一 SKU/数量但日期或位置不同是不同行。
      key: 'opening', table: 'opening_stock',
      ext: function (r) {
        return [
          String(r.sku || '').trim().toLowerCase(),
          String(r.locType || '').trim().toLowerCase(),
          String(r.locId || '').trim().toLowerCase(),
          dayStr(r.opDate) || ''
        ].join('|');
      },
      cols: function (r) {
        return {
          sku: r.sku || null,
          loc_type: r.locType || null,
          loc_id: r.locId || null,
          qty: num(r.qty),
          op_date: dayStr(r.opDate),
          note: r.note || null,
          batch_id: r.batchId || null
        };
      }
    }
  ];

  // 仅 mock 模式使用；演示密码不硬编码，由 config.demo.password 提供。
  var DEMO_ACCOUNTS = [
    { email: 'customer@demo.local', role: 'customer',
      customerId: 'demo-customer', displayName: 'AIMA Myanmar（演示客户）' },
    { email: 'dealer@demo.local', role: 'dealer',
      customerId: 'demo-customer', dealerId: 'demo-dealer-1', displayName: '演示经销商（只读）' },
    { email: 'admin@demo.local', role: 'admin',
      customerId: null, displayName: '平台管理员（演示）' }
  ];

  var session = null;
  var activeCustomerId = null;
  var applyingRemote = false;
  var pushTimer = null;
  var dirty = false;                 // 本地有尚未成功推送的改动，自动拉取需避让
  var refreshTimer = null;          // 定时轮询（云端兜底）
  var realtimeChannel = null;       // Supabase Realtime 频道
  var realtimeDebounce = null;
  var storageHandler = null;        // mock 跨标签页同步
  var sb = null;
  var statusEl = null;
  var gateEl = null;

  function num(v) { var x = Number(v); return Number.isFinite(x) ? x : 0; }
  // 统一为 YYYY-MM-DD；Date 对象或带时间的 ISO 串都截取日期部分
  function dayStr(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
    var s = String(v).trim();
    return s.length >= 10 ? s.slice(0, 10) : s;
  }
  // 业务键规范化：小写、仅保留字母数字，避免空格/连字符差异导致误判
  function poNorm(v) {
    return String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  // full=true 用新复合键；false 用旧的 sku|pi|blNo 键，用于兼容历史云端行
  function poExt(r, full) {
    var parts = [r.sku, r.pi, r.blNo];
    if (full) parts.push(r.lineNo, r.ctr, r.vessel, r.voyage);
    return parts.map(poNorm).filter(Boolean).join('|');
  }
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function hashStr(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) { h = ((h << 5) + h + s.charCodeAt(i)) | 0; }
    return 'h' + (h >>> 0).toString(36);
  }
  function toast(msg) {
    if (typeof window.toast === 'function') window.toast(msg);
    else console.log('[PSI]', msg);
  }

  // -------------------------------------------------------------------------
  // 会话
  // -------------------------------------------------------------------------
  function saveSession() {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {}
  }
  function clearSession() {
    session = null; activeCustomerId = null;
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }
  function restoreSession() {
    try {
      var raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (s && s.email && s.role !== 'guest') return s;
    } catch (e) {}
    return null;
  }

  // -------------------------------------------------------------------------
  // Mock 云端（仅浏览器本地，非真实云端）
  // -------------------------------------------------------------------------
  function mockKey(customerId) { return MOCK_PREFIX + customerId; }
  function mockLoad(customerId) {
    try {
      var raw = localStorage.getItem(mockKey(customerId));
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function mockSave(customerId, bundle) {
    try { localStorage.setItem(mockKey(customerId), JSON.stringify(bundle)); }
    catch (e) { toast('本地演示存储已满'); }
  }

  // -------------------------------------------------------------------------
  // 数据规范化 / 回填
  // -------------------------------------------------------------------------
  function normalizeRow(t, r) {
    var row = Object.assign({}, r);
    if (!row.id) {
      // 配货行在 v3 中可能没有 id：用业务键生成稳定 id，避免重复 upsert
      row.id = t.key === 'smove'
        ? 'sm_' + hashStr(t.ext(row))
        : uid();
    }
    return row;
  }

  function hydrateFromBundle(bundle) {
    if (!bundle) return;
    TABLES.forEach(function (t) {
      if (Array.isArray(bundle[t.key])) {
        window.state[t.key] = bundle[t.key].map(function (r) { return normalizeRow(t, r); });
      }
    });
    if (session && session.role === 'dealer' && session.dealerId) {
      window.state.dealers = window.state.dealers.filter(function (d) {
        return d.id === session.dealerId;
      });
    }
    window.state.initialized = true;
    window.state.updated = new Date().toISOString();
    applyingRemote = true;
    try { if (!isReadOnly()) window.save(); } catch (e) {}
    applyingRemote = false;
    if (typeof window.renderAll === 'function') window.renderAll();
  }

  function currentBundle() {
    var b = {};
    TABLES.forEach(function (t) {
      b[t.key] = (window.state[t.key] || []).map(function (r) { return normalizeRow(t, r); });
    });
    b.updatedAt = new Date().toISOString();
    return b;
  }

  // -------------------------------------------------------------------------
  // 批次快照 / 差异比对 / 确认提交 / 按批次回滚
  //
  // 口径：
  //  - 快照只保留业务字段（剔除 id、时间戳、软删标记等易变字段），用于前后比对。
  //  - 差异按“业务键 ext（external_key）”匹配，ext 缺失时回退 id；
  //    因此同 SKU/数量但 PI 不同（ext 含 PI/行号/柜号等）会被识别为不同行。
  //  - 回滚只处理本批次 items：新增行仅在当前仍等于 after 时删除；
  //    更新行仅在当前仍等于 after 时恢复 before；删除行仅在当前不存在时恢复。
  //    若后续批次已改动或行已删除，则记为冲突并跳过，绝不按业务键批量删其它批次。
  // -------------------------------------------------------------------------
  var VOLATILE_KEYS = ['id', 'syncAt', 'sync_at', 'updated', 'updated_at',
    'createdAt', 'created_at', 'deleted', 'deletedAt', 'deleted_at',
    '_lastBatch', '_batchId', 'payload'];

  function cleanBiz(r) {
    var c = {};
    Object.keys(r || {}).forEach(function (k) {
      if (VOLATILE_KEYS.indexOf(k) < 0) c[k] = r[k];
    });
    return c;
  }
  function bizEqual(a, b) {
    return JSON.stringify(cleanBiz(a)) === JSON.stringify(cleanBiz(b));
  }
  function extOf(t, r) {
    try { return (t.ext && t.ext(r)) || ''; } catch (e) { return ''; }
  }
  function snapshotBundle() {
    var b = {};
    TABLES.forEach(function (t) {
      b[t.key] = (window.state[t.key] || []).map(cleanBiz);
    });
    return b;
  }
  function diffBundle(before, after) {
    var items = [];
    TABLES.forEach(function (t) {
      var bArr = before[t.key] || [];
      var aArr = after[t.key] || [];
      var used = new Array(bArr.length).fill(false);
      aArr.forEach(function (a) {
        var idx = -1;
        var ae = extOf(t, a);
        if (ae) {
          for (var i = 0; i < bArr.length; i++) {
            if (!used[i] && extOf(t, bArr[i]) === ae) { idx = i; break; }
          }
        }
        if (idx < 0 && a.id) {
          for (var j = 0; j < bArr.length; j++) {
            if (!used[j] && bArr[j].id === a.id) { idx = j; break; }
          }
        }
        if (idx < 0) {
          items.push({ table: t.key, op: 'insert', ext: ae || null, before: null, after: cleanBiz(a) });
        } else {
          used[idx] = true;
          var b = bArr[idx];
          if (!bizEqual(b, a)) {
            items.push({
              table: t.key, op: 'update',
              ext: ae || extOf(t, b) || null,
              before: cleanBiz(b), after: cleanBiz(a)
            });
          }
        }
      });
      bArr.forEach(function (b, i) {
        if (!used[i]) {
          items.push({ table: t.key, op: 'delete', ext: extOf(t, b) || null, before: cleanBiz(b), after: null });
        }
      });
    });
    return items;
  }
  function findCurrent(t, arr, it) {
    if (it.ext) {
      var hit = arr.find(function (r) { return extOf(t, r) === it.ext; });
      if (hit) return hit;
    }
    var id = (it.after && it.after.id) || (it.before && it.before.id);
    if (id) {
      var byId = arr.find(function (r) { return r.id === id; });
      if (byId) return byId;
    }
    return null;
  }
  function conflictItem(it, reason, detail) {
    return { table: it.table, ext: it.ext, op: it.op, reason: reason, detail: detail };
  }
  // 提交本地改动并等待云端推送+回拉完成；失败时抛出，调用方不得标记批次完成。
  async function flushNow() {
    if (!session) throw new Error('not signed in');
    var cid = activeCustomerId;
    if (!cid) throw new Error('no active customer');
    if (isReadOnly()) throw new Error('readonly role cannot write');
    if (MODE === 'mock') {
      mockSave(cid, currentBundle());
      hydrateFromBundle(mockLoad(cid));
    } else {
      await pushToCloud(cid);
      await pullFromCloud(cid);
    }
  }
  async function rollbackBatch(batchId, note) {
    if (!window.PSI || !window.PSI.batches) throw new Error('batch module unavailable');
    var list = await window.PSI.batches.listBatches(200);
    var batch = list.find(function (b) { return b.id === batchId; });
    if (!batch) throw new Error('batch not found');
    var items = (batch.items && batch.items.length)
      ? batch.items
      : ((batch.summary && batch.summary.snapshots) || []);
    var conflicts = [], done = 0, skipped = 0;
    var ops = {};
    function ensure(k) {
      if (!ops[k]) ops[k] = { remove: [], replace: [], restore: [] };
      return ops[k];
    }
    items.forEach(function (it) {
      var t = TABLES.find(function (x) { return x.key === it.table; });
      if (!t) return;
      var arr = window.state[it.table] || [];
      var cur = findCurrent(t, arr, it);
      if (it.op === 'insert') {
        if (!cur) { skipped++; }
        else if (bizEqual(cur, it.after)) { ensure(it.table).remove.push(cur); done++; }
        else conflicts.push(conflictItem(it, 'modified_after_import', '该行在本批次之后又被修改，为避免覆盖后续改动已跳过'));
      } else if (it.op === 'update') {
        if (!cur) {
          conflicts.push(conflictItem(it, 'row_deleted_later', '该行已被后续操作删除，不能直接恢复'));
        } else if (bizEqual(cur, it.after)) {
          ensure(it.table).replace.push({ cur: cur, before: it.before }); done++;
        } else if (bizEqual(cur, it.before)) {
          skipped++;
        } else {
          conflicts.push(conflictItem(it, 'modified_after_import', '该行在本批次之后又被修改，为避免覆盖后续更新已跳过'));
        }
      } else if (it.op === 'delete') {
        if (!cur) { ensure(it.table).restore.push(it.before); done++; }
        else conflicts.push(conflictItem(it, 'already_restored_or_edited', '该行已被恢复或重新编辑，为避免误删已跳过'));
      }
    });
    Object.keys(ops).forEach(function (k) {
      var arr = window.state[k];
      if (!arr) return;
      ops[k].remove.forEach(function (r) {
        var i = arr.indexOf(r);
        if (i >= 0) arr.splice(i, 1);
      });
      ops[k].replace.forEach(function (rep) {
        var i = arr.indexOf(rep.cur);
        if (i < 0) return;
        // 保留当前行 id（云端主键/本地稳定 id），仅恢复业务字段
        arr[i] = Object.assign({}, rep.before, { id: rep.cur.id });
      });
      ops[k].restore.forEach(function (row) {
        arr.push(Object.assign({}, row));
      });
    });
    if (window.state) window.state.updated = new Date().toISOString();
    await flushNow();
    await window.PSI.batches.markRolledBack(batchId, note || '');
    await window.PSI.batches.audit('batch_rollback', 'import_batch', batchId, {
      done: done, skipped: skipped, conflicts: conflicts.length, note: note || ''
    }, batchId);
    return { done: done, skipped: skipped, conflicts: conflicts };
  }

  // -------------------------------------------------------------------------
  // 云端拉取 / 推送
  // -------------------------------------------------------------------------
  function reconstructFromColumns(t, d) {
    // 兜底：payload 缺失时，把 snake_case 列还原为 v3 字段
    var r = { id: d.id };
    if (t.key === 'rows') {
      r.sku = d.sku; r.pi = d.pi; r.blNo = d.bl_no; r.lineNo = d.line_no; r.ctr = d.ctr;
      r.vessel = d.vessel; r.voyage = d.voyage; r.etd = d.etd; r.eta = d.eta;
      r.po = d.po; r.loaded = d.loaded; r.sailed = d.sailed; r.arrived = d.arrived;
      r.customs = d.customs; r.instock = d.instock; r.wholesale = d.wholesale;
      r.src = d.src; r.note = d.note;
    } else if (t.key === 'dealers') {
      r.name = d.name; r.nameEn = d.name_en; r.stateCode = d.state_code;
      r.tw = d.tw; r.addr = d.addr; r.tel = d.tel; r.stock = d.stock;
      r.inbound = d.inbound; r.sold30 = d.sold30; r.last = d.last_date;
      r.status = d.status; r.note = d.note;
    } else if (t.key === 'stores') {
      r.name = d.name; r.en = d.name_en; r.addr = d.addr; r.stateCode = d.state_code;
    } else if (t.key === 'smove') {
      r.sku = d.sku_id; r.store = d.store_id; r.alloc = d.alloc;
      r.stock = d.stock; r.at = d.at_date;
    } else if (t.key === 'daily') {
      r.date = d.sale_date; r.store = d.store_id; r.sku = d.sku_id; r.qty = d.qty;
    } else if (t.key === 'opening') {
      r.sku = d.sku; r.locType = d.loc_type; r.locId = d.loc_id;
      r.qty = d.qty; r.opDate = d.op_date; r.note = d.note; r.batchId = d.batch_id;
    }
    return r;
  }

  async function pullFromCloud(customerId) {
    for (var i = 0; i < TABLES.length; i++) {
      var t = TABLES[i];
      var res = await sb
        .from(t.table)
        .select('*')
        .eq('customer_id', customerId)
        .is('deleted_at', null);
      if (res.error) throw res.error;
      window.state[t.key] = (res.data || []).map(function (d) {
        if (d.payload && typeof d.payload === 'object' && Object.keys(d.payload).length) {
          return normalizeRow(t, d.payload);
        }
        return normalizeRow(t, reconstructFromColumns(t, d));
      });
    }
    if (session.role === 'dealer' && session.dealerId) {
      window.state.dealers = window.state.dealers.filter(function (d) {
        return d.id === session.dealerId;
      });
    }
    window.state.initialized = true;
    window.state.updated = new Date().toISOString();
    applyingRemote = true;
    try { if (!isReadOnly()) window.save(); } catch (e) {}
    applyingRemote = false;
    if (typeof window.renderAll === 'function') window.renderAll();
  }

  async function pushToCloud(customerId) {
    for (var i = 0; i < TABLES.length; i++) {
      var t = TABLES[i];
      var local = (window.state[t.key] || []).map(function (r) { return normalizeRow(t, r); });

      // 先取云端现有行，按 external_key 建立映射。
      // v3 重新导入同一业务行可能生成新的随机 id，直接按 id upsert 会撞业务唯一索引；
      // 命中已存在的 external_key 时复用其云端 id，并顺带复活已软删行。
      var existing = await sb.from(t.table)
        .select('id,external_key,deleted_at,payload')
        .eq('customer_id', customerId);
      if (existing.error) throw existing.error;
      var extToId = {};
      var legacyToId = {};
      (existing.data || []).forEach(function (d) {
        if (d.external_key) extToId[d.external_key] = d.id;
        // 历史行可能仍是旧键 sku|pi|blNo；用 payload/列反推旧键，避免改键后被误软删重建
        if (t.legacyExt) {
          var p = (d.payload && typeof d.payload === 'object') ? d.payload : {};
          var lr = {
            sku: p.sku != null ? p.sku : d.sku,
            pi: p.pi != null ? p.pi : d.pi,
            blNo: p.blNo != null ? p.blNo : d.bl_no
          };
          var lk = t.legacyExt(lr);
          if (lk) legacyToId[lk] = d.id;
        }
      });

      var resolvedIds = {};
      var upsertRows = local.map(function (r) {
        var ext = t.ext(r) || null;
        var legacy = t.legacyExt ? t.legacyExt(r) : null;
        var cloudId = (ext && extToId[ext]) || (legacy && legacyToId[legacy]) || r.id;
        resolvedIds[cloudId] = true;
        var row = {
          id: cloudId,
          customer_id: customerId,
          external_key: ext,
          deleted_at: null,
          payload: r
        };
        Object.assign(row, t.cols(r));
        return row;
      });
      if (upsertRows.length) {
        var up = await sb.from(t.table).upsert(upsertRows, { onConflict: 'id' });
        if (up.error) throw up.error;
      }

      // 软删除对账：云端存在但本地已没有的行，标记 deleted_at
      var missing = (existing.data || []).filter(function (d) {
        return !resolvedIds[d.id] && !d.deleted_at;
      });
      if (missing.length) {
        var now = new Date().toISOString();
        // 逐行更新，保留每行各自的原始 payload，仅追加删除标记
        for (var mi = 0; mi < missing.length; mi++) {
          var m = missing[mi];
          var oldPayload = (m.payload && typeof m.payload === 'object') ? m.payload : {};
          var del = await sb.from(t.table)
            .update({
              deleted_at: now,
              payload: Object.assign({}, oldPayload, { deleted: true, deletedAt: now })
            })
            .eq('id', m.id);
          if (del.error) throw del.error;
        }
      }
    }
  }

  function isReadOnly() {
    // 当前阶段仅 admin（你）和 customer（国代）可录入；未登录、访客、经销商均只读。
    if (!session || session.role === 'guest' || session.role === 'dealer') return true;
    return !(session.role === 'admin' || session.role === 'customer');
  }

  function assertEditable(action) {
    if (!canEdit()) {
      var msg = isGuest() ? '访客模式仅可查看，不能' + action + '。' : '当前账号为只读账号，不能' + action + '。';
      try { toast(msg); } catch (e) {}
      throw new Error(msg);
    }
  }

  function isGuest() {
    return !session || session.role === 'guest';
  }

  function canEdit() {
    return !isReadOnly() && !isGuest();
  }

  async function pushNow() {
    if (!session) return;
    assertEditable('保存数据');
    var cid = activeCustomerId;
    if (!cid) { setStatus('请先选择客户', 'warn'); return; }
    if (isReadOnly()) { setStatus('经销商只读，不保存', 'ok'); return; }
    setStatus('同步中…', 'busy');
    try {
      if (MODE === 'mock') {
        mockSave(cid, currentBundle());
      } else {
        await pushToCloud(cid);
      }
      dirty = false;
      setStatus('已同步 ' + new Date().toLocaleTimeString(), 'ok');
    } catch (e) {
      console.error(e);
      setStatus('同步失败：' + (e.message || e), 'err');
      toast('云端同步失败：' + (e.message || e));
    }
  }

  function schedulePush() {
    if (!session || applyingRemote) return;
    if (isReadOnly()) return;
    if (MODE !== 'mock' && MODE !== 'supabase') return;
    dirty = true;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushNow, PUSH_DEBOUNCE);
  }

  async function syncNow() {
    if (!session) return;
    assertEditable('同步或修改数据');
    var cid = activeCustomerId;
    if (!cid) { toast('请先选择客户'); return; }
    setStatus('同步中…', 'busy');
    try {
      if (isReadOnly()) {
        // 经销商只读：仅重新拉取，不做任何写入
        if (MODE === 'mock') hydrateFromBundle(mockLoad(cid));
        else await pullFromCloud(cid);
        applyRoleView();
        setStatus('已刷新 ' + new Date().toLocaleTimeString(), 'ok');
        toast('已刷新');
        return;
      }
      if (MODE === 'mock') {
        mockSave(cid, currentBundle());
        hydrateFromBundle(mockLoad(cid));
      } else {
        await pushToCloud(cid);
        await pullFromCloud(cid);
      }
      setStatus('已同步 ' + new Date().toLocaleTimeString(), 'ok');
      toast('同步完成');
    } catch (e) {
      console.error(e);
      setStatus('同步失败：' + (e.message || e), 'err');
      toast('同步失败：' + (e.message || e));
    }
  }

  // -------------------------------------------------------------------------
  // 自动刷新：云端实时订阅 + 定时兜底；mock 用 storage 事件跨标签同步
  // -------------------------------------------------------------------------
  // 安全原则：本地存在未成功推送的改动（dirty）或正在回填时，不自动覆盖，
  // 避免把正在编辑的内容冲掉；下一轮定时/实时事件会再尝试。
  async function refreshFromCloud(reason) {
    if (!session || !activeCustomerId) return;
    if (applyingRemote || dirty) return;
    if (MODE !== 'supabase') return;
    try {
      await pullFromCloud(activeCustomerId);
      applyRoleView();
      setStatus('已自动刷新 ' + new Date().toLocaleTimeString(), 'ok');
    } catch (e) {
      console.warn('自动刷新失败（' + reason + '）', e);
    }
  }

  function unsubscribeRealtime() {
    if (realtimeChannel && sb) {
      try { sb.removeChannel(realtimeChannel); } catch (e) {}
    }
    realtimeChannel = null;
    if (realtimeDebounce) { clearTimeout(realtimeDebounce); realtimeDebounce = null; }
  }

  function subscribeRealtime() {
    if (MODE !== 'supabase' || !sb || !activeCustomerId) return;
    unsubscribeRealtime();
    var channel = sb.channel('psi-live-' + activeCustomerId + '-' + Date.now());
    TABLES.forEach(function (t) {
      channel.on('postgres_changes',
        { event: '*', schema: 'public', table: t.table },
        function (payload) {
          var row = (payload && (payload.new || payload.old)) || null;
          // RLS 已过滤；这里再做一次客户归属双保险（删除事件取 old）。
          if (row && row.customer_id && row.customer_id !== activeCustomerId) return;
          if (realtimeDebounce) clearTimeout(realtimeDebounce);
          realtimeDebounce = setTimeout(function () {
            refreshFromCloud('realtime');
          }, 1200);
        });
    });
    channel.subscribe(function (status) {
      if (status === 'SUBSCRIBED') setStatus('实时已连接', 'ok');
    });
    realtimeChannel = channel;
  }

  function stopAutoRefresh() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (storageHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', storageHandler);
      storageHandler = null;
    }
    unsubscribeRealtime();
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    dirty = false;

    if (MODE === 'supabase') {
      // 60 秒兜底轮询：实时订阅断线、漏事件或标签页切回时仍能拿到最新数据。
      refreshTimer = setInterval(function () {
        if (document.visibilityState === 'visible') refreshFromCloud('timer');
      }, 60000);
      subscribeRealtime();
    } else {
      // mock 模式：同一浏览器另一个标签页写入后，本页自动重载（仅演示）。
      storageHandler = function (e) {
        if (!e.key || e.key.indexOf(MOCK_PREFIX) !== 0) return;
        if (applyingRemote || dirty) return;
        if (e.key === MOCK_PREFIX + activeCustomerId) {
          var bundle = mockLoad(activeCustomerId);
          if (bundle) {
            applyingRemote = true;
            try { hydrateFromBundle(bundle); } finally { applyingRemote = false; }
            if (typeof window.renderAll === 'function') window.renderAll();
          }
        }
      };
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('storage', storageHandler);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 登录 / 退出
  // -------------------------------------------------------------------------
  async function loadProfile(userId) {
    var res = await sb.from('profiles').select('*').eq('id', userId).single();
    if (res.error) throw res.error;
    var p = res.data || {};
    return {
      email: session.email,
      role: p.role || 'customer',
      customerId: p.customer_id || null,
      dealerId: p.dealer_id || null,
      displayName: p.display_name || session.email
    };
  }

  function applyRoleView() {
    var readonly = isReadOnly();
    document.body.classList.toggle('role-dealer', session && session.role === 'dealer');
    document.body.classList.toggle('readonly', readonly);
    document.body.classList.toggle('guest', isGuest());
    if (readonly && typeof window.showTab === 'function') {
      try {
        var current = window.state && window.state.tab;
        if (current === 'import' || current === 'opening') window.showTab('overview');
      } catch (e) {}
    }
    if (typeof window.applyPsiReadonly === 'function') {
      try { window.applyPsiReadonly(readonly); } catch (e) {}
    }
  }

  async function afterLogin() {
    applyRoleView();
    if (session.role === 'admin' && !session.customerId) {
      await showCustomerPicker();
      return;
    }
    activeCustomerId = session.customerId;
    saveSession();
    hideGate();
    renderStatusBar();
    if (MODE === 'mock') {
      var bundle = mockLoad(activeCustomerId);
      // 本地演示没有真实的经销商账号映射：若指定 dealerId 不存在，
      // 取第一条经销商作为演示渠道（仅 mock；云端严格按 profile.dealer_id 过滤）。
      if (session.role === 'dealer') {
        var dealerPool = bundle && Array.isArray(bundle.dealers) ? bundle.dealers : window.state.dealers;
        if (dealerPool && dealerPool.length &&
            !dealerPool.some(function (d) { return d.id === session.dealerId; })) {
          session.dealerId = dealerPool[0].id;
          saveSession();
        }
      }
      if (bundle) hydrateFromBundle(bundle);
      else { mockSave(activeCustomerId, currentBundle()); }
    } else {
      setStatus('加载云端数据…', 'busy');
      await pullFromCloud(activeCustomerId);
    }
    setStatus(MODE === 'mock' ? '演示模式（本地）' : '已连接云端', 'ok');
    startAutoRefresh();
    // 登录/切换客户后加载导入批次与审计日志（由主页面提供）
    if (typeof window.loadBatches === 'function') {
      try { await window.loadBatches(); } catch (e) { console.warn('loadBatches failed', e); }
    }
  }

  async function enterGuest() {
    var cfg = CFG || {};
    session = {
      email: 'guest@psi.local',
      role: 'guest',
      customerId: activeCustomerId || cfg.guestCustomerId || '',
      displayName: '访客模式',
      guest: true
    };
    // 访客不保存登录会话，刷新后仍回到登录页。
    clearSession();
    activeCustomerId = session.customerId;
    if (!activeCustomerId) {
      throw new Error('未配置访客可查看的客户（guestCustomerId）');
    }
    hideGate();
    renderStatusBar();
    applyRoleView();
    setStatus('访客只读模式', 'ok');
    if (MODE === 'supabase') {
      await pullFromCloud(activeCustomerId);
    } else {
      var bundle = mockLoad(activeCustomerId);
      if (bundle) hydrateFromBundle(bundle);
      else if (!isReadOnly()) mockSave(activeCustomerId, currentBundle());
    }
    startAutoRefresh();
    applyRoleView();
  }

async function loginWith(email, password) {
    if (MODE === 'mock') {
      var acc = DEMO_ACCOUNTS.find(function (a) { return a.email === email; }) || {
        email: email, role: 'customer', customerId: 'demo-customer',
        displayName: email
      };
      session = {
        email: acc.email, role: acc.role, customerId: acc.customerId,
        dealerId: acc.dealerId || null, displayName: acc.displayName,
        mock: true
      };
      await afterLogin();
      return;
    }
    if (!sb) throw new Error('Supabase 客户端未加载（检查网络或 config.js）');
    var res = await sb.auth.signInWithPassword({ email: email, password: password });
    if (res.error) throw res.error;
    session = { email: email };
    var profile = await loadProfile(res.data.user.id);
    session = Object.assign({ email: email }, profile);
    if (session.role === 'customer' && !session.customerId) {
      throw new Error('该账号尚未分配客户（customer_id），请联系管理员初始化。');
    }
    if (session.role !== 'admin' && session.role !== 'customer') {
      throw new Error('当前阶段仅开放管理员和国代口径账号；如需查看，请使用访客模式。');
    }
    await afterLogin();
  }

  async function logout() {
    try { if (MODE === 'supabase' && sb) await sb.auth.signOut(); } catch (e) {}
    stopAutoRefresh();
    dirty = false;
    clearSession();
    document.body.classList.remove('role-dealer','readonly','guest');
    if (window.state) {
      TABLES.forEach(function (t) { window.state[t.key] = []; });
      window.state.initialized = false;
      if (!isReadOnly()) { try { window.save(); } catch (e) {} }
      if (typeof window.renderAll === 'function') window.renderAll();
    }
    showGate();
  }

  // -------------------------------------------------------------------------
  // 管理员客户选择
  // -------------------------------------------------------------------------
  async function showCustomerPicker() {
    var res = await sb.from('customers').select('id,name,code,status').order('name');
    if (res.error) throw res.error;
    var list = res.data || [];
    if (!list.length) {
      setGateError('没有可选择的客户，请先运行初始化脚本创建客户。');
      return;
    }
    gateEl.querySelector('#psi-login-form').style.display = 'none';
    var picker = gateEl.querySelector('#psi-picker');
    picker.style.display = 'block';
    var sel = picker.querySelector('select');
    sel.innerHTML = '';
    list.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c.id;
      o.textContent = c.name + (c.code ? '（' + c.code + '）' : '');
      sel.appendChild(o);
    });
    picker.querySelector('button').onclick = async function () {
      activeCustomerId = sel.value;
      session.customerId = activeCustomerId;
      saveSession();
      hideGate();
      renderStatusBar();
      setStatus('加载云端数据…', 'busy');
      await pullFromCloud(activeCustomerId);
      setStatus('已连接云端', 'ok');
      startAutoRefresh();
    };
  }

  // -------------------------------------------------------------------------
  // UI
  // -------------------------------------------------------------------------
  function injectStyles() {
    var css = [
      '#psi-gate{position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:20px;}',
      '#psi-gate .psi-card{background:#fff;border-radius:14px;padding:28px 30px;width:min(440px,94vw);box-shadow:0 20px 60px rgba(0,0,0,.25);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;}',
      '#psi-gate h2{margin:0 0 6px;font-size:20px;color:#0f172a;}',
      '#psi-gate .psi-sub{color:#64748b;font-size:13px;margin-bottom:18px;line-height:1.6;}',
      '#psi-gate label{display:block;font-size:12px;color:#475569;margin:12px 0 4px;}',
      '#psi-gate input,#psi-gate select{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;}',
      '#psi-gate .psi-btn{width:100%;margin-top:18px;padding:11px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:15px;font-weight:600;cursor:pointer;}',
      '#psi-gate .psi-btn:disabled{opacity:.6;cursor:wait;}',
      '#psi-gate .psi-btn-secondary{background:#fff;color:#334155;border:1px solid #cbd5e1;margin-left:0;margin-top:10px;}',
      '#psi-gate .psi-btn-secondary:hover{background:#f8fafc;}',
      '#psi-gate .psi-err{color:#dc2626;font-size:13px;margin-top:10px;min-height:18px;}',
      '#psi-gate .psi-demo{margin-top:16px;border-top:1px dashed #e2e8f0;padding-top:14px;}',
      '#psi-gate .psi-demo b{font-size:12px;color:#475569;}',
      '#psi-gate .psi-demo button{display:block;width:100%;text-align:left;margin-top:8px;padding:8px 10px;border:1px solid #e2e8f0;background:#f8fafc;border-radius:8px;cursor:pointer;font-size:12.5px;color:#334155;}',
      '#psi-gate .psi-demo button:hover{border-color:#2563eb;background:#eff6ff;}',
      '#psi-gate .psi-mode{display:inline-block;font-size:11px;padding:3px 8px;border-radius:999px;margin-bottom:10px;}',
      '#psi-gate .psi-mode.mock{background:#fef3c7;color:#92400e;}',
      '#psi-gate .psi-mode.cloud{background:#dcfce7;color:#166534;}',
      '#psi-status{position:fixed;right:14px;bottom:14px;z-index:99998;display:flex;align-items:center;gap:8px;background:#0f172a;color:#e2e8f0;font-size:12px;padding:8px 12px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);font-family:system-ui,sans-serif;}',
      '#psi-status .dot{width:8px;height:8px;border-radius:50%;background:#94a3b8;}',
      '#psi-status.ok .dot{background:#22c55e;}',
      '#psi-status.busy .dot{background:#f59e0b;animation:psiPulse 1s infinite;}',
      '#psi-status.err .dot{background:#ef4444;}',
      '#psi-status button{border:0;background:transparent;color:#93c5fd;cursor:pointer;font-size:12px;padding:0 4px;}',
      '@keyframes psiPulse{50%{opacity:.3;}}',
      '#psi-mock-ribbon{position:fixed;left:0;right:0;top:0;z-index:99997;background:#f59e0b;color:#1f2937;font-size:12px;line-height:1.5;text-align:center;padding:5px 12px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.15);}',
      'body.psi-mock-mode{padding-top:30px;}',
      '#psi-dealer-banner{display:none;position:fixed;top:0;left:0;right:0;z-index:99997;background:#fef3c7;color:#92400e;font-size:13px;padding:8px 16px;text-align:center;font-family:system-ui,sans-serif;}',
      'body.role-dealer #psi-dealer-banner{display:block;}',
      'body.role-dealer .edit-only{display:none!important;}',
      'body.role-dealer table input,body.role-dealer table select,body.role-dealer table button{pointer-events:none;}',
      'body.role-dealer [data-tab="supply"],body.role-dealer [data-tab="retail"],body.role-dealer [data-tab="import"]{display:none!important;}'
    ].join('\n');
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  function buildGate() {
    gateEl = document.createElement('div');
    gateEl.id = 'psi-gate';
    var modeLabel = MODE === 'mock'
      ? '<span class="psi-mode mock">本地演示模式 · 非真实云端</span>'
      : '<span class="psi-mode cloud">Supabase 云端模式</span>';
    gateEl.innerHTML =
      '<div class="psi-card">' +
      '<h2>PSI 库存看板</h2>' +
      '<div class="psi-sub">当前仅开放管理员和国代口径账号编辑；访客可免登录只读查看，不能录入或修改数据。</div>' +
      modeLabel +
      '<form id="psi-login-form">' +
      '<label>邮箱</label><input id="psi-email" type="email" autocomplete="username" placeholder="name@company.com">' +
      '<label>密码</label><input id="psi-password" type="password" autocomplete="current-password" placeholder="••••••••">' +
      '<button class="psi-btn" id="psi-login-btn" type="submit">登录</button>' +
      ((MODE === 'mock' || MODE === 'supabase') ? '<button class="psi-btn psi-btn-secondary" id="psi-guest-btn" type="button">访客模式（仅查看，无需登录）</button>' : '') +
      '<div class="psi-err" id="psi-err"></div>' +
      '</form>' +
      '<div id="psi-picker" style="display:none">' +
      '<label>选择要查看的客户</label>' +
      '<select id="psi-customer-select"></select>' +
      '<button class="psi-btn" id="psi-picker-btn" type="button">进入看板</button>' +
      '<div class="psi-err" id="psi-picker-err"></div>' +
      '</div>' +
      (MODE === 'mock'
        ? '<div class="psi-demo"><b>演示账号（点击填充，仅本地模拟）</b>' +
          DEMO_ACCOUNTS.map(function (a) {
            return '<button type="button" data-email="' + a.email + '">' +
              a.displayName + ' · ' + a.email + '</button>';
          }).join('') + '</div>'
        : '<div class="psi-demo"><b>测试账号由初始化脚本创建</b><br>见 README「测试账号」。</div>') +
      '</div>';
    document.body.appendChild(gateEl);

    var form = gateEl.querySelector('#psi-login-form');
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var btn = gateEl.querySelector('#psi-login-btn');
      btn.disabled = true;
      setGateError('');
      try {
        await loginWith(
          gateEl.querySelector('#psi-email').value.trim(),
          gateEl.querySelector('#psi-password').value
        );
      } catch (err) {
        setGateError(err.message || String(err));
      } finally {
        btn.disabled = false;
      }
    });
    var guestBtn = gateEl.querySelector('#psi-guest-btn');
    if (guestBtn) guestBtn.addEventListener('click', async function () {
      guestBtn.disabled = true;
      setGateError('');
      try {
        await enterGuest();
      } catch (err) {
        setGateError(err.message || String(err));
      } finally {
        guestBtn.disabled = false;
      }
    });
    gateEl.querySelectorAll('.psi-demo button').forEach(function (b) {
      b.addEventListener('click', function () {
        gateEl.querySelector('#psi-email').value = b.dataset.email;
        gateEl.querySelector('#psi-password').value =
          (CFG.demo && CFG.demo.password) || '';
      });
    });
  }

  function setGateError(msg) {
    var el = gateEl && gateEl.querySelector('#psi-err');
    if (el) el.textContent = msg || '';
  }
  function hideGate() { if (gateEl) gateEl.style.display = 'none'; }
  function showGate() {
    if (gateEl) {
      gateEl.style.display = 'flex';
      gateEl.querySelector('#psi-login-form').style.display = 'block';
      gateEl.querySelector('#psi-picker').style.display = 'none';
    }
  }

  function renderStatusBar() {
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.id = 'psi-status';
      document.body.appendChild(statusEl);
    }
    var roleText = { admin: '管理员', customer: '国代口径', dealer: '经销商', guest: '访客' }[session.role] || '';
    statusEl.innerHTML =
      '<span class="dot"></span><span id="psi-status-text">未连接</span>' +
      (isReadOnly() ? '' : '<button id="psi-sync-btn" title="立即同步">同步</button>') +
      '<button id="psi-logout-btn" title="退出登录">退出</button>';
    var syncBtn = statusEl.querySelector('#psi-sync-btn');
    if (syncBtn) syncBtn.onclick = syncNow;
    statusEl.querySelector('#psi-logout-btn').onclick = logout;
  }
  function setStatus(text, cls) {
    if (!statusEl) return;
    statusEl.className = cls || '';
    var el = statusEl.querySelector('#psi-status-text');
    if (el) el.textContent = text;
  }

  function addDealerBanner() {
    var b = document.createElement('div');
    b.id = 'psi-dealer-banner';
    b.textContent = '经销商只读视图：仅显示您的渠道库存与进货数据；如需门店零售/配货明细，请联系客户管理员。';
    document.body.appendChild(b);
  }

  function addMockRibbon() {
    if (MODE !== 'mock') return;
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    if (document.getElementById('psi-mock-ribbon')) return;
    var b = document.createElement('div');
    b.id = 'psi-mock-ribbon';
    b.textContent = '演示模式：数据仅保存在当前浏览器（localStorage），未上传云端，不代表真实客户数据。';
    if (document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(b);
    }
    if (document.body && document.body.classList) {
      document.body.classList.add('psi-mock-mode');
    }
  }

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------
  async function boot() {
    injectStyles();
    addDealerBanner();
    addMockRibbon();
    buildGate();

    // 包装 v3 的 save：本地写入后防抖同步
    if (typeof window.save === 'function') {
      var origSave = window.save;
      window.save = function () {
        var r = origSave.apply(this, arguments);
        schedulePush();
        return r;
      };
    }

    if (MODE === 'supabase') {
      if (!CFG.supabaseUrl || !CFG.supabaseAnonKey) {
        setGateError('未配置 SUPABASE_URL / SUPABASE_ANON_KEY，请复制 config.example.js 为 config.js 并填写。');
        return;
      }
      if (!window.supabase) {
        setGateError('Supabase 客户端未加载（可能离线或 CDN 被拦截）。');
        return;
      }
      sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
        auth: { persistSession: true, autoRefreshToken: true }
      });

      var saved = restoreSession();
      if (saved && saved.email && saved.role !== 'guest') {
        try {
          var userRes = await sb.auth.getUser();
          if (userRes.data && userRes.data.user) {
            session = saved;
            var profile = await loadProfile(userRes.data.user.id);
            session = Object.assign({}, saved, profile);
            if (session.role !== 'admin' && session.role !== 'customer') {
              throw new Error('当前阶段仅开放管理员和国代口径账号');
            }
            if (session.role === 'admin' && !session.customerId) {
              await showCustomerPicker();
              return;
            }
            activeCustomerId = session.customerId;
            saveSession();
            hideGate();
            renderStatusBar();
            setStatus('加载云端数据…', 'busy');
            await pullFromCloud(activeCustomerId);
            applyRoleView();
            setStatus('已连接云端', 'ok');
            startAutoRefresh();
            return;
          }
        } catch (e) {
          console.warn('会话恢复失败', e);
          clearSession();
        }
      }
      showGate();
      return;
    }

    // mock 模式：自动登录演示客户（可在登录页切换账号）
    var savedMock = restoreSession();
    if (savedMock) {
      session = savedMock;
      if (session.role !== 'admin' && session.role !== 'customer') {
        clearSession();
        showGate();
        return;
      }
      activeCustomerId = session.customerId;
      hideGate();
      renderStatusBar();
      var bundle = mockLoad(activeCustomerId);
      if (session.role === 'dealer') {
        var pool = bundle && Array.isArray(bundle.dealers) ? bundle.dealers : window.state.dealers;
        if (pool && pool.length && !pool.some(function (d) { return d.id === session.dealerId; })) {
          session.dealerId = pool[0].id;
          saveSession();
        }
      }
      if (bundle) hydrateFromBundle(bundle);
      else mockSave(activeCustomerId, currentBundle());
      applyRoleView();
      setStatus('演示模式（本地）', 'ok');
      startAutoRefresh();
    } else {
      // 不自动登录，展示账号选择；v3 已在本地生成示例数据，登录后会写入 mock 云端
      showGate();
    }
  }

  // 暴露调试接口
  window.PSI = {
    mode: MODE,
    login: loginWith,
    logout: logout,
    syncNow: syncNow,
    refreshNow: function () { return refreshFromCloud('manual'); },
    getSession: function () { return session; },
    getCustomerId: function () { return activeCustomerId; },
    // 供批次/审计模块使用的底层句柄（仅公开 anon 客户端与当前会话，不含任何密钥）
    db: {
      sb: function () { return sb; },
      cid: function () { return activeCustomerId; },
      session: function () { return session; },
      mode: MODE,
      isMock: function () { return MODE === 'mock'; },
      isReadOnly: isReadOnly,
      push: function (cid) {
        if (isReadOnly()) throw new Error('read-only session cannot push');
        return pushToCloud(cid || activeCustomerId);
      },
      pull: function (cid) { return pullFromCloud(cid || activeCustomerId); },
      snapshot: snapshotBundle,
      diff: diffBundle,
      flush: function () {
        if (isReadOnly()) throw new Error('read-only session cannot flush');
        return flushNow();
      },
      rollbackBatch: function () {
        if (isReadOnly()) throw new Error('read-only session cannot rollback');
        return rollbackBatch.apply(null, arguments);
      },
      cleanBiz: cleanBiz,
      bizEqual: bizEqual,
      extOf: extOf
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
