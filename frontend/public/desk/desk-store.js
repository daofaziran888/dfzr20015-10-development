/**
 * 手机端本机存储：
 * - DB `field-notebook-v1` 升级到 v2：
 *   - `observations`：原有「现场观察」日志（keyPath id），保持旧行为；
 *   - `desk_state`：代班交接台账的单一状态行（keyPath key，当前行为 'current'）。
 * 所有业务状态都由 delegation-core 的纯函数流转，这里只负责落盘。
 */

const DB_NAME = 'field-notebook-v1'
const DB_VERSION = 2
const OBS_STORE = 'observations'
const STATE_STORE = 'desk_state'
const STATE_KEY = 'current'

let dbPromise = null

export function openDeskDB() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(OBS_STORE)) {
        db.createObjectStore(OBS_STORE, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STATE_STORE)) {
        db.createObjectStore(STATE_STORE, { keyPath: 'key' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('本机数据库打开失败'))
  })
  return dbPromise
}

function txPromise(db, storeNames, mode, worker) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, mode)
    const result = worker(tx)
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(tx.error || new Error('本机存储事务中止'))
    tx.onerror = () => reject(tx.error || new Error('本机存储写入失败'))
  })
}

export async function listObservations() {
  const db = await openDeskDB()
  return txPromise(db, OBS_STORE, 'readonly', (tx) => {
    const req = tx.objectStore(OBS_STORE).getAll()
    return new Promise((resolve, reject) => {
      req.onsuccess = () =>
        resolve((req.result || []).sort((a, b) => String(b.created).localeCompare(String(a.created))))
      req.onerror = () => reject(req.error)
    })
  })
}

export async function putObservation(row) {
  const db = await openDeskDB()
  await txPromise(db, OBS_STORE, 'readwrite', (tx) => {
    tx.objectStore(OBS_STORE).put(row)
  })
}

export async function loadDeskState() {
  const db = await openDeskDB()
  const row = await txPromise(db, STATE_STORE, 'readonly', (tx) => {
    const req = tx.objectStore(STATE_STORE).get(STATE_KEY)
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => reject(req.error)
    })
  })
  return row?.state || null
}

export async function saveDeskState(state) {
  const db = await openDeskDB()
  await txPromise(db, STATE_STORE, 'readwrite', (tx) => {
    tx.objectStore(STATE_STORE).put({ key: STATE_KEY, state, savedAt: new Date().toISOString() })
  })
}

/** 清空代班台账（重置场景用），不影响原现场观察日志。 */
export async function clearDeskState() {
  const db = await openDeskDB()
  await txPromise(db, STATE_STORE, 'readwrite', (tx) => {
    tx.objectStore(STATE_STORE).delete(STATE_KEY)
  })
}
