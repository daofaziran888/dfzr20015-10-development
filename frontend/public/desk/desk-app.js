/**
 * 手机端代班签收界面层：把 delegation-core 的状态流转渲染到 /desk/index.html。
 * 所有写操作都经过 core → desk-store 落盘 → 全量重渲染，窗口暴露 FieldDesk API
 * 供自动化核对 / 自检调用。
 */
import { $ } from './client.js'
import { loadDeskState, saveDeskState } from './desk-store.js'
import * as C from './delegation-core.js'

const STATUS_TEXT = {
  queued: '在途 · 待恢复',
  preparing: '在途 · 接班人准备中',
  received: '已接收',
  held: '未纳入本次确认 · 待补办',
  blocked: '范围拦截',
  confirmed: '已确认',
}

let state = null
let readyResolve
const ready = new Promise((resolve) => {
  readyResolve = resolve
})
let submitPoint = null

function deskNotify(message, error = false) {
  const out = $("desk-status")
  if (!out) return
  out.textContent = message
  out.classList.toggle('error', error)
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class' || key === 'className') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'html') node.innerHTML = value
    else if (key === 'dataset') Object.assign(node.dataset, value)
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (key === 'type' || key === 'id' || key === 'href' || key === 'value' || key === 'for' || key === 'role' || key === 'aria-label' || key === 'title') {
      node.setAttribute(key, value)
    } else if (value === true) node.setAttribute(key, '')
    else node.setAttribute(key, String(value))
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function clear(node) {
  node.replaceChildren()
}

function fmtTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
}

function coordText(point) {
  return point
    ? `${Number(point.lat).toFixed(5)}, ${Number(point.lon).toFixed(5)}（±${Math.round(point.accuracy || 0)} 米）`
    : '尚未定位'
}

function badge(text, tone = '') {
  return h('span', { class: `badge badge-${tone}`, text })
}

function actionButton(label, action, dataset = {}, opts = {}) {
  return h(
    'button',
    {
      type: opts.type || 'button',
      class: `btn-small ${opts.secondary ? 'secondary' : 'primary'}`,
      dataset: { action, ...dataset },
      disabled: opts.disabled || false,
    },
    label,
  )
}

async function persist() {
  state.updatedAt = new Date().toISOString()
  await saveDeskState(state)
}

async function runAction(btn, fn) {
  if (btn) {
    if (btn.disabled) return
    btn.disabled = true
    btn.setAttribute('aria-busy', 'true')
  }
  try {
    await fn()
  } catch (err) {
    deskNotify(err.message || '操作失败', true)
  } finally {
    if (btn) {
      btn.disabled = false
      btn.removeAttribute('aria-busy')
    }
  }
}

/* ---------------- 渲染：任务派发 ---------------- */

function renderTasks() {
  const box = $("task-list")
  clear(box)
  for (const task of state.tasks) {
    const receipt = state.receipts.find(
      (r) => r.taskId === task.id && r.status === '已签收',
    )
    const card = h('article', {
      class: 'task-card',
      dataset: { taskId: task.id, taskCode: task.code, status: task.status },
    },
      h('div', { class: 'card-title-row' },
        h('strong', { class: 'card-title', text: task.title }),
        badge(task.status, receipt ? 'ok' : 'warn'),
      ),
      h('p', { class: 'card-meta', text: `编号 ${task.code} · 日期 ${task.date} · 地块 ${task.plot}（${task.plotCode}）` }),
      h('p', { class: 'card-note', text: task.content }),
      h('p', { class: 'card-meta' },
        '原接单人 / 采集者：',
        h('strong', { text: task.originalAssignee }),
        receipt ? h('span', { class: 'inline-sep' }, `｜代班签收人：${receipt.substituteName}（${receipt.receiptId}）`) : null,
      ),
      h('div', { class: 'card-actions' },
        actionButton('打开提交页', 'open-submit', { taskId: task.id }),
        receipt
          ? actionButton('查看代班凭据', 'goto-receipt', { receiptId: receipt.receiptId }, { secondary: true })
          : actionButton('办理代班签收', 'goto-delegate', { taskId: task.id }, { secondary: true }),
      ),
    )
    box.append(card)
  }
}

