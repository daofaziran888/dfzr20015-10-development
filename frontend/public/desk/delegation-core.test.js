/**
 * 手机端代班签收核心规则测试（与 /desk 页面共用 public/desk/delegation-core.js）。
 * 覆盖：凭据范围三元组、幂等重放、双方署名保留、接收回执、唯一范围确认结果、
 * 田边观察越界保留给原采集人、标准交接剧本的最终核对结论。
 */
import { describe, it, expect } from 'vitest'
import * as C from './delegation-core.js'

const NOW = '2026-12-03T12:00:00+08:00'

function seeded() {
  return C.createScenarioState()
}

function signDonglong(state, substitute = '李四') {
  return C.issueAndSignReceipt(state, {
    taskId: C.TASK_DL_ID,
    substituteName: substitute,
    substituteId: C.PERSON.LI.id,
    now: NOW,
  })
}

describe('交接场景初始态', () => {
  it('播种东垄巡检与独立田边观察，且两份材料都有接收回执和采集人署名', () => {
    const state = seeded()
    expect(state.tasks).toHaveLength(2)
    const dl = state.materials.find((m) => m.materialId === C.MAT_ZS_DL)
    const tb = state.materials.find((m) => m.materialId === C.MAT_ZS_TB)
    expect(dl.collectorName).toBe('张三')
    expect(dl.taskTitle).toBe('东垄巡检')
    expect(dl.plot).toBe('东垄')
    expect(dl.date).toBe('2026-12-03')
    expect(dl.receiveReceipt.ackNo).toBe('ACK-ZS-DL-001')
    expect(tb.collectorName).toBe('张三')
    expect(tb.taskTitle).toBe('田边观察')
    expect(tb.plot).toBe('田边')
    expect(tb.receiveReceipt.ackNo).toBe('ACK-ZS-TB-001')
    // 交接前没有任何凭据或确认记录
    expect(state.receipts).toEqual([])
    expect(state.records).toEqual([])
  })

  it('东垄与田边范围三元组互不相同', () => {
    expect(C.sameScope(C.DL_SCOPE, C.TB_SCOPE)).toBe(false)
    expect(C.sameScope(C.DL_SCOPE, { ...C.DL_SCOPE })).toBe(true)
    expect(C.sameScope(C.DL_SCOPE, { ...C.DL_SCOPE, date: '2026-12-04' })).toBe(false)
  })
})

describe('代班签收凭据', () => {
  it('签发并签收东垄凭据，编号与范围固定，会话切换为接班人', () => {
    const state = seeded()
    const r = signDonglong(state)
    expect(r.ok).toBe(true)
    expect(r.receipt.receiptId).toBe('RCPT-DL-20261203')
    expect(r.receipt.credentialCode).toBe('DB-DL-20261203-LISI')
    expect(r.receipt.status).toBe('已签收')
    expect(r.receipt.scope).toMatchObject({ taskTitle: '东垄巡检', date: '2026-12-03', plot: '东垄' })
    expect(r.receipt.originalAssignee).toBe('张三')
    expect(r.receipt.substituteName).toBe('李四')
    expect(state.session.operatorName).toBe('李四')
  })

  it('同一范围重复办理幂等复用，不产生第二份凭据', () => {
    const state = seeded()
    const first = signDonglong(state)
    const second = C.issueAndSignReceipt(state, { taskId: C.TASK_DL_ID, substituteName: '李四', now: NOW })
    expect(second.ok).toBe(true)
    expect(second.reused).toBe(true)
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId)
    expect(state.receipts).toHaveLength(1)
  })

  it('缺少接班人姓名被拒绝', () => {
    const state = seeded()
    const r = C.issueReceipt(state, { taskId: C.TASK_DL_ID, substituteName: '  ' })
    expect(r.ok).toBe(false)
    expect(r.code).toBe('SUBSTITUTE_REQUIRED')
  })
})

