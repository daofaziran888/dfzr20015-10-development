import { $, action, notify } from "./client.js";
import { listObservations, putObservation } from "./desk-store.js";
import { bootDesk } from "./desk-app.js";

// 原有「现场观察」日志：继续使用 field-notebook-v1 数据库的 observations 存储
// （已由 desk-store 升级到 v2，存储与字段保持不变）。
async function records() {
  return listObservations();
}
async function store(row) {
  return putObservation(row);
}

const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
$("location").textContent = coordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});
async function refresh() {
  const items = await records();
  const box = $("items");
  box.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.textContent = "本机尚无观察记录。";
    box.append(empty);
    return;
  }
  for (const row of items) {
    const el = document.createElement("article");
    const title = document.createElement("strong");
    const text = document.createElement("p");
    const meta = document.createElement("small");
    title.textContent = row.site;
    text.textContent = row.note;
    meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;
    el.append(title, text, meta);
    box.append(el);
  }
}
action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  await store({ ...draft, created: new Date().toISOString() });
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = coordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备");
});
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await records(), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
refresh().catch((e) => notify(e.message, true));

// 代班签收 / 任务队列 / 确认核对模块（手机端派发任务能力）。
bootDesk().catch((e) => notify(e?.message || "代班模块启动失败", true));

if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
