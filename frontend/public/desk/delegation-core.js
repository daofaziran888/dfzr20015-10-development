/**
 * 田间巡检 · 代班签收领域核心（手机端 /desk 共用）。
 *
 * 设计要点（对应交接场景的验收规则）：
 * 1. 一份代班签收凭据只涵盖「指定任务 + 日期 + 地块」三元组，越界提交一律拦截。
 * 2. 同一巡检材料按 dedupeKey 幂等：已由签收人提交成功后，任何入口重放都只复用
 *    原确认结果，绝不另建有效记录。
 * 3. 在途/已确认记录始终分别保留「采集人」（材料原署名）与「接手/代班办理人」
 *    （凭据签收人），代班人不会被写成原采集者。
 * 4. 每份在途材料入队即留下接收回执（ACK）；凭据范围确认产生唯一的范围确认结果
 *    （CF-SCOPE-<receiptId>，确定性编号，重复执行复用）。
 * 5. 不在凭据范围的独立材料（田边观察）保留为「待补办」，责任人仍是原采集人。
 *
 * 本文件是无 DOM / 无 IndexedDB 依赖的纯状态流转模块，浏览器与 Vitest 共用。
 */

export const SCHEMA = 'field-desk-delegation'
export const SCENARIO_DATE = '2026-12-03'

export const PERSON = Object.freeze({
  ZHANG: { id: 'person-zhangsan', name: '张三', title: '原接单人 / 原采集者' },
  LI: { id: 'person-lisi', name: '李四', title: '接班人 / 代班签收人' },
  WANG: { id: 'person-wangwu', name: '王五', title: '农技员' },
  ZHAO: { id: 'person-zhaoliu', name: '赵六', title: '农技员' },
})

export const TASK_DL_ID = 'task-dl-20261203'
export const TASK_TB_ID = 'task-tb-20261203'
export const MAT_ZS_DL = 'MAT-ZS-DL-001'
export const MAT_ZS_TB = 'MAT-ZS-TB-001'
export const MAT_LI_DL = 'MAT-LS-DL-001'
export const RECEIPT_DL_ID = 'RCPT-DL-20261203'

/** 规范的东垄任务范围（凭据与材料都按此三元组对齐）。 */
export const DL_SCOPE = Object.freeze({
  taskId: TASK_DL_ID,
  taskCode: 'TASK-DL-20261203',
  taskTitle: '东垄巡检',
  date: SCENARIO_DATE,
  plot: '东垄',
  plotCode: 'PLOT-DL',
})

export const TB_SCOPE = Object.freeze({
  taskId: TASK_TB_ID,
  taskCode: 'TASK-TB-20261203',
  taskTitle: '田边观察',
  date: SCENARIO_DATE,
  plot: '田边',
  plotCode: 'PLOT-TB',
})

export function nowISO(now) {
  return now || new Date().toISOString()
}