describe('凭据范围限定', () => {
  it('东垄凭据不能确认田边观察材料（任务与地块都不同）', () => {
    const state = seeded()
    signDonglong(state)
    const r = C.submitMaterial(state, {
      materialId: C.MAT_ZS_TB,
      receiptId: C.RECEIPT_DL_ID,
      entry: 'test',
      now: NOW,
    })
    expect(r.ok).toBe(false)
    expect(r.code).toBe('RECEIPT_SCOPE_MISMATCH')
    expect(state.records).toEqual([])
    const tb = state.materials.find((m) => m.materialId === C.MAT_ZS_TB)
    expect(tb.lifecycle).toBe('held')
  })

  it('未签收凭据不能用于提交', () => {
    const state = seeded()
    C.issueReceipt(state, { taskId: C.TASK_DL_ID, substituteName: '李四', now: NOW })
    const r = C.submitMaterial(state, {
      materialId: C.MAT_ZS_DL,
      receiptId: 'RCPT-DL-20261203',
      now: NOW,
    })
    expect(r.ok).toBe(false)
    expect(r.code).toBe('RECEIPT_NOT_SIGNED')
  })

  it('无凭据恢复田边材料时保留为待补办并指明责任人张三', () => {
    const state = seeded()
    const r = C.resumeMaterial(state, C.MAT_ZS_TB, { entry: 'queue-flush', now: NOW })
    expect(r.ok).toBe(false)
    expect(r.code).toBe('OUT_OF_RECEIPT_SCOPE')
    expect(r.message).toContain('张三')
    expect(state.records).toEqual([])
    const tb = state.materials.find((m) => m.materialId === C.MAT_ZS_TB)
    expect(tb.lifecycle).toBe('held')
    expect(tb.holdReason).toContain('张三')
  })
})

describe('幂等重放与署名保留', () => {
  it('张三的东垄材料经李四凭据提交后，两个入口重复投递都只复用同一确认结果', () => {
    const state = seeded()
    signDonglong(state)

    // 入口二：队列恢复
    const viaQueue = C.resumeMaterial(state, C.MAT_ZS_DL, { entry: 'queue-resume', now: NOW })
    expect(viaQueue.ok).toBe(true)
    expect(viaQueue.duplicate).toBeFalsy()
    const recordId = 'REC-ZS-DL-001'
    expect(viaQueue.record.recordId).toBe(recordId)
    expect(viaQueue.record.confirmationId).toBe('CF-REC-ZS-DL-001')
    // 采集人保留张三，接手办理人是签收人李四
    expect(viaQueue.record.collectorName).toBe('张三')
    expect(viaQueue.record.handledByName).toBe('李四')
    expect(viaQueue.record.receiptId).toBe(C.RECEIPT_DL_ID)

    // 入口一：代班确认入口对同一材料再次提交
    const viaDelegate = C.submitMaterial(state, {
      materialId: C.MAT_ZS_DL,
      receiptId: C.RECEIPT_DL_ID,
      entry: 'delegation-confirm',
      now: NOW,
    })
    expect(viaDelegate.ok).toBe(true)
    expect(viaDelegate.duplicate).toBe(true)
    expect(viaDelegate.reused).toBe(true)
    expect(viaDelegate.record.recordId).toBe(recordId)

    // 显式重放记录
    const replay = C.replayRecord(state, recordId, NOW)
    expect(replay.duplicate).toBe(true)

    // 任何重放都不得另建有效记录
    const valid = state.records.filter((r) => r.status === '已确认')
    expect(valid).toHaveLength(1)
    expect(valid[0].replayCount).toBe(2) // 入口一 + 显式重放
    const counts = new Map()
    for (const r of valid) counts.set(r.dedupeKey, (counts.get(r.dedupeKey) || 0) + 1)
    expect([...counts.values()]).toEqual([1])
    expect(state.events.some((e) => e.type === 'replay-blocked')).toBe(true)
  })

  it('接班人本人提交的东垄巡检采集人是李四，不会被记到张三名下', () => {
    const state = seeded()
    signDonglong(state)
    const r = C.submitSuccessorInspection(state, { now: NOW })
    expect(r.ok).toBe(true)
    expect(r.record.collectorName).toBe('李四')
    expect(r.record.handledByName).toBe('李四')
    expect(r.record.receiptId).toBe(C.RECEIPT_DL_ID)
    const collectors = C.verifyScenario(state).collectors.map((c) => c.name)
    expect(collectors).toContain('李四')
  })

  it('田边材料可由原采集人张三本人补办，署名与办理人都是张三', () => {
    const state = seeded()
    signDonglong(state)
    const r = C.makeupMaterial(state, C.MAT_ZS_TB, { now: NOW })
    expect(r.ok).toBe(true)
    expect(r.record.collectorName).toBe('张三')
    expect(r.record.handledByName).toBe('张三')
    expect(r.record.receiptId).toBeNull()
    const report = C.verifyScenario(state)
    expect(report.tianbian.status).toBe('已补办确认')
    expect(report.tianbian.stillNeedsHandlingBy).toBeNull()
  })
})