/* ---------------- 渲染：代班凭据 ---------------- */

function fillTaskSelect(selectId, selectedId) {
  const select = $(selectId)
  const prev = selectedId || select.value
  clear(select)
  for (const task of state.tasks) {
    select.append(h('option', { value: task.id, text: `${task.title}（${task.date} · ${task.plot}）` }))
  }
  if (prev && [...select.options].some((o) => o.value === prev)) select.value = prev
}

function renderDelegateScopePreview() {
  const task = C.findTask(state, $("delegate-task").value) || state.tasks[0]
  const box = $("delegate-scope-preview")
  clear(box)
  if (!task) return
  box.append(
    h('span', { class: 'scope-chip', text: `任务：${task.title}（${task.code}）` }),
    h('span', { class: 'scope-chip', text: `日期：${task.date}` }),
    h('span', { class: 'scope-chip', text: `地块：${task.plot}（${task.plotCode}）` }),
    h('p', { class: 'hint', text: '凭据一旦签发即严格限定以上三元组；其他任务、日期或地块的材料不能用它确认。' }),
  )
}

function renderReceiptCard() {
  const box = $("receipt-card")
  clear(box)
  const receipt =
    state.receipts
      .filter((r) => r.status === '已签收')
      .sort((a, b) => String(b.signedAt || '').localeCompare(String(a.signedAt || '')))[0] ||
    state.receipts.slice(-1)[0]
  if (!receipt) {
    box.append(h('div', { class: 'empty-hint', text: '尚未办理代班。选择东垄巡检任务、接班人李四，点击「办理代班」即可签发代班签收凭据。' }))
    return
  }
  const signed = receipt.status === '已签收'
  const card = h('article', {
    class: `receipt-card ${signed ? 'is-signed' : 'is-issued'}`,
    dataset: { receiptId: receipt.receiptId, status: receipt.status },
  },
    h('div', { class: 'receipt-head' },
      h('h3', { text: '代班签收凭据' }),
      badge(signed ? '已签收' : '已签发 · 待签收', signed ? 'ok' : 'warn'),
    ),
    h('dl', { class: 'receipt-grid' },
      receiptRow('凭据编号', receipt.receiptId),
      receiptRow('凭据码', receipt.credentialCode),
      receiptRow('指定任务', `${receipt.taskTitle}（${receipt.taskCode}）`),
      receiptRow('指定日期', receipt.scope.date),
      receiptRow('指定地块', `${receipt.scope.plot}（${receipt.scope.plotCode}）`),
      receiptRow('原接单人', receipt.originalAssignee),
      receiptRow('接班人 / 代班人', receipt.substituteName),
      receiptRow('签发时间', fmtTime(receipt.issuedAt)),
      receiptRow('签收时间', signed ? fmtTime(receipt.signedAt) : '—'),
    ),
    h('div', { class: 'receipt-perms' },
      h('strong', { text: '凭据权限：' }),
      h('ul', null, ...receipt.permissions.map((p) => h('li', { text: p }))),
      h('strong', { text: '范围限制：' }),
      h('ul', { class: 'limits' }, ...receipt.limits.map((p) => h('li', { text: p }))),
    ),
    h('div', { class: 'card-actions' },
      actionButton('打开该任务提交页', 'open-submit', { taskId: receipt.taskId }),
      signed
        ? actionButton('入口一：凭凭据确认在途材料', 'confirm-scope', { receiptId: receipt.receiptId })
        : actionButton('接班人签收', 'sign-receipt', { receiptId: receipt.receiptId }),
    ),
  )
  box.append(card)
}

function receiptRow(label, value) {
  return [h('dt', { text: label }), h('dd', { text: String(value ?? '—') })]
}