export function genId(prefix) {
  const rand =
    globalThis.crypto?.randomUUID?.().slice(0, 8) ||
    Math.random().toString(36).slice(2, 10)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** 归一化范围对象，缺字段补空串，便于比较。 */
export function normalizeScope(scope = {}) {
  return {
    taskId: scope.taskId || '',
    taskCode: scope.taskCode || '',
    taskTitle: scope.taskTitle || '',
    date: scope.date || '',
    plot: scope.plot || scope.plotName || '',
    plotCode: scope.plotCode || '',
  }
}

/**
 * 判断两个范围是否指向同一份「任务 + 日期 + 地块」。
 * 任务身份依次按 id / 编号 / 标题匹配；地块按编码 / 名称匹配；日期必须一致。
 */
export function sameScope(a, b) {
  const x = normalizeScope(a)
  const y = normalizeScope(b)
  if (!x.date || x.date !== y.date) return false
  const taskSame =
    (!!x.taskId && x.taskId === y.taskId) ||
    (!!x.taskCode && x.taskCode === y.taskCode) ||
    (!!x.taskTitle && x.taskTitle === y.taskTitle)
  const plotSame =
    (!!x.plotCode && x.plotCode === y.plotCode) ||
    (!!x.plot && x.plot === y.plot)
  return taskSame && plotSame
}

export function scopeLabel(scope = {}) {
  const s = normalizeScope(scope)
  return [s.taskTitle || s.taskCode || s.taskId || '未指定任务', s.date || '日期未指定', s.plot || s.plotCode || '地块未指定'].join(' · ')
}

export function scopeFromTask(task) {
  return normalizeScope({
    taskId: task.id,
    taskCode: task.code,
    taskTitle: task.title,
    date: task.date,
    plot: task.plot,
    plotCode: task.plotCode,
  })
}

export function scopeFromMaterial(material) {
  return normalizeScope({
    taskId: material.taskId,
    taskCode: material.taskCode,
    taskTitle: material.taskTitle,
    date: material.date,
    plot: material.plot,
    plotCode: material.plotCode,
  })
}

function addEvent(state, type, message, detail = {}, at) {
  const event = {
    eventId: genId('EVT'),
    at: at || nowISO(),
    type,
    message,
    ...detail,
  }
  state.events.push(event)
  return event
}

/**
 * 构造交接场景的初始状态（交接发生前）：
 * - 东垄巡检任务（原接单人张三）
 * - 当天另一条独立的田边观察任务（张三）
 * - 张三交接前离线发起的东垄巡检材料（本机队列，带接收回执）
 * - 张三的田边观察材料（本机队列，带接收回执）
 * 此时还没有任何代班签收凭据、确认记录。
 */
export function createScenarioState(at = '2026-12-03T20:00:00+08:00') {
  const tasks = [
    {
      id: TASK_DL_ID,
      code: 'TASK-DL-20261203',
      title: '东垄巡检',
      kind: 'inspection',
      content: '东垄地块东垄垄线当日水稻长势与病虫害巡检',
      plot: '东垄',
      plotCode: 'PLOT-DL',
      date: SCENARIO_DATE,
      originalAssignee: PERSON.ZHANG.name,
      originalAssigneeId: PERSON.ZHANG.id,
      status: '待代班签收',
      createdAt: '2026-12-03T06:30:00+08:00',
    },
    {
      id: TASK_TB_ID,
      code: 'TASK-TB-20261203',
      title: '田边观察',
      kind: 'observation',
      content: '田边地块沟渠、田埂周边的独立环境观察',
      plot: '田边',
      plotCode: 'PLOT-TB',
      date: SCENARIO_DATE,
      originalAssignee: PERSON.ZHANG.name,
      originalAssigneeId: PERSON.ZHANG.id,
      status: '离线已发起',
      createdAt: '2026-12-03T07:50:00+08:00',
    },
  ]

  const materials = [
    {
      materialId: MAT_ZS_DL,
      dedupeKey: `inspection:${MAT_ZS_DL}`,
      taskId: TASK_DL_ID,
      taskCode: DL_SCOPE.taskCode,
      taskTitle: DL_SCOPE.taskTitle,
      date: SCENARIO_DATE,
      plot: DL_SCOPE.plot,
      plotCode: DL_SCOPE.plotCode,
      kind: '巡检',
      title: '东垄巡检 · 东垄东段',
      note: '交接前离线发起：东垄东段垄线水稻分蘖正常，局部叶尖发黄，已记录 GPS 定位，待恢复提交。',
      stage: '分蘖期',
      score: '良',
      point: { lat: 30.28612, lon: 120.15683, accuracy: 8 },
      collectorName: PERSON.ZHANG.name,
      collectorId: PERSON.ZHANG.id,
      lifecycle: 'queued', // queued | preparing | received | held | confirmed
      channel: '本机离线队列',
      createdAt: '2026-12-03T07:42:00+08:00',
      receiveReceipt: {
        ackNo: `ACK-${MAT_ZS_DL.replace(/^MAT-/, '')}`,
        receivedAt: '2026-12-03T07:42:06+08:00',
        channel: '本机队列接收回执',
      },
      replayCount: 0,
      holdReason: null,
      recordId: null,
    },
    {
      materialId: MAT_ZS_TB,
      dedupeKey: `observation:${MAT_ZS_TB}`,
      taskId: TASK_TB_ID,
      taskCode: TB_SCOPE.taskCode,
      taskTitle: TB_SCOPE.taskTitle,
      date: SCENARIO_DATE,
      plot: TB_SCOPE.plot,
      plotCode: TB_SCOPE.plotCode,
      kind: '观察',
      observationType: '田边环境观察',
      title: '田边观察 · 沟渠边',
      note: '当天另一条独立观察：田边沟渠水位正常，田埂有少量杂草；与东垄任务相互独立，不属于东垄代班范围。',
      stage: '',
      score: '',
      point: { lat: 30.28441, lon: 120.15027, accuracy: 12 },
      collectorName: PERSON.ZHANG.name,
      collectorId: PERSON.ZHANG.id,
      lifecycle: 'queued',
      channel: '本机离线队列',
      createdAt: '2026-12-03T08:05:00+08:00',
      receiveReceipt: {
        ackNo: `ACK-${MAT_ZS_TB.replace(/^MAT-/, '')}`,
        receivedAt: '2026-12-03T08:05:04+08:00',
        channel: '本机队列接收回执',
      },
      replayCount: 0,
      holdReason: null,
      recordId: null,
    },
  ]

  const state = {
    schema: SCHEMA,
    version: 1,
    scenario: 'donglong-tianbian-handover',
    session: null,
    tasks,
    receipts: [],
    materials,
    records: [],
    confirmations: [],
    events: [],
    createdAt: at,
    updatedAt: at,
  }

  addEvent(
    state,
    'material-received',
    `原接单人${PERSON.ZHANG.name}在交接前离线发起「东垄巡检」，本机队列出具接收回执 ACK-ZS-DL-001`,
    { materialId: MAT_ZS_DL, ackNo: 'ACK-ZS-DL-001' },
    '2026-12-03T07:42:06+08:00',
  )
  addEvent(
    state,
    'material-received',
    `同一天${PERSON.ZHANG.name}还发起独立的「田边观察」，本机队列出具接收回执 ACK-ZS-TB-001`,
    { materialId: MAT_ZS_TB, ackNo: 'ACK-ZS-TB-001' },
    '2026-12-03T08:05:04+08:00',
  )
  return state
}

/** 按任务查找（id / 编号 / 标题）。 */
export function findTask(state, key) {
  if (!key) return null
  return (
    state.tasks.find((t) => t.id === key || t.code === key || t.title === key) ||
    null
  )
}

/** 查找某范围当前生效（已签收）的代班凭据，取最近签收的一份。 */
export function activeReceiptFor(state, target) {
  const signed = state.receipts.filter(
    (r) => r.status === '已签收' && sameScope(r.scope, target),
  )
  if (signed.length === 0) return null
  return signed.sort((a, b) => String(b.signedAt || '').localeCompare(String(a.signedAt || '')))[0]
}

/**
 * 办理代班：为指定任务签发代班签收凭据。
 * 同一范围已有生效凭据时幂等返回原凭据（保证一份交接只有一份有效签收凭据）。
 */
export function issueReceipt(state, input = {}) {
  const task = findTask(state, input.taskId || input.taskCode || input.taskTitle)
  if (!task) return fail('TASK_NOT_FOUND', '没有找到指定的派发任务，无法办理代班')
  const substituteName = String(input.substituteName || '').trim()
  if (!substituteName) return fail('SUBSTITUTE_REQUIRED', '请填写接班人（代班人）姓名')

  const scope = scopeFromTask(task)
  const existing = state.receipts.find(
    (r) => r.status === '已签收' && sameScope(r.scope, scope),
  )
  if (existing) {
    return {
      ok: true,
      reused: true,
      receipt: existing,
      message: `该任务/日期/地块已有生效的代班签收凭据 ${existing.receiptId}`,
    }
  }

  const at = nowISO(input.now)
  const known = Object.values(PERSON).find((p) => p.name === substituteName)
  const substituteId =
    input.substituteId || known?.id || `person-custom-${genId('').replace(/^-/, '').slice(0, 6)}`
  const codeSuffix = (known?.id || substituteId).replace(/^person-/, '').toUpperCase()
  const deterministicId = `RCPT-${task.code.replace(/^TASK-/, '')}`
  let receiptId = input.receiptId || deterministicId
  if (state.receipts.some((r) => r.receiptId === receiptId)) {
    receiptId = genId('RCPT')
  }
  const receipt = {
    receiptId,
    credentialCode: input.credentialCode || `DB-${task.code.replace(/^TASK-/, '')}-${codeSuffix}`,
    status: '已签发', // 已签发 → 接班人签收后为「已签收」
    taskId: task.id,
    taskCode: task.code,
    taskTitle: task.title,
    scope,
    scopeLabel: scopeLabel(scope),
    originalAssignee: task.originalAssignee,
    originalAssigneeId: task.originalAssigneeId,
    substituteName,
    substituteId,
    permissions: [
      `提交「${task.title}」（${task.date} · ${task.plot}）范围内的巡检记录`,
      `凭凭据确认该范围内的在途巡检材料`,
    ],
    limits: ['仅限指定任务', '仅限指定日期', '仅限指定地块', '不覆盖其他任务/地块/日期的材料'],
    attribution: `${task.title} · ${task.date} · ${task.plot}（巡检归属该任务地块）`,
    issuedAt: at,
    issuedByName: input.issuedByName || '任务派发（代班办理）',
    signedAt: null,
    signerName: null,
    createdAt: at,
  }
  state.receipts.push(receipt)
  addEvent(
    state,
    'receipt-issued',
    `为「${scopeLabel(scope)}」办理代班：原接单人${task.originalAssignee} → 接班人${substituteName}，签发凭据 ${receipt.receiptId}（${receipt.credentialCode}）`,
    { receiptId: receipt.receiptId, credentialCode: receipt.credentialCode, scope },
    at,
  )
  return { ok: true, receipt, message: `代班签收凭据已签发：${receipt.receiptId}` }
}

/** 接班人签收凭据；签收后凭据才具备提交/确认权限，并切换本机操作人身份。 */
export function signReceipt(state, receiptId, signerName, now) {
  const receipt = state.receipts.find((r) => r.receiptId === receiptId)
  if (!receipt) return fail('RECEIPT_NOT_FOUND', `没有找到凭据 ${receiptId}`)
  const at = nowISO(now)
  if (receipt.status === '已签收') {
    return { ok: true, reused: true, receipt, message: `凭据 ${receipt.receiptId} 已由 ${receipt.signerName} 签收` }
  }
  receipt.status = '已签收'
  receipt.signedAt = at
  receipt.signerName = String(signerName || receipt.substituteName).trim()
  state.session = {
    operatorId: receipt.substituteId,
    operatorName: receipt.substituteName,
    role: '代班签收人',
    activeReceiptId: receipt.receiptId,
    at,
  }
  addEvent(
    state,
    'receipt-signed',
    `接班人${receipt.signerName}已签收代班凭据 ${receipt.receiptId}，取得「${receipt.scopeLabel}」范围的提交与确认权限`,
    { receiptId: receipt.receiptId, signerName: receipt.signerName },
    at,
  )
  return { ok: true, receipt, message: `${receipt.signerName} 已签收凭据 ${receipt.receiptId}` }
}

/** 一步完成「签发 + 接班人签收」（手机端主流程）。 */
export function issueAndSignReceipt(state, input = {}) {
  const issued = issueReceipt(state, input)
  if (!issued.ok) return issued
  const signed = signReceipt(state, issued.receipt.receiptId, input.substituteName, input.now)
  if (!signed.ok) return signed
  return {
    ok: true,
    reused: issued.reused || signed.reused || false,
    receipt: signed.receipt,
    message: signed.message,
  }
}

/**
 * 入队一条在途材料；同一 materialId 幂等。入队即生成接收回执。
 */
export function enqueueMaterial(state, input = {}) {
  const materialId = input.materialId || genId('MAT')
  const existing = state.materials.find((m) => m.materialId === materialId)
  if (existing) return { ok: true, material: existing, duplicated: true }

  const at = nowISO(input.now)
  const task = findTask(state, input.taskId)
  const material = {
    materialId,
    dedupeKey: input.dedupeKey || `material:${materialId}`,
    taskId: input.taskId || task?.id || '',
    taskCode: input.taskCode || task?.code || '',
    taskTitle: input.taskTitle || task?.title || '',
    date: input.date || task?.date || SCENARIO_DATE,
    plot: input.plot || task?.plot || '',
    plotCode: input.plotCode || task?.plotCode || '',
    kind: input.kind || '巡检',
    observationType: input.observationType || '',
    title: input.title || '未命名材料',
    note: input.note || '',
    stage: input.stage || '',
    score: input.score || '',
    point: input.point || null,
    payload: input.payload || null,
    collectorName: String(input.collectorName || '未知采集人').trim(),
    collectorId: input.collectorId || '',
    lifecycle: input.lifecycle || 'queued',
    channel: input.channel || '本机队列',
    createdAt: input.createdAt || at,
    receiveReceipt:
      input.receiveReceipt ||
      {
        ackNo: `ACK-${materialId.replace(/^MAT-/, '')}`,
        receivedAt: at,
        channel: '本机队列接收回执',
      },
    replayCount: 0,
    holdReason: null,
    recordId: null,
  }
  state.materials.push(material)
  addEvent(
    state,
    'material-received',
    `材料「${material.title}」（采集人 ${material.collectorName}）进入本机队列，接收回执 ${material.receiveReceipt.ackNo}`,
    { materialId, ackNo: material.receiveReceipt.ackNo },
    at,
  )
  return { ok: true, material }
}

/**
 * 提交（确认）一份巡检材料 —— 所有入口（代班确认、队列恢复、提交页、补办、重放）
 * 都汇聚到这里，保证幂等与署名规则只有一套实现。
 *
 * input:
 *  - materialId：已有在途材料
 *  - submission：没有材料时直接给表单内容（会先入队）
 *  - receiptId：显式使用的代班凭据；不给则尝试自动匹配范围凭据
 *  - asCollector：true 表示原采集人本人补办/提交（不依赖代班凭据）
 *  - entry：来源入口（queue-resume | delegation-confirm | submit-form | makeup | replay）
 */
export function submitMaterial(state, input = {}) {
  const at = nowISO(input.now)

  let material = null
  if (input.materialId) {
    material = state.materials.find((m) => m.materialId === input.materialId) || null
  }
  if (!material && input.submission) {
    const sub = input.submission
    const enq = enqueueMaterial(state, {
      ...sub,
      materialId: sub.materialId || input.materialId,
      lifecycle: 'queued',
      collectorName: input.collectorName ?? sub.collectorName,
      collectorId: input.collectorId ?? sub.collectorId,
      now: at,
    })
    if (!enq.ok) return enq
    material = enq.material
  }
  if (!material) return fail('MATERIAL_NOT_FOUND', '没有找到对应的在途巡检材料')

  const dedupeKey = input.dedupeKey || material.dedupeKey || `material:${material.materialId}`
  material.dedupeKey = dedupeKey

  // —— 规则 1：幂等。同一巡检已有成功确认记录，重放只复用，不另建有效记录。 ——
  const existed = state.records.find(
    (r) => r.dedupeKey === dedupeKey && r.status === '已确认',
  )
  if (existed) {
    existed.replayCount = (existed.replayCount || 0) + 1
    material.replayCount = (material.replayCount || 0) + 1
    material.lifecycle = 'confirmed'
    material.recordId = existed.recordId
    addEvent(
      state,
      'replay-blocked',
      `同一份巡检「${material.title}」重放（入口：${input.entry || 'unknown'}），沿用确认结果 ${existed.confirmationId}，未另建有效记录（第 ${existed.replayCount} 次重放拦截）`,
      {
        materialId: material.materialId,
        recordId: existed.recordId,
        confirmationId: existed.confirmationId,
        replayCount: existed.replayCount,
        entry: input.entry || null,
      },
      at,
    )
    const confirmation =
      state.confirmations.find((c) => c.confirmationId === existed.confirmationId) || null
    return {
      ok: true,
      duplicate: true,
      reused: true,
      record: existed,
      confirmation,
      message: `该巡检已由签收人提交成功（确认号 ${existed.confirmationId}）；本次重放未另建有效记录`,
    }
  }

  const target = scopeFromMaterial(material)

  // —— 规则 2：凭据范围核验。 ——
  let receipt = null
  if (input.receiptId) {
    receipt = state.receipts.find((r) => r.receiptId === input.receiptId) || null
    if (!receipt) return fail('RECEIPT_NOT_FOUND', `代班凭据 ${input.receiptId} 不存在`)
    if (receipt.status !== '已签收') {
      return fail('RECEIPT_NOT_SIGNED', `代班凭据 ${receipt.receiptId} 尚未由接班人签收`)
    }
    if (!sameScope(receipt.scope, target)) {
      material.lifecycle = 'held'
      material.holdReason = `凭据范围「${scopeLabel(receipt.scope)}」不覆盖材料范围「${scopeLabel(target)}」`
      addEvent(
        state,
        'scope-mismatch',
        `凭据范围拦截：${material.title}（${scopeLabel(target)}）不在 ${receipt.receiptId} 范围（${scopeLabel(receipt.scope)}）内`,
        { materialId: material.materialId, receiptId: receipt.receiptId },
        at,
      )
      return fail(
        'RECEIPT_SCOPE_MISMATCH',
        `一份签收只涵盖指定任务、日期和地块：凭据范围是「${scopeLabel(receipt.scope)}」，本材料是「${scopeLabel(target)}」，不能用该凭据确认`,
        { material, receipt },
      )
    }
  } else if (input.useMatchingReceipt !== false) {
    receipt = activeReceiptFor(state, target)
    // 自动匹配到凭据时，办理人必须是凭据签收人；显式 asCollector 的原采集人补办除外。
    if (receipt && input.asCollector) receipt = null
  }

  // —— 规则 3：授权与署名。采集人永远取材料原署名；办理人取凭据签收人或本人。 ——
  let handledByName
  let handledById
  let authorization
  if (receipt) {
    handledByName = receipt.substituteName
    handledById = receipt.substituteId
    authorization = 'delegation-receipt'
  } else if (input.asCollector) {
    handledByName = material.collectorName
    handledById = material.collectorId
    authorization = 'original-collector'
  } else {
    const covering = activeReceiptFor(state, target)
    if (covering) {
      material.lifecycle = 'held'
      material.holdReason = `该范围已有代班凭据 ${covering.receiptId}，需由签收人 ${covering.substituteName} 凭凭据提交`
      return fail(
        'RECEIPT_REQUIRED',
        `「${scopeLabel(target)}」已有代班签收凭据 ${covering.receiptId}，请由接班人 ${covering.substituteName} 凭凭据提交`,
        { material, receipt: covering },
      )
    }
    return fail(
      'AUTHORIZATION_REQUIRED',
      '提交巡检需要有效的代班签收凭据，或由原采集人本人办理',
      { material },
    )
  }

  // —— 规则 4：落为唯一有效记录 + 确认回执。 ——
  let recordId = input.recordId || material.recordId || `REC-${material.materialId.replace(/^MAT-/, '')}`
  if (state.records.some((r) => r.recordId === recordId && r.dedupeKey !== dedupeKey)) {
    recordId = genId('REC')
  }
  const confirmationId = `CF-${recordId}`

  const record = {
    recordId,
    confirmationId,
    dedupeKey,
    materialId: material.materialId,
    taskId: material.taskId,
    taskCode: material.taskCode,
    taskTitle: material.taskTitle,
    date: material.date,
    plot: material.plot,
    plotCode: material.plotCode,
    kind: material.kind,
    title: material.title,
    note: material.note,
    stage: material.stage || '',
    score: material.score || '',
    observationType: material.observationType || '',
    point: material.point || null,
    payload: material.payload || null,
    // 关键：采集人保留材料形成时的原署名，代班人不得覆盖。
    collectorName: material.collectorName,
    collectorId: material.collectorId,
    // 接手/代班办理人：谁凭凭据完成本次提交。
    handledByName,
    handledById,
    authorization,
    receiptId: receipt ? receipt.receiptId : null,
    receiptCode: receipt ? receipt.credentialCode : null,
    status: '已确认',
    submittedAt: at,
    entry: input.entry || 'submit',
    replayCount: 0,
  }
  state.records.push(record)

  material.lifecycle = 'confirmed'
  material.recordId = recordId
  material.confirmedAt = at
  material.holdReason = null

  const confirmation = {
    confirmationId,
    kind: 'record',
    recordId,
    dedupeKey,
    materialId: material.materialId,
    receiptId: record.receiptId,
    receiptCode: record.receiptCode,
    scope: target,
    collectorName: record.collectorName,
    handledByName,
    confirmedBy: handledByName,
    confirmedAt: at,
    result: '已确认',
    summary: receipt
      ? `代班凭据 ${receipt.credentialCode} 范围核验通过：「${material.title}」采集人 ${material.collectorName}，由接手人 ${handledByName} 提交确认。`
      : `原采集人 ${material.collectorName} 本人补办：「${material.title}」已确认。`,
  }
  state.confirmations.push(confirmation)

  addEvent(
    state,
    'record-confirmed',
    `巡检「${material.title}」确认成功：确认号 ${confirmationId}；采集人 ${material.collectorName}，接手办理人 ${handledByName}${receipt ? `，凭据 ${receipt.receiptId}` : ''}`,
    {
      recordId,
      confirmationId,
      materialId: material.materialId,
      collectorName: material.collectorName,
      handledByName,
      receiptId: record.receiptId,
      entry: record.entry,
    },
    at,
  )

  state.updatedAt = at
  return {
    ok: true,
    record,
    confirmation,
    material,
    message: confirmation.summary,
  }
}

/**
 * 代班确认入口（入口一）：凭指定凭据确认其范围内所有在途材料，
 * 并维护该凭据下唯一的「范围确认结果」 CF-SCOPE-<receiptId>（确定性、可复用）。
 */
export function confirmScopedMaterials(state, receiptId, input = {}) {
  const receipt = state.receipts.find((r) => r.receiptId === receiptId)
  if (!receipt) return fail('RECEIPT_NOT_FOUND', `代班凭据 ${receiptId} 不存在`)
  if (receipt.status !== '已签收') {
    return fail('RECEIPT_NOT_SIGNED', '凭据尚未签收，不能用于确认')
  }
  const at = nowISO(input.now)
  const targets = state.materials.filter(
    (m) =>
      sameScope(scopeFromMaterial(m), receipt.scope) &&
      ['queued', 'received', 'held', 'blocked'].includes(m.lifecycle),
  )
  const results = targets.map((m) =>
    submitMaterial(state, {
      materialId: m.materialId,
      receiptId: receipt.receiptId,
      entry: input.entry || 'delegation-confirm',
      now: at,
    }),
  )

  const scopeConfirmation = upsertScopeConfirmation(state, receipt, at)
  const confirmed = results.filter((r) => r.ok && !r.duplicate)
  const duplicates = results.filter((r) => r.ok && r.duplicate)
  addEvent(
    state,
    'scope-confirmed',
    `代班确认入口完成：凭据 ${receipt.receiptId} 范围「${receipt.scopeLabel}」，新确认 ${confirmed.length} 份，重放去重 ${duplicates.length} 份；唯一范围确认结果 ${scopeConfirmation.confirmationId}`,
    { receiptId: receipt.receiptId, confirmationId: scopeConfirmation.confirmationId },
    at,
  )
  return {
    ok: true,
    receipt,
    results,
    scopeConfirmation,
    confirmedCount: confirmed.length,
    duplicateCount: duplicates.length,
    message: `范围确认完成：新增确认 ${confirmed.length} 份，重复投递拦截 ${duplicates.length} 份`,
  }
}

/** 生成/更新凭据对应的唯一范围确认结果（聚合该凭据下全部有效记录）。 */
export function upsertScopeConfirmation(state, receipt, at = nowISO()) {
  const confirmationId = `CF-SCOPE-${receipt.receiptId}`
  const records = state.records.filter(
    (r) => r.receiptId === receipt.receiptId && r.status === '已确认',
  )
  const materialIds = [...new Set(records.map((r) => r.materialId))]
  const collectors = [...new Set(records.map((r) => r.collectorName))]
  let scopeConf = state.confirmations.find((c) => c.confirmationId === confirmationId)
  if (!scopeConf) {
    scopeConf = {
      confirmationId,
      kind: 'delegation-scope',
      receiptId: receipt.receiptId,
      credentialCode: receipt.credentialCode,
      scope: receipt.scope,
      scopeLabel: receipt.scopeLabel,
      operatorName: receipt.substituteName,
      operatorRole: '代班签收人',
      originalAssignee: receipt.originalAssignee,
      recordIds: [],
      materialIds: [],
      collectors: [],
      result: '已确认',
      confirmedAt: at,
      summary: '',
    }
    state.confirmations.push(scopeConf)
  }
  scopeConf.recordIds = records.map((r) => r.recordId)
  scopeConf.materialIds = materialIds
  scopeConf.collectors = collectors
  scopeConf.confirmedAt = at
  scopeConf.result = records.length ? '已确认' : '待材料'
  scopeConf.summary = `代班凭据 ${receipt.credentialCode}（${receipt.scopeLabel}）的唯一确认结果：涵盖 ${records.length} 份巡检，采集者 ${collectors.join('、') || '—'}，签收办理人 ${receipt.substituteName}。`
  return scopeConf
}

/**
 * 队列恢复入口（入口二）：恢复单条在途材料。
 * 若该材料范围存在已签收凭据，则经凭据提交；否则判定为「不在本次代班确认范围」，
 * 保留为待补办材料并指明责任人（原采集人），绝不越权确认。
 */
export function resumeMaterial(state, materialId, input = {}) {
  const material = state.materials.find((m) => m.materialId === materialId)
  if (!material) return fail('MATERIAL_NOT_FOUND', `没有找到材料 ${materialId}`)
  const target = scopeFromMaterial(material)

  // 已确认材料的恢复 = 重放，交给幂等逻辑处理。
  if (material.lifecycle === 'confirmed') {
    return submitMaterial(state, {
      materialId,
      receiptId: state.records.find((r) => r.materialId === materialId)?.receiptId || undefined,
      entry: input.entry || 'queue-replay',
      now: input.now,
    })
  }

  const receipt = activeReceiptFor(state, target)
  if (!receipt) {
    material.lifecycle = 'held'
    material.holdReason = `不在任何已签收代班凭据范围（${scopeLabel(target)}），需原采集人${material.collectorName}补办`
    addEvent(
      state,
      'out-of-scope-hold',
      `材料「${material.title}」恢复提交时发现不在代班签收范围，保留为待补办，责任人：原采集人 ${material.collectorName}`,
      { materialId, ownerName: material.collectorName },
      input.now,
    )
    return fail(
      'OUT_OF_RECEIPT_SCOPE',
      `「${material.title}」属于「${scopeLabel(target)}」，不在东垄代班签收凭据范围内；已保留为待补办材料，仍需 ${material.collectorName} 办理田边观察`,
      { material },
    )
  }
  return submitMaterial(state, {
    materialId,
    receiptId: receipt.receiptId,
    entry: input.entry || 'queue-resume',
    now: input.now,
  })
}

/** 恢复本机队列中的全部未确认材料（两个入口共用同一套去重台账）。 */
export function flushQueue(state, input = {}) {
  const pending = state.materials.filter((m) =>
    ['queued', 'received', 'held', 'blocked'].includes(m.lifecycle),
  )
  const results = pending.map((m) =>
    resumeMaterial(state, m.materialId, { entry: 'queue-flush', now: input.now }),
  )
  return {
    ok: true,
    total: pending.length,
    results,
    confirmed: results.filter((r) => r.ok && !r.duplicate),
    duplicates: results.filter((r) => r.ok && r.duplicate),
    held: results.filter((r) => !r.ok && (r.code === 'OUT_OF_RECEIPT_SCOPE' || r.code === 'RECEIPT_SCOPE_MISMATCH')),
    message: `队列恢复完成：成功确认 ${results.filter((r) => r.ok && !r.duplicate).length} 份，重放去重 ${results.filter((r) => r.duplicate).length} 份，超出凭据范围保留 ${results.filter((r) => !r.ok).length} 份`,
  }
}

/** 显式重放一条已确认记录（模拟迟到材料再次投递 / 重试）。 */
export function replayRecord(state, recordId, now) {
  const record = state.records.find((r) => r.recordId === recordId)
  if (!record) return fail('RECORD_NOT_FOUND', `没有找到记录 ${recordId}`)
  return submitMaterial(state, {
    materialId: record.materialId,
    receiptId: record.receiptId || undefined,
    entry: 'replay',
    now,
  })
}

/** 原采集人补办指定材料（田边观察的正式办理入口）。 */
export function makeupMaterial(state, materialId, input = {}) {
  const material = state.materials.find((m) => m.materialId === materialId)
  if (!material) return fail('MATERIAL_NOT_FOUND', `没有找到材料 ${materialId}`)
  return submitMaterial(state, {
    materialId,
    asCollector: true,
    entry: input.entry || 'makeup',
    now: input.now,
  })
}

/** 接班人本人提交自己的东垄巡检（经东垄凭据授权，采集人=接班人自己）。 */
export function submitSuccessorInspection(state, input = {}) {
  const receipt =
    state.receipts.find((r) => r.receiptId === input.receiptId) ||
    activeReceiptFor(state, DL_SCOPE)
  if (!receipt || receipt.status !== '已签收') {
    return fail('RECEIPT_REQUIRED', '接班人提交本人东垄巡检前，需要先完成东垄任务的代班签收')
  }
  const submission = {
    materialId: input.materialId || MAT_LI_DL,
    dedupeKey: `inspection:${input.materialId || MAT_LI_DL}`,
    taskId: DL_SCOPE.taskId,
    taskCode: DL_SCOPE.taskCode,
    taskTitle: DL_SCOPE.taskTitle,
    date: DL_SCOPE.date,
    plot: DL_SCOPE.plot,
    plotCode: DL_SCOPE.plotCode,
    kind: '巡检',
    title: input.title || '东垄巡检 · 接班人本人巡检',
    note:
      input.note ||
      '接班人李四签收代班凭据后到田提交的本人巡检：东垄中段水稻分蘖正常，长势良好，未见明显病虫害。',
    stage: input.stage || '分蘖期',
    score: input.score || '良',
    point: input.point || { lat: 30.28655, lon: 120.15741, accuracy: 6 },
    collectorName: input.collectorName || receipt.substituteName,
    collectorId: input.collectorId || receipt.substituteId,
    createdAt: input.createdAt || '2026-12-03T09:10:00+08:00',
  }
  return submitMaterial(state, {
    submission,
    receiptId: receipt.receiptId,
    entry: input.entry || 'submit-form',
    now: input.now,
  })
}

/**
 * 一键执行标准交接剧本（幂等）：
 * 签发并签收东垄凭据 → 入口二恢复张三东垄迟到材料 → 入口一凭据范围确认（形成唯一
 * 范围确认结果并触发重放去重）→ 恢复田边材料（越界保留给张三补办）→ 接班人提交
 * 本人东垄巡检 → 重放张三东垄记录验证幂等 → 输出核对报告。
 */
export function runCanonicalFlow(state, input = {}) {
  const steps = []
  let receipt = state.receipts.find(
    (r) => r.taskId === TASK_DL_ID && r.status === '已签收',
  )
  if (!receipt) {
    const issued = issueAndSignReceipt(state, {
      taskId: TASK_DL_ID,
      substituteName: PERSON.LI.name,
      substituteId: PERSON.LI.id,
      now: input.now,
    })
    steps.push({ step: 'issue-receipt', ...issued })
    if (!issued.ok) return { ok: false, steps, error: issued }
    receipt = issued.receipt
  } else {
    steps.push({ step: 'issue-receipt', ok: true, reused: true, receipt })
  }

  const resumeDl = resumeMaterial(state, MAT_ZS_DL, { entry: 'queue-resume', now: input.now })
  steps.push({ step: 'resume-zhang-donglong-via-queue', ...resumeDl })

  const scopeConfirm = confirmScopedMaterials(state, receipt.receiptId, {
    entry: 'delegation-confirm',
    now: input.now,
  })
  steps.push({ step: 'confirm-via-delegation-entry', ...scopeConfirm })

  const resumeTb = resumeMaterial(state, MAT_ZS_TB, { entry: 'queue-flush', now: input.now })
  steps.push({ step: 'resume-tianbian-out-of-scope', ...resumeTb })

  const liSubmit = submitSuccessorInspection(state, { entry: 'submit-form', now: input.now })
  steps.push({ step: 'successor-own-inspection', ...liSubmit })

  const replay = replayRecord(state, `REC-${MAT_ZS_DL.replace(/^MAT-/, '')}`, input.now)
  steps.push({ step: 'replay-zhang-donglong', ...replay })

  const report = verifyScenario(state)
  return { ok: true, steps, report }
}

/**
 * 从手机台账核对：唯一确认结果、两位采集者、田边观察的办理责任人、重放去重情况。
 * 返回结构化报告（UI 渲染 + window.FieldDesk.verify() + 自动化断言共用）。
 */
export function verifyScenario(state) {
  const dlReceipt =
    state.receipts.find((r) => r.receiptId === RECEIPT_DL_ID && r.status === '已签收') ||
    state.receipts.find((r) => r.status === '已签收' && sameScope(r.scope, DL_SCOPE)) ||
    null

  const dlRecords = state.records.filter((r) => r.taskId === TASK_DL_ID)
  const tbMaterial = state.materials.find((m) => m.materialId === MAT_ZS_TB)
  const tbRecord = state.records.find((r) => r.taskId === TASK_TB_ID && r.status === '已确认')
  const zsDlRecord = state.records.find((r) => r.dedupeKey === `inspection:${MAT_ZS_DL}`)
  const liDlRecord = state.records.find((r) => r.dedupeKey === `inspection:${MAT_LI_DL}`)

  // 幂等完整性：每个 dedupeKey 至多一条有效记录。
  const counts = new Map()
  for (const r of state.records.filter((r) => r.status === '已确认')) {
    counts.set(r.dedupeKey, (counts.get(r.dedupeKey) || 0) + 1)
  }
  const duplicateGroups = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .map(([dedupeKey, count]) => ({ dedupeKey, count }))
  const replayBlockedCount = state.records.reduce((sum, r) => sum + (r.replayCount || 0), 0)

  // 东垄任务下的两位采集者（按记录的 collectorName 去重，保留各自记录）。
  const collectorMap = new Map()
  for (const r of dlRecords) {
    if (!collectorMap.has(r.collectorName)) {
      collectorMap.set(r.collectorName, {
        name: r.collectorName,
        id: r.collectorId,
        recordIds: [],
        materialIds: [],
        asHandled: new Set(),
      })
    }
    const item = collectorMap.get(r.collectorName)
    item.recordIds.push(r.recordId)
    item.materialIds.push(r.materialId)
    if (r.handledByName) item.asHandled.add(r.handledByName)
  }
  const collectors = [...collectorMap.values()].map((c) => ({
    name: c.name,
    id: c.id,
    recordIds: c.recordIds,
    materialIds: c.materialIds,
  }))

  let scopeConfirmation = dlReceipt
    ? state.confirmations.find((c) => c.confirmationId === `CF-SCOPE-${dlReceipt.receiptId}`) || null
    : null
  if (scopeConfirmation && dlReceipt) {
    // 范围确认结果是该凭据下全部有效记录的唯一聚合视图，每次核对都按台账重算，
    // 避免接班人本人巡检稍后提交后聚合里漏掉第二位采集者。
    const scopeRecords = state.records.filter(
      (r) => r.receiptId === dlReceipt.receiptId && r.status === '已确认',
    )
    scopeConfirmation = {
      ...scopeConfirmation,
      recordIds: scopeRecords.map((r) => r.recordId),
      materialIds: [...new Set(scopeRecords.map((r) => r.materialId))],
      collectors: [...new Set(scopeRecords.map((r) => r.collectorName))],
      result: scopeRecords.length ? '已确认' : '待材料',
      summary: `代班凭据 ${dlReceipt.credentialCode}（${dlReceipt.scopeLabel}）的唯一确认结果：涵盖 ${scopeRecords.length} 份巡检，采集者 ${[
        ...new Set(scopeRecords.map((r) => r.collectorName)),
      ].join('、') || '—'}，签收办理人 ${dlReceipt.substituteName}。`,
    }
  }

  // 未纳入本次确认、需要补办的原始材料。
  const outstanding = state.materials
    .filter((m) => m.lifecycle !== 'confirmed')
    .map((m) => ({
      materialId: m.materialId,
      title: m.title,
      taskTitle: m.taskTitle,
      date: m.date,
      plot: m.plot,
      ownerName: m.collectorName,
      lifecycle: m.lifecycle,
      reason: m.holdReason || '尚未确认',
      coveredByReceipt: dlReceipt ? sameScope(dlReceipt.scope, scopeFromMaterial(m)) : false,
    }))

  const tianbian = {
    materialId: MAT_ZS_TB,
    title: '田边观察',
    scope: TB_SCOPE,
    ownerName: PERSON.ZHANG.name, // 原采集人 / 原接单人
    coveredByDonglongReceipt: dlReceipt ? sameScope(dlReceipt.scope, TB_SCOPE) : false,
    status: tbRecord ? '已补办确认' : '待补办',
    recordId: tbRecord?.recordId || null,
    stillNeedsHandlingBy: tbRecord ? null : PERSON.ZHANG.name,
    reason:
      '田边观察是当天独立任务（地块「田边」），东垄代班签收凭据只涵盖东垄巡检 / 2026-12-03 / 东垄，不覆盖该材料',
  }

  const checks = [
    {
      id: 'receipt-exists',
      label: '已向东垄接班人签发并签收代班签收凭据',
      pass: !!dlReceipt,
      detail: dlReceipt ? `${dlReceipt.receiptId}（${dlReceipt.credentialCode}），签收人 ${dlReceipt.substituteName}` : '缺少签收凭据',
    },
    {
      id: 'receipt-scope-exact',
      label: '一份签收只涵盖指定任务、日期和地块（东垄巡检 · 2026-12-03 · 东垄）',
      pass: !!dlReceipt && sameScope(dlReceipt.scope, DL_SCOPE) && !sameScope(dlReceipt.scope, TB_SCOPE),
      detail: dlReceipt ? `凭据范围：${dlReceipt.scopeLabel}` : '无凭据',
    },
    {
      id: 'zhang-donglong-unique',
      label: '张三交接前的东垄巡检已由签收人提交成功，且仅一份有效记录',
      pass:
        !!zsDlRecord &&
        zsDlRecord.status === '已确认' &&
        zsDlRecord.collectorName === PERSON.ZHANG.name &&
        zsDlRecord.handledByName === PERSON.LI.name &&
        counts.get(`inspection:${MAT_ZS_DL}`) === 1,
      detail: zsDlRecord
        ? `${zsDlRecord.recordId} / ${zsDlRecord.confirmationId}，采集人 ${zsDlRecord.collectorName}，接手人 ${zsDlRecord.handledByName}，重放 ${zsDlRecord.replayCount} 次`
        : '东垄迟到材料尚未确认',
    },
    {
      id: 'replay-no-duplicate',
      label: '同一份巡检重放后不另建有效记录',
      pass: duplicateGroups.length === 0,
      detail:
        duplicateGroups.length === 0
          ? `全部 ${state.records.filter((r) => r.status === '已确认').length} 条有效记录按材料去重；累计拦截重放 ${replayBlockedCount} 次`
          : `发现重复有效记录：${JSON.stringify(duplicateGroups)}`,
    },
    {
      id: 'names-preserved',
      label: '在途巡检保留采集人与接手人各自名字，未把代班人当成所有材料采集者',
      pass:
        !!zsDlRecord &&
        zsDlRecord.collectorName === PERSON.ZHANG.name &&
        zsDlRecord.handledByName === PERSON.LI.name,
      detail: zsDlRecord
        ? `张三的东垄材料：采集人=张三，接手/代班办理人=李四`
        : '缺少张三东垄记录',
    },
    {
      id: 'two-collectors',
      label: '东垄任务核对到两位采集者（张三、李四）',
      pass: collectors.some((c) => c.name === PERSON.ZHANG.name) && collectors.some((c) => c.name === PERSON.LI.name),
      detail: collectors.length ? `采集者：${collectors.map((c) => c.name).join('、')}` : '暂无东垄确认记录',
    },
    {
      id: 'scope-confirmation-unique',
      label: '凭据范围产生唯一确认结果（CF-SCOPE）',
      pass: !!scopeConfirmation && scopeConfirmation.confirmationId === `CF-SCOPE-${RECEIPT_DL_ID}`,
      detail: scopeConfirmation
        ? `${scopeConfirmation.confirmationId}：${scopeConfirmation.summary}`
        : '尚无范围确认结果',
    },
    {
      id: 'tianbian-owner',
      label: '提交东垄后，田边观察仍需原采集人张三补办（不在本次确认范围）',
      pass: tianbian.status === '待补办' && tianbian.stillNeedsHandlingBy === PERSON.ZHANG.name,
      detail:
        tianbian.status === '待补办'
          ? `田边观察 ${MAT_ZS_TB} 仍待办理，责任人：${PERSON.ZHANG.name}`
          : `田边观察已由 ${tbRecord?.collectorName || '?'} 补办确认（${tbRecord?.recordId}）`,
    },
    {
      id: 'materials-queryable',
      label: '双方采集的材料确认前均须可查（队列台账可核对）',
      pass: state.materials.some((m) => m.materialId === MAT_ZS_DL) && state.materials.some((m) => m.materialId === MAT_ZS_TB),
      detail: `台账材料 ${state.materials.length} 份：${state.materials.map((m) => `${m.collectorName}·${m.title}（${m.lifecycle}）`).join('；')}`,
    },
  ]

  const allPass = checks.every((c) => c.pass)
  let conclusion
  if (!dlReceipt) {
    conclusion =
      '当前为交接前初始态：张三的「东垄巡检」与独立「田边观察」均在本机队列且接收回执可查，尚未签发代班签收凭据。请在「代班签收」为东垄任务办理代班，再恢复东垄材料；田边观察不在该凭据范围，提交后仍需原采集人张三补办。'
  } else if (tianbian.status === '待补办') {
    conclusion = `东垄代班交接已闭环：唯一范围确认结果为 ${scopeConfirmation?.confirmationId || '（待生成）'}，东垄记录保留两位采集者——张三（交接前离线采集的东垄迟到材料）与李四（接班人本人巡检 / 凭据签收办理）；提交完成后，当天独立的「田边观察」不在签收凭据范围内，仍需由原采集人张三补办。`
  } else {
    conclusion = `东垄代班交接与田边补办均已完成；东垄唯一范围确认结果 ${scopeConfirmation?.confirmationId || '（待生成）'}，两位采集者为张三、李四；田边观察已由 ${tbRecord?.collectorName || '原采集人'} 补办确认。`
  }

  return {
    generatedAt: nowISO(),
    allPass,
    conclusion,
    receipt: dlReceipt ? serializeReceipt(dlReceipt) : null,
    scopeConfirmation: scopeConfirmation ? { ...scopeConfirmation } : null,
    donglongRecords: dlRecords.map((r) => ({
      recordId: r.recordId,
      confirmationId: r.confirmationId,
      materialId: r.materialId,
      dedupeKey: r.dedupeKey,
      title: r.title,
      collectorName: r.collectorName,
      handledByName: r.handledByName,
      receiptId: r.receiptId,
      receiptCode: r.receiptCode,
      status: r.status,
      submittedAt: r.submittedAt,
      entry: r.entry,
      replayCount: r.replayCount || 0,
    })),
    collectors,
    tianbian,
    outstanding,
    duplicateGroups,
    replayBlockedCount,
    checks,
  }
}

function serializeReceipt(r) {
  return {
    receiptId: r.receiptId,
    credentialCode: r.credentialCode,
    status: r.status,
    scope: r.scope,
    scopeLabel: r.scopeLabel,
    originalAssignee: r.originalAssignee,
    substituteName: r.substituteName,
    issuedAt: r.issuedAt,
    signedAt: r.signedAt,
    signerName: r.signerName,
    permissions: r.permissions,
    limits: r.limits,
  }
}
