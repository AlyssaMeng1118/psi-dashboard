/* =============================================================================
 * psi-batches.js — 导入批次、可回滚快照、审计日志
 *
 * 职责：
 *  1) 每次导入 / 手动删除生成一个批次（import_batches），逐行记录 before/after 快照；
 *  2) 提供按批次撤销（rollback）的“冲突感知”规划，避免误删后续批次的更新；
 *  3) 删除、撤销、导入写审计日志（audit_logs）。
 *
 * 设计口径（重要）：
 *  - 新增行(insert)：仅当当前行与导入后快照一致时才删除；若后续被改过则记为冲突并跳过。
 *  - 更新行(update)：仅当当前值仍等于该批次 after 快照时，才恢复 before；
 *    若后续批次已改（当前≠after）或行已被删除，则跳过并报冲突，不覆盖历史更新。
 *  - 删除行(delete)：仅当当前已不存在时才恢复 before；若已被重建/编辑则跳过。
 *  - 撤销只处理“本批次写入的行”，绝不按 SKU/PI 等业务键批量删除其它批次的数据。
 *
 * 云端：依赖 0007 迁移（items / rolled_back_* / audit.batch_id / 批次 update RLS）。
 *      若迁移尚未执行，会自动降级：快照写入 summary.snapshots，审计 batch_id 写入 payload，
 *      功能仍可在本地演示模式运行；但云端回滚状态字段需要迁移后才完整。
 * 演示模式：localStorage 按 customer_id 隔离，仅用于本地演示，不代表云端。
 * ========================================================================== */