function renderReceiptList() {
  const box = $("receipt-list")
  clear(box)
  if (state.receipts.length === 0) {
    box.append(h('p', { class: 'empty-hint', text: '暂无签收凭据。' }))
    return
  }
  for (const r of [...state.receipts].reverse()) {
    box.append(h('article', { class: 'mini-card', dataset: { receiptId: r.receiptId } },
      h('strong', { text: `${r.receiptId} · ${r.taskTitle} · ${r.scope.date} · ${r.scope.plot}` }),
      h('p', { class: 'card-meta', text: `${r.credentialCode}｜${r.originalAssignee} → ${r.substituteName}｜${r.status}` }),
    ))
  }
}

/* ---------------- 渲染：提交页 ---------------- */

function currentSubmitTask() {
  return C.findTask(state, $("submit-task").value) || state.tasks[0]
}

function renderSubmitBanner() {
  const task = currentSubmitTask()
  const box = $("submit-credential-banner")
  const badgeBox = $("submit-task-badge")
  badgeBox.textContent = task ? task.title : ''
  clear(box)
  if (!task) return
  const scope = C.scopeFromTask(task)
  const receipt = C.activeReceiptFor(state, scope)
  if (receipt) {
    box.classList.add('ok')
    box.classList.remove('warn')
    box.append(
      h('strong', { text: `✓ 代班凭据 ${receipt.receiptId}（${receipt.credentialCode}）已签收` }),
      h('p', { text: `授权提交范围：${receipt.scopeLabel}；办理人：接班人 ${receipt.substituteName}。提交记录中采集人按表单署名保留，接手办理人记为 ${receipt.substituteName}。` }),
    )
  } else {
    box.classList.add('warn')
    box.classList.remove('ok')
    box.append(
      h('strong', { text: `该任务暂无代班签收凭据` }),
      h('p', { text: `范围「${C.scopeLabel(scope)}」。若由原接单人 ${task.originalAssignee} 本人提交，可直接以原采集人身份办理；若由接班人代班，需先在「代班签收」签发只覆盖本任务/日期/地块的凭据。` }),
    )
  }
}

function onSubmitTaskChange() {
  const task = currentSubmitTask()
  const collector = $("submit-collector")
  const receipt = task ? C.activeReceiptFor(state, C.scopeFromTask(task)) : null
  if (receipt) collector.value = receipt.substituteName
  else if (task) collector.value = task.originalAssignee
  submitPoint = null
  $("submit-location").textContent = coordText(null)
  renderSubmitBanner()
  renderSubmitMaterials()
}

function renderSubmitMaterials() {
  const task = currentSubmitTask()
  const box = $("submit-material-list")
  clear(box)
  if (!task) return
  const items = state.materials.filter((m) => m.taskId === task.id)
  if (items.length === 0) {
    box.append(h('p', { class: 'empty-hint', text: '该任务暂无在途材料；可直接填写上方表单提交。' }))
    return
  }
  for (const m of items) box.append(renderMaterialCard(m, { compact: true }))
}

/* ---------------- 渲染：队列 / 材料卡片 ---------------- */

function lifecycleTone(lifecycle) {
  if (lifecycle === 'confirmed') return 'ok'
  if (lifecycle === 'held' || lifecycle === 'blocked') return 'warn'
  return 'info'
}