describe('标准交接剧本与手机核对报告', () => {
  it('完整剧本后：唯一范围确认结果、两位采集者、田边仍归张三补办、重放无重复', () => {
    const state = seeded()
    const flow = C.runCanonicalFlow(state, { now: NOW })
    expect(flow.ok).toBe(true)

    // 东垄有效记录恰好两份：张三的迟到材料 + 李四本人巡检
    const dlRecords = state.records.filter((r) => r.taskId === C.TASK_DL_ID)
    expect(dlRecords).toHaveLength(2)
    const zs = dlRecords.find((r) => r.materialId === C.MAT_ZS_DL)
    const li = dlRecords.find((r) => r.materialId === C.MAT_LI_DL)
    expect(zs.collectorName).toBe('张三')
    expect(zs.handledByName).toBe('李四')
    expect(li.collectorName).toBe('李四')
    expect(li.handledByName).toBe('李四')

    // 凭据下只有一个确定性的范围确认结果
    const scopeConfs = state.confirmations.filter((c) => c.kind === 'delegation-scope')
    expect(scopeConfs).toHaveLength(1)
    expect(scopeConfs[0].confirmationId).toBe('CF-SCOPE-RCPT-DL-20261203')

    // 田边观察未被确认，仍待张三补办
    const tb = state.materials.find((m) => m.materialId === C.MAT_ZS_TB)
    expect(tb.lifecycle).toBe('held')
    expect(state.records.some((r) => r.taskId === C.TASK_TB_ID)).toBe(false)

    const report = C.verifyScenario(state)
    expect(report.allPass).toBe(true)
    expect(report.duplicateGroups).toEqual([])
    expect(report.collectors.map((c) => c.name).sort()).toEqual(['张三', '李四'])
    expect(report.tianbian.status).toBe('待补办')
    expect(report.tianbian.stillNeedsHandlingBy).toBe('张三')
    expect(report.scopeConfirmation.confirmationId).toBe('CF-SCOPE-RCPT-DL-20261203')
    expect(report.scopeConfirmation.collectors.sort()).toEqual(['张三', '李四'])
    const tianbianCheck = report.checks.find((c) => c.id === 'tianbian-owner')
    expect(tianbianCheck.pass).toBe(true)
    expect(report.conclusion).toContain('张三补办')
  })

  it('剧本幂等：再次执行不会产生新记录或第二份范围确认', () => {
    const state = seeded()
    C.runCanonicalFlow(state, { now: NOW })
    const recordsAfterFirst = state.records.length
    const confsAfterFirst = state.confirmations.filter((c) => c.kind === 'delegation-scope').length
    const second = C.runCanonicalFlow(state, { now: NOW })
    expect(second.ok).toBe(true)
    expect(state.records.length).toBe(recordsAfterFirst)
    expect(state.confirmations.filter((c) => c.kind === 'delegation-scope')).toHaveLength(confsAfterFirst)
    // 再次剧本中的重放继续累计拦截，但记录数不变
    expect(C.verifyScenario(state).duplicateGroups).toEqual([])
  })

  it('全新初始态的核对报告明确提示尚未办理且田边责任人是张三', () => {
    const report = C.verifyScenario(seeded())
    expect(report.allPass).toBe(false)
    expect(report.receipt).toBeNull()
    expect(report.tianbian.stillNeedsHandlingBy).toBe('张三')
    expect(report.conclusion).toContain('尚未签发代班签收凭据')
  })

  it('flushQueue 在无凭据时只保留越界材料，不创建任何记录', () => {
    const state = seeded()
    const r = C.flushQueue(state, { now: NOW })
    expect(r.total).toBe(2)
    expect(r.confirmed).toHaveLength(0)
    expect(r.held).toHaveLength(2)
    expect(state.records).toEqual([])
    expect(state.materials.every((m) => m.lifecycle === 'held')).toBe(true)
  })
})