(function () {
  var W = (typeof window !== 'undefined') ? window : globalThis;

  function db() { return (W.PSI && W.PSI.db) || null; }
  function cid() { var d = db(); return d ? d.cid() : null; }
  function sb() { var d = db(); return d ? d.sb() : null; }
  function session() { var d = db(); return d ? d.session() : null; }
  function isMock() { var d = db(); return d ? d.isMock() : true; }
  function actorId() {
    var s = session();
    if (!s) return null;
    return s.id || s.userId || (s.user && s.user.id) || null;
  }

  /* ---------------- 纯函数：行键 / 业务一致性 / 回滚规划 ---------------- */

  // 不同表的稳定行键。allocations（库存）本地可能没有 id，用 sku|store 业务键。
  function rowKey(table, row) {
    if (!row) return '';
    if (table === 'allocations') {
      return String(row.sku || '') + '||' + String(row.store || '');
    }
    return String(row.id || '');
  }

  // 比较业务字段是否一致；忽略同步/时间戳/软删等易变字段，避免“仅时间戳变化”被误判为冲突。
  var VOLATILE = ['updated', 'syncAt', 'sync_at', 'deleted', 'deletedAt', 'deleted_at',
    '_lastBatch', '_batchId', 'createdAt', 'created_at'];
  function sameBusiness(a, b) {
    if (!a || !b) return false;
    var va = JSON.parse(JSON.stringify(a));
    var vb = JSON.parse(JSON.stringify(b));
    VOLATILE.forEach(function (k) { delete va[k]; delete vb[k]; });
    return JSON.stringify(va) === JSON.stringify(vb);
  }

  /**
   * 计算回滚动作。
   * @param {Array} items 批次快照 [{table,rowId,op,before,after}]
   * @param {Function} getRow (table,key) => 当前行或 null
   * @returns {{actions:Array, conflicts:Array}}
   *   action: {idx,type:'remove'|'restore'|'replace',row,before,reason}
   *   conflict: {idx,table,rowId,op,reason,detail}
   */
  function planRollback(items, getRow) {
    var actions = [];
    var conflicts = [];
    (items || []).forEach(function (it, idx) {
      var key = it.rowId || rowKey(it.table, it.after || it.before);
      var cur = getRow ? getRow(it.table, key) : null;
      if (it.op === 'insert') {
        if (!cur) {
          actions.push({ idx: idx, type: 'skip', reason: 'already_removed' });
        } else if (sameBusiness(cur, it.after)) {
          actions.push({ idx: idx, type: 'remove', row: cur, key: key });
        } else {
          conflicts.push({ idx: idx, table: it.table, rowId: key, op: 'insert',
            reason: 'modified_after_import', detail: '该行在导入后又被修改，为避免覆盖后续改动已跳过' });
        }
      } else if (it.op === 'update') {
        if (!cur) {
          conflicts.push({ idx: idx, table: it.table, rowId: key, op: 'update',
            reason: 'row_deleted_later', detail: '该行已被后续操作删除，不能直接恢复' });
        } else if (sameBusiness(cur, it.after)) {
          actions.push({ idx: idx, type: 'replace', row: cur, before: it.before, key: key });
        } else if (sameBusiness(cur, it.before)) {
          actions.push({ idx: idx, type: 'skip', reason: 'already_before' });
        } else {
          conflicts.push({ idx: idx, table: it.table, rowId: key, op: 'update',
            reason: 'modified_after_import', detail: '该行在本批次之后又被修改，为避免覆盖后续更新已跳过' });
        }
      } else if (it.op === 'delete') {
        if (!cur) {
          actions.push({ idx: idx, type: 'restore', before: it.before, key: key });
        } else {
          conflicts.push({ idx: idx, table: it.table, rowId: key, op: 'delete',
            reason: 'already_restored_or_edited', detail: '该行已被恢复或重新编辑，为避免误删已跳过' });
        }
      } else {
        conflicts.push({ idx: idx, table: it.table, rowId: key, op: it.op,
          reason: 'unknown_op', detail: '未知操作类型，已跳过' });
      }
    });
    return { actions: actions, conflicts: conflicts };
  }

  /* ---------------- 本地演示存储 ---------------- */

  function lsKey(kind) { return 'psi_' + kind + '_' + (cid() || 'anon'); }
  function readLocal(kind) {
    try { return JSON.parse(W.localStorage.getItem(lsKey(kind)) || '[]'); }
    catch (e) { return []; }
  }
  function writeLocal(kind, arr) {
    try { W.localStorage.setItem(lsKey(kind), JSON.stringify(arr)); } catch (e) {}
  }

  function genId() {
    return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }

  // 云端列缺失时的降级标记（进程内缓存）
  var itemsColumnOk = null;
  var batchIdColumnOk = null;

  function isUndefinedColumn(err, col) {
    var m = err && (err.message || '') + ' ' + (err.code || '');
    return new RegExp('column .*' + col + '.*(does not exist|不存在)|42703', 'i').test(m);
  }

  /* ---------------- 批次 CRUD ---------------- */

  async function createBatch(kind, filename, summary) {
    if (W.PSI && typeof W.PSI.isReadOnly==='function' && W.PSI.isReadOnly()) throw new Error('只读访客不能执行该操作');

    var c = cid();
    var now = new Date().toISOString();
    var row = {
      id: genId(),
      customer_id: c,
      kind: kind || 'supply',
      filename: filename || '',
      total_rows: 0, ok_rows: 0, failed_rows: 0,
      status: 'processing',
      summary: summary || {},
      items: [],
      created_by: actorId(),
      created_at: now
    };
    if (!isMock() && sb() && c) {
      var payload = Object.assign({}, row);
      if (itemsColumnOk === false) delete payload.items;
      var res = await sb().from('import_batches').insert(payload).select('id').single();
      if (res.error) {
        if (isUndefinedColumn(res.error, 'items')) {
          itemsColumnOk = false;
          delete payload.items;
          var retry = await sb().from('import_batches').insert(payload).select('id').single();
          if (retry.error) throw retry.error;
          row.id = retry.data.id;
        } else {
          throw res.error;
        }
      } else {
        row.id = res.data.id;
        itemsColumnOk = true;
      }
    } else {
      var all = readLocal('batches');
      all.unshift(row);
      writeLocal('batches', all);
    }
    return row;
  }

  async function finalizeBatch(id, items, counts) {
    if (W.PSI && typeof W.PSI.isReadOnly==='function' && W.PSI.isReadOnly()) throw new Error('只读访客不能执行该操作');

    var c = cid();
    var summary = Object.assign({}, counts && counts.summary ? counts.summary : {});
    var patch = {
      total_rows: counts.total,
      ok_rows: counts.ok,
      failed_rows: counts.failed,
      status: counts.failed > 0 ? 'failed' : 'completed',
      summary: summary
    };
    // 快照同时写入 items 列（0007）与 summary.snapshots（兼容未迁移）
    summary.snapshots = items || [];
    if (!isMock() && sb() && c) {
      var full = Object.assign({ items: items || [] }, patch);
      if (itemsColumnOk === false) delete full.items;
      var res = await sb().from('import_batches').update(full).eq('id', id).eq('customer_id', c);
      if (res.error) {
        if (isUndefinedColumn(res.error, 'items')) {
          itemsColumnOk = false;
          delete full.items;
          var retry = await sb().from('import_batches').update(full).eq('id', id).eq('customer_id', c);
          if (retry.error) throw retry.error;
        } else {
          throw res.error;
        }
      }
    } else {
      var all = readLocal('batches');
      var b = all.find(function (x) { return x.id === id; });
      if (b) {
        Object.assign(b, patch);
        b.items = items || [];
      }
      writeLocal('batches', all);
    }
    return true;
  }

  async function listBatches(limit) {
    var c = cid();
    if (!isMock() && sb() && c) {
      var res = await sb().from('import_batches')
        .select('id,kind,filename,total_rows,ok_rows,failed_rows,status,summary,items,created_at,rolled_back_at,rolled_back_by,rolled_back_note')
        .eq('customer_id', c)
        .order('created_at', { ascending: false })
        .limit(limit || 50);
      if (res.error) throw res.error;
      return res.data || [];
    }
    return readLocal('batches').slice(0, limit || 50);
  }

  async function markRolledBack(id, note) {
    if (W.PSI && typeof W.PSI.isReadOnly==='function' && W.PSI.isReadOnly()) throw new Error('只读访客不能执行该操作');

    var c = cid();
    var now = new Date().toISOString();
    var patch = {
      status: 'rolled_back',
      rolled_back_at: now,
      rolled_back_by: actorId(),
      rolled_back_note: note || ''
    };
    if (!isMock() && sb() && c) {
      var res = await sb().from('import_batches').update(patch).eq('id', id).eq('customer_id', c);
      if (res.error) throw res.error;
    } else {
      var all = readLocal('batches');
      var b = all.find(function (x) { return x.id === id; });
      if (b) Object.assign(b, patch);
      writeLocal('batches', all);
    }
    return true;
  }

  /* ---------------- 审计日志 ---------------- */

  async function audit(action, entity, entityId, payload, batchId) {
    if (W.PSI && typeof W.PSI.isReadOnly==='function' && W.PSI.isReadOnly()) throw new Error('只读访客不能执行该操作');

    var c = cid();
    var row = {
      customer_id: c,
      actor_id: actorId(),
      action: action,
      entity: entity || null,
      entity_id: entityId != null ? String(entityId) : null,
      payload: Object.assign({ batch_id: batchId || null }, payload || {})
    };
    if (!isMock() && sb() && c) {
      var full = Object.assign({ batch_id: batchId || null }, row);
      if (batchIdColumnOk === false) delete full.batch_id;
      var res = await sb().from('audit_logs').insert(full);
      if (res.error) {
        if (isUndefinedColumn(res.error, 'batch_id')) {
          batchIdColumnOk = false;
          delete full.batch_id;
          var retry = await sb().from('audit_logs').insert(full);
          if (retry.error) console.warn('[audit] 写入失败', retry.error.message);
        } else {
          console.warn('[audit] 写入失败', res.error.message);
        }
      }
    } else {
      var logs = readLocal('audit');
      logs.unshift(Object.assign({ id: genId(), created_at: new Date().toISOString() }, row));
      writeLocal('audit', logs.slice(0, 500));
    }
    return true;
  }

  async function listAudit(limit) {
    var c = cid();
    if (!isMock() && sb() && c) {
      var res = await sb().from('audit_logs')
        .select('id,action,entity,entity_id,payload,created_at,actor_id')
        .eq('customer_id', c)
        .order('created_at', { ascending: false })
        .limit(limit || 50);
      if (res.error) throw res.error;
      return res.data || [];
    }
    return readLocal('audit').slice(0, limit || 50);
  }

  var api = {
    rowKey: rowKey,
    sameBusiness: sameBusiness,
    planRollback: planRollback,
    createBatch: createBatch,
    finalizeBatch: finalizeBatch,
    listBatches: listBatches,
    markRolledBack: markRolledBack,
    audit: audit,
    listAudit: listAudit
  };

  if (W.PSI) W.PSI.batches = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