function renderMaterialCard(m, { compact = false } = {}) {
  const card = h('article', {
    class: `material-card lifecycle-${m.lifecycle}`,
    dataset: {
      materialId: m.materialId,
      collector: m.collectorName,
      status: m.lifecycle,
      taskId: m.taskId,
    },
  },
    h('div', { class: 'card-title-row' },
      h('strong', { class: 'card-title', text: m.title }),
      badge(STATUS_TEXT[m.lifecycle] || m.lifecycle, lifecycleTone(m.lifecycle)),
    ),
    h('p', { class: 'card-meta', text: `${m.taskTitle} · ${m.date} · 地块 ${m.plot}｜材料号 ${m.materialId}｜去重键 ${m.dedupeKey}` }),
    h('p', { class: 'card-meta' },
      '采集人：', h('strong', { class: 'collector-name', text: m.collectorName }),
      m.recordId ? h('span', { class: 'inline-sep' }, `｜确认记录 ${m.recordId}`) : null,
    ),
    m.note ? h('p', { class: 'card-note', text: m.note }) : null,
    compact && m.point ? h('p', { class: 'card-meta', text: `定位 ${coordText(m.point)}` }) : null,
    h('p', { class: 'ack-line' },
      '接收回执：',
      h('code', { text: m.receiveReceipt?.ackNo || '—' }),
      `（${fmtTime(m.receiveReceipt?.receivedAt)} · ${m.receiveReceipt?.channel || m.channel}）`,
    ),
    m.holdReason ? h('p', { class: 'hold-reason', text: `待办说明：${m.holdReason}` }) : null,
  )

  const actions = h('div', { class: 'card-actions' })
  if (m.lifecycle === 'confirmed') {
    actions.append(actionButton('重放该巡检（验证幂等）', 'replay', { recordId: m.recordId }))
    const rec = state.records.find((r) => r.recordId === m.recordId)
    if (rec) {
      card.append(h('p', { class: 'card-meta confirmation-line' },
        '确认结果：', h('code', { text: rec.confirmationId }),
        `｜接手办理人 ${rec.handledByName}｜重放拦截 ${rec.replayCount || 0} 次`,
      ))
    }
  } else if (m.lifecycle === 'preparing') {
    actions.append(actionButton('提交这份在途材料', 'submit-material', { materialId: m.materialId }))
    actions.append(actionButton('采集人本人补办', 'makeup', { materialId: m.materialId }, { secondary: true }))
  } else {
    actions.append(actionButton('恢复提交（代班通道）', 'resume', { materialId: m.materialId }))
    actions.append(actionButton('原采集人本人补办', 'makeup', { materialId: m.materialId }, { secondary: true }))
  }
  card.append(actions)
  return card
}

function renderQueue() {
  const box = $("queue-list")
  clear(box)
  const items = [...state.materials].sort((a, b) =>
    String(a.createdAt).localeCompare(String(b.createdAt)),
  )
  if (items.length === 0) {
    box.append(h('p', { class: 'empty-hint', text: '本机队列暂无材料。' }))
    return
  }
  for (const m of items) box.append(renderMaterialCard(m))
}

function renderEvents() {
  const box = $("event-log")
  clear(box)
  const events = [...state.events].reverse().slice(0, 60)
  if (events.length === 0) {
    box.append(h('p', { class: 'empty-hint', text: '暂无日志。' }))
    return
  }
  for (const e of events) {
    box.append(h('div', { class: `event-line event-${e.type}` },
      h('span', { class: 'event-time', text: fmtTime(e.at) }),
      h('span', { class: 'event-type', text: e.type }),
      h('span', { class: 'event-msg', text: e.message }),
    ))
  }
}

/* ---------------- 渲染：确认记录 + 核对报告 ---------------- */

function renderRecords() {
  const box = $("record-list")
  clear(box)
  if (state.records.length === 0) {
    box.append(h('p', { class: 'empty-hint', text: '还没有已确认记录。完成代班签收与材料提交后，这里会列出唯一有效记录。' }))
    return
  }
  for (const r of [...state.records].sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))) {
    box.append(h('article', {
      class: 'record-card',
      dataset: { recordId: r.recordId, dedupeKey: r.dedupeKey, collector: r.collectorName, handler: r.handledByName, status: r.status },
    },
      h('div', { class: 'card-title-row' },
        h('strong', { class: 'card-title', text: r.title }),
        badge(r.status, 'ok'),
      ),
      h('p', { class: 'card-meta', text: `确认号 ${r.confirmationId}｜记录号 ${r.recordId}｜材料 ${r.materialId}` }),
      h('p', { class: 'card-meta', text: `${r.taskTitle} · ${r.date} · 地块 ${r.plot}｜来源入口 ${r.entry}｜提交时间 ${fmtTime(r.submittedAt)}` }),
      h('p', { class: 'name-line' },
        '采集人：', h('strong', { class: 'collector-name', text: r.collectorName }),
        '　｜　接手 / 代班办理人：', h('strong', { class: 'handler-name', text: r.handledByName }),
      ),
      r.receiptId ? h('p', { class: 'card-meta', text: `代班凭据 ${r.receiptId}（${r.receiptCode}）` }) : h('p', { class: 'card-meta', text: '办理方式：原采集人本人补办' }),
      r.note ? h('p', { class: 'card-note', text: r.note }) : null,
      h('div', { class: 'card-actions' },
        actionButton('重放同一份巡检', 'replay', { recordId: r.recordId }, { secondary: true }),
      ),
    ))
  }
}

function renderVerify() {
  const report = C.verifyScenario(state)
  const box = $("verify-report")
  clear(box)
  box.classList.toggle('pass', report.allPass)
  box.classList.toggle('partial', !report.allPass)

  box.append(h('p', {
    class: `verify-conclusion ${report.allPass ? 'pass' : 'pending'}`,
    dataset: { check: 'conclusion', allPass: String(report.allPass) },
    text: report.conclusion,
  }))

  const facts = h('div', { class: 'verify-facts' })
  facts.append(
    fact('唯一范围确认结果', report.scopeConfirmation?.confirmationId || '尚未生成', 'scope-confirmation-id'),
    fact('代班凭据', report.receipt ? `${report.receipt.receiptId} · ${report.receipt.scopeLabel}` : '尚未签发', 'receipt-id'),
    fact('田边观察仍需办理人', report.tianbian.stillNeedsHandlingBy || '已办理', 'tianbian-owner'),
    fact('重放拦截次数', String(report.replayBlockedCount), 'replay-blocked-count'),
  )
  box.append(facts)

  const collectorBox = h('div', { class: 'collector-check', dataset: { check: 'two-collectors' } },
    h('strong', { text: '东垄任务两位采集者：' }),
    ...(report.collectors.length
      ? report.collectors.map((c) => h('span', { class: 'collector-chip', dataset: { collectorName: c.name }, text: c.name }))
      : [h('span', { class: 'muted', text: '暂无确认记录' })]),
  )
  box.append(collectorBox)

  if (report.donglongRecords.length) {
    const table = h('div', { class: 'verify-table', dataset: { check: 'donglong-records' } })
    table.append(h('div', { class: 'verify-row verify-head' },
      h('span', { text: '确认号' }), h('span', { text: '来源材料' }), h('span', { text: '采集人' }), h('span', { text: '接手办理人' }), h('span', { text: '重放' })))
    for (const r of report.donglongRecords) {
      table.append(h('div', {
        class: 'verify-row',
        dataset: { recordId: r.recordId, collector: r.collectorName, handler: r.handledByName },
      },
        h('code', { text: r.confirmationId }),
        h('span', { text: r.materialId }),
        h('strong', { class: 'collector-name', text: r.collectorName }),
        h('strong', { class: 'handler-name', text: r.handledByName }),
        h('span', { text: String(r.replayCount) }),
      ))
    }
    box.append(table)
  }

  const checks = h('ul', { class: 'check-list', dataset: { check: 'rules' } })
  for (const c of report.checks) {
    checks.append(h('li', {
      class: `check-item ${c.pass ? 'is-pass' : 'is-pending'}`,
      dataset: { checkId: c.id, pass: String(c.pass) },
    },
      h('span', { class: 'check-mark', text: c.pass ? '✓' : '○' }),
      h('div', null, h('strong', { text: c.label }), h('p', { class: 'check-detail', text: c.detail })),
    ))
  }
  box.append(checks)
  return report
}

function fact(label, value, testKey) {
  return h('div', { class: 'fact', dataset: { fact: testKey } },
    h('span', { class: 'fact-label', text: label }),
    h('strong', { class: 'fact-value', text: value }),
  )
}

function renderAll() {
  fillTaskSelect('delegate-task', state.tasks[0]?.id)
  // 提交页任务下拉保留用户当前选择；首次渲染（选项尚未填充）时默认东垄任务。
  const submitSelect = $("submit-task")
  fillTaskSelect('submit-task', submitSelect.value || state.tasks[0]?.id)
  renderDelegateScopePreview()
  renderTasks()
  renderReceiptCard()
  renderReceiptList()
  renderSubmitBanner()
  renderSubmitMaterials()
  renderQueue()
  renderEvents()
  renderRecords()
  renderVerify()
}

/* ---------------- 动作处理 ---------------- */

async function handleIssueReceipt(btn) {
  const taskId = $("delegate-task").value
  const substituteName = $("delegate-substitute").value.trim()
  const result = C.issueAndSignReceipt(state, { taskId, substituteName })
  if (!result.ok) throw new Error(result.message)
  await persist()
  renderAll()
  deskNotify(result.message + '；接班人已取得限定范围的提交权限')
  $("receipt-card")?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

async function handleSubmitForm(btn) {
  const task = currentSubmitTask()
  const collectorName = $("submit-collector").value.trim()
  const title = $("submit-title").value.trim()
  const note = $("submit-note").value.trim()
  if (!collectorName) throw new Error('请填写提交人（采集人）姓名')
  if (!note) throw new Error('请填写巡检笔记')
  const scope = C.scopeFromTask(task)
  const receipt = C.activeReceiptFor(state, scope)
  const submission = {
    title: title || `${task.title} · ${collectorName}提交`,
    note,
    stage: $("submit-stage").value,
    score: $("submit-score").value,
    point: submitPoint,
    taskId: task.id,
    taskCode: task.code,
    taskTitle: task.title,
    date: task.date,
    plot: task.plot,
    plotCode: task.plotCode,
    kind: task.kind === 'observation' ? '观察' : '巡检',
    collectorName,
    collectorId: Object.values(C.PERSON).find((p) => p.name === collectorName)?.id || '',
  }
  const opts = { submission, entry: 'submit-form' }
  if (receipt && collectorName === receipt.substituteName) {
    opts.receiptId = receipt.receiptId
  } else if (collectorName === task.originalAssignee) {
    opts.asCollector = true
  } else if (receipt) {
    throw new Error(`该任务由代班凭据 ${receipt.receiptId} 覆盖，提交人须为签收接班人 ${receipt.substituteName}，或原接单人 ${task.originalAssignee} 本人`)
  } else {
    opts.asCollector = true
  }
  const result = C.submitMaterial(state, opts)
  if (!result.ok) throw new Error(result.message)
  await persist()
  $("submit-note").value = ''
  $("submit-title").value = ''
  submitPoint = null
  $("submit-location").textContent = coordText(null)
  renderAll()
  deskNotify(result.duplicate ? result.message : `已提交并确认：${result.confirmation.confirmationId}（采集人 ${result.record.collectorName}，接手人 ${result.record.handledByName}）`)
}

async function handleSaveDraft(btn) {
  const task = currentSubmitTask()
  const collectorName = $("submit-collector").value.trim()
  const note = $("submit-note").value.trim()
  if (!collectorName || !note) throw new Error('请先填写提交人和巡检笔记，再暂存')
  const result = C.enqueueMaterial(state, {
    materialId: `MAT-DRAFT-${Date.now().toString(36)}`,
    title: $("submit-title").value.trim() || `${task.title} · ${collectorName} 在途草稿`,
    note,
    stage: $("submit-stage").value,
    score: $("submit-score").value,
    point: submitPoint,
    taskId: task.id,
    taskCode: task.code,
    taskTitle: task.title,
    date: task.date,
    plot: task.plot,
    plotCode: task.plotCode,
    kind: task.kind === 'observation' ? '观察' : '巡检',
    collectorName,
    collectorId: Object.values(C.PERSON).find((p) => p.name === collectorName)?.id || '',
    lifecycle: 'preparing',
    channel: '手机提交页暂存',
  })
  await persist()
  renderAll()
  deskNotify(`已暂存到本机队列，接收回执 ${result.material.receiveReceipt.ackNo}`)
}

async function handleFlush(btn) {
  const result = C.flushQueue(state)
  await persist()
  renderAll()
  deskNotify(result.message, result.held.length > 0 && result.confirmed.length === 0)
}

async function handleCanonical(btn) {
  const result = C.runCanonicalFlow(state)
  if (!result.ok) throw new Error('标准流程执行中断：' + (result.error?.message || '未知错误'))
  await persist()
  renderAll()
  const r = result.report
  deskNotify(`标准交接完成：${r.conclusion.slice(0, 60)}…`)
  $("section-records")?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

async function handleExportVerify() {
  const report = C.verifyScenario(state)
  const payload = { exportedAt: new Date().toISOString(), scenario: state.scenario, report, state }
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `daiban-verify-${C.SCENARIO_DATE}.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  deskNotify('核对 JSON 已导出')
}

function bindStatic() {
  $("receipt-form").addEventListener('submit', (e) => {
    e.preventDefault()
    runAction($("btn-issue-receipt"), () => handleIssueReceipt())
  })
  $("delegate-task").addEventListener('change', renderDelegateScopePreview)
  $("submit-task").addEventListener('change', onSubmitTaskChange)
  $("submit-form").addEventListener('submit', (e) => {
    e.preventDefault()
    runAction($("btn-submit-inspection"), () => handleSubmitForm())
  })
  $("btn-save-draft").addEventListener('click', (e) => runAction(e.currentTarget, () => handleSaveDraft()))
  $("btn-flush-queue").addEventListener('click', (e) => runAction(e.currentTarget, () => handleFlush()))
  $("btn-verify").addEventListener('click', () => {
    const report = renderVerify()
    deskNotify(report.allPass ? '核对通过：全部规则满足' : `核对完成：${report.checks.filter((c) => c.pass).length}/${report.checks.length} 项满足`)
  })
  $("btn-reset-scenario").addEventListener('click', async (e) => {
    runAction(e.currentTarget, async () => {
      state = C.createScenarioState()
      await saveDeskState(state)
      submitPoint = null
      $("submit-note").value = ''
      $("submit-title").value = ''
      $("submit-location").textContent = coordText(null)
      renderAll()
      deskNotify('已重置为交接前场景：东垄巡检与田边观察材料回到本机队列')
    })
  })
  $("btn-canonical").addEventListener('click', (e) => runAction(e.currentTarget, () => handleCanonical()))
  $("btn-export-verify").addEventListener('click', () => handleExportVerify())

  $("submit-locate").addEventListener('click', async (e) => {
    const btn = e.currentTarget
    if (!navigator.geolocation) throw new Error('此设备无法定位，可以手工填写')
    btn.disabled = true
    try {
      const pos = await new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000, enableHighAccuracy: true }),
      )
      submitPoint = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }
      $("submit-location").textContent = coordText(submitPoint)
      deskNotify('定位已加入提交内容')
    } catch (err) {
      deskNotify('定位失败：' + (err.message || '未获得位置'), true)
    } finally {
      btn.disabled = false
    }
  })

  // 动态卡片按钮的事件委托（两个入口共用）。
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    const ds = btn.dataset
    runAction(btn, async () => {
      if (action === 'open-submit') {
        if (ds.taskId) $("submit-task").value = ds.taskId
        onSubmitTaskChange()
        $("section-submit").scrollIntoView({ behavior: 'smooth', block: 'start' })
        pulse($("section-submit"))
      } else if (action === 'goto-delegate') {
        if (ds.taskId) $("delegate-task").value = ds.taskId
        renderDelegateScopePreview()
        $("section-delegation").scrollIntoView({ behavior: 'smooth', block: 'start' })
        pulse($("section-delegation"))
      } else if (action === 'goto-receipt') {
        $("section-delegation").scrollIntoView({ behavior: 'smooth', block: 'start' })
        pulse($("receipt-card"))
      } else if (action === 'confirm-scope') {
        const r = C.confirmScopedMaterials(state, ds.receiptId)
        if (!r.ok) throw new Error(r.message)
        await persist()
        renderAll()
        deskNotify(r.message)
      } else if (action === 'sign-receipt') {
        const r = C.signReceipt(state, ds.receiptId, $("delegate-substitute").value.trim() || C.PERSON.LI.name)
        if (!r.ok) throw new Error(r.message)
        await persist()
        renderAll()
        deskNotify(r.message)
      } else if (action === 'resume') {
        const r = C.resumeMaterial(state, ds.materialId, { entry: 'queue-click' })
        await persist()
        renderAll()
        deskNotify(r.message, !r.ok)
        if (!r.ok) throw new Error(r.message)
      } else if (action === 'makeup') {
        const r = C.makeupMaterial(state, ds.materialId)
        if (!r.ok) throw new Error(r.message)
        await persist()
        renderAll()
        deskNotify(r.message)
      } else if (action === 'replay') {
        const r = C.replayRecord(state, ds.recordId)
        if (!r.ok) throw new Error(r.message)
        await persist()
        renderAll()
        deskNotify(r.message, false)
      } else if (action === 'submit-material') {
        const m = state.materials.find((x) => x.materialId === ds.materialId)
        if (!m) throw new Error('材料不存在')
        const receipt = C.activeReceiptFor(state, C.scopeFromMaterial(m))
        const opts = { materialId: m.materialId, entry: 'submit-page-draft' }
        if (receipt && m.collectorName === receipt.substituteName) opts.receiptId = receipt.receiptId
        else opts.asCollector = true
        const r = C.submitMaterial(state, opts)
        if (!r.ok) throw new Error(r.message)
        await persist()
        renderAll()
        deskNotify(r.message)
      }
    })
  })
}

function pulse(node) {
  if (!node) return
  node.classList.remove('pulse-highlight')
  // 强制重排以重启动画
  void node.offsetWidth
  node.classList.add('pulse-highlight')
  setTimeout(() => node.classList.remove('pulse-highlight'), 1600)
}

/* ---------------- 启动 + 对外 API ---------------- */

export async function bootDesk() {
  try {
    state = await loadDeskState()
    if (!state || !C.SCHEMA || state.schema !== C.SCHEMA) {
      state = C.createScenarioState()
      await saveDeskState(state)
    }
    bindStatic()
    renderAll()
    readyResolve(state)
    installApi()
    return state
  } catch (err) {
    console.error('[desk] boot failed', err)
    deskNotify('代班台账启动失败：' + (err.message || err), true)
    readyResolve(null)
    throw err
  }
}

function installApi() {
  const api = {
    core: C,
    ready,
    getState: () => state,
    verify: () => C.verifyScenario(state),
    resetScenario: async () => {
      state = C.createScenarioState()
      await saveDeskState(state)
      renderAll()
      return state
    },
    seedScenario: async (overrides) => {
      state = C.createScenarioState()
      if (overrides && typeof overrides === 'object') Object.assign(state, overrides)
      await saveDeskState(state)
      renderAll()
      return state
    },
    issueReceipt: async (input) => {
      const r = C.issueReceipt(state, input)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    signReceipt: async (receiptId, signerName) => {
      const r = C.signReceipt(state, receiptId, signerName)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    issueAndSignReceipt: async (input) => {
      const r = C.issueAndSignReceipt(state, input)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    openSubmit: (taskId) => {
      if (taskId) $("submit-task").value = taskId
      onSubmitTaskChange()
      $("section-submit").scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    enqueueMaterial: async (input) => {
      const r = C.enqueueMaterial(state, input)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    submitMaterial: async (input) => {
      const r = C.submitMaterial(state, input)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    resumeMaterial: async (materialId, opts) => {
      const r = C.resumeMaterial(state, materialId, opts)
      await persist(); renderAll()
      return r
    },
    flushQueue: async () => {
      const r = C.flushQueue(state)
      await persist(); renderAll()
      return r
    },
    confirmScope: async (receiptId) => {
      const r = C.confirmScopedMaterials(state, receiptId)
      await persist(); renderAll()
      return r
    },
    replayRecord: async (recordId) => {
      const r = C.replayRecord(state, recordId)
      await persist(); renderAll()
      return r
    },
    makeupMaterial: async (materialId) => {
      const r = C.makeupMaterial(state, materialId)
      if (r.ok) { await persist(); renderAll() }
      return r
    },
    runCanonicalFlow: async () => {
      const r = C.runCanonicalFlow(state)
      await persist(); renderAll()
      return r
    },
    renderVerify: () => renderVerify(),
  }
  globalThis.FieldDesk = api
  // 兼容可能的自动化探针命名。
  globalThis.__FIELD_DESK__ = api
}
