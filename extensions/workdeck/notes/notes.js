/* Notes tab: the list of notes, one note's memos, and the writing helper (a chat with an agent that is recorded into the
 * memo as it happens). Storage lives in store.js; opened from the sidebar menus (with a scope) or the quick-note
 * modal ("all notes"). */
const SC = ctx.scope || null; // the scope this tab was opened for; null shows every note
// sel: the memo open in the editor · q / nq: the memo / note search · pending: typed changes not written to the file yet
// nsort / msort: how the note list and the memo list are ordered (remembered in storage, see loadSorts)
const S = { hdraft: "", notes: [], filter: SC ? (SC.kind === "ws" ? "all" : SC.kind) : "all", cur: null, known: new Set(), sel: null, q: "", nq: "", pending: false, delId: null, projects: [], workspaces: [], members: {}, view: "note", panel: null, nsort: { by: "mtime", dir: "desc" }, msort: { by: "ts", dir: "desc" } };
let H = null; // the running helper session: { note, entry, agent, sid, screen, miss, busy, dirty, lastRaw }
/* Before: the helper's session id and heartbeat files were /tmp/workdeck-helper-session and /tmp/workdeck-hb-<session>.
 * Now: both live in ~/.local/share/workdeck/run (the private folder agent launches already use), the session id read back
 * is accepted only as [A-Za-z0-9._-], and it reaches shell commands through the environment, not the command text.
 * Why: /tmp is shared by every account, so another user could have pre-created the file and supplied the "session id".
 * Affects: the writing helper only. */
const HELPER_SID_FILE = '"$HOME/.local/share/workdeck/run/helper-session"';
const SID_OK = /^[A-Za-z0-9._-]+$/;
const POLL_MS = 3000;
/* Safety net against stray agents: the notes page refreshes the heartbeat file run/hb-<session> every few seconds while
 * the helper runs. This watchdog starts with the agent (in a detached subshell, so the terminal prints no job line) and, once that
 * file has not been touched for 3 minutes (the tab was closed, the page crashed, the extension reloaded), ends the
 * agent's session. It also stops by itself when its shell is gone. */
const MUXY_BIN = "/Applications/Muxy.app/Contents/MacOS/muxy";
const HELPER_WATCHDOG = `{ HB="$HOME/.local/share/workdeck/run/hb-$MUXY_SESSION_ID"; touch "$HB"; ( ( while sleep 15; do kill -0 $$ 2>/dev/null || exit; [ -n "$(find "$HB" -mmin -3 2>/dev/null)" ] || { ${MUXY_BIN} session end "$MUXY_SESSION_ID" --yes >/dev/null 2>&1; rm -f "$HB"; pkill -TERM -P $$ 2>/dev/null; exit; }; done ) & ); } &&`;

const IC = {
  chat: '<path d="M3 3.5h10v7H8.5L5.5 13v-2.5H3Z"/>',
  pen: '<path d="m10.5 3 2.5 2.5L6 12.5l-3 .5.5-3Z"/>',
  trash: '<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8h5l.5-8"/>',
  sort: '<path d="M5 3v10M2.5 10.5 5 13l2.5-2.5M11 13V3M8.5 5.5 11 3l2.5 2.5"/>',
};
function ico(name) {
  const s = document.createElement("span");
  s.innerHTML = `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[name]}</svg>`;
  return s.firstChild;
}

const scopeKind = { global: tr("전역"), ws: tr("워크스페이스"), proj: tr("프로젝트") };
const scopeLabel = (sc) => (sc.kind === "global" ? tr("전역") : sc.name || scopeKind[sc.kind]);
const sameScope = (a, b) => a.kind === b.kind && (a.kind === "global" || a.id === b.id);
const hhmm = (ts) => ts.slice(11);
const dayLabel = (ts) => new Date(ts.slice(0, 10) + "T00:00:00").toLocaleDateString(LOCALE, { year: "numeric", month: "long", day: "numeric", weekday: "short" });
const showErr = (e) => { const b = $("#banner"); b.replaceChildren(String((e && e.message) || e)); b.hidden = false; setTimeout(() => { b.hidden = true; }, 8000); };
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { showErr(e); } };

/* ---------- saving: memos another window added (the quick-note modal) are merged in rather than overwritten ----------
 * 변경 전 정책: 저장(persist)이 호출되는 대로 바로 실행돼, 자동 저장·도우미 기록·이슈 연결이 겹치면 읽기-병합-쓰기가 서로 섞일 수 있었다.
 * 변경 후 정책: 모든 저장은 한 줄로 세워 앞의 저장이 끝난 뒤 다음 것을 실행한다(실패해도 다음 저장은 계속된다).
 * 변경 이유: 편집기 자동 저장이 생기면서 저장이 잦아져, 겹친 쓰기로 메모가 빠질 수 있는 틈을 없앤다.
 * 영향 범위: 노트 탭의 모든 노트 저장. 파일 형식과 병합 규칙은 그대로다. */
let persistChain = Promise.resolve();
function persist(note) {
  const run = persistChain.then(() => persistNow(note));
  persistChain = run.catch(() => {});
  return run;
}
async function persistNow(note) {
  if (note.file) {
    const disk = await NS.read(note.file);
    if (disk != null) {
      const have = new Set(note.entries.map((e) => e.id));
      const added = NS.parse(disk, note.file).entries.filter((e) => !have.has(e.id) && !S.known.has(e.id));
      if (added.length) { note.entries.push(...added); note.entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)); }
    }
  }
  await NS.save(note);
  if (note === S.cur) S.known = new Set(note.entries.map((e) => e.id));
  // the note list shows the new memo count, title and time right away instead of at the next folder scan
  const listed = S.notes.find((n) => n.file === note.file);
  if (listed) { listed.count = note.entries.length; listed.title = note.title; listed.mtime = Date.now(); renderList(); }
}

/* ---------- list ---------- */
/* Which notes the list shows.
 * Before: a workspace-scoped tab showed only notes attached to the workspace itself; later its "전체" view also took
 *         the member projects' notes. A scoped tab never showed global notes, so a note saved as "전역" from a
 *         project's or a workspace's notes tab was written to disk and then appeared nowhere in that tab.
 * Now: global notes are listed in every tab — a project tab shows its own and the global ones, a ws tab's "전체" its
 *      own, its member projects' and the global ones. "워크스페이스" in a ws tab stays the ws-only view.
 * Why: the owner saved notes as global from the Home project's notes tab and saw nothing.
 * Affects: scoped notes tabs only; the unscoped tab's all/global/ws/proj filters are unchanged. Each row already
 *          carries its scope chip ("전역"), so the global ones are told apart. */
function visible() {
  if (SC && SC.kind === "ws") {
    const members = S.members[SC.id] || [];
    return S.notes.filter((n) => sameScope(n.scope, SC) || (S.filter === "all" && (n.scope.kind === "global" || (n.scope.kind === "proj" && members.includes(n.scope.id)))));
  }
  if (SC) return S.notes.filter((n) => sameScope(n.scope, SC) || n.scope.kind === "global");
  return S.notes.filter((n) => S.filter === "all" || n.scope.kind === S.filter);
}
/* ---------- search and order of the two lists ----------
 * 변경 전 정책: 노트 목록은 항상 수정 시간 최신순이고 검색이 없었으며, "새 노트"는 상단 바에 있었다. 메모 목록은 작성 시간 최신순뿐이었다.
 * 변경 후 정책: 노트 목록 위에 검색창(제목·범위 이름)과 "새 노트"·정렬 버튼을 두고, 메모 목록도 "새 메모" 옆에 정렬 버튼을 둔다.
 *              노트는 수정한 날짜·만든 날짜·제목, 메모는 작성 시간·제목으로 정렬하며, 고른 항목을 다시 누르면 순서가 뒤집힌다.
 *              고른 정렬은 확장 저장소에 남아 다음에도 같다. 노트·메모를 처음 열 때는 지금 순서의 첫 항목이 열린다.
 * 변경 이유: 대장님 요청 — 노트에도 검색창과 새 노트 버튼, 노트·메모에 정렬 버튼.
 * 영향 범위: 노트 탭의 두 목록 표시 순서와 필터. 파일과 메모 내용은 바뀌지 않는다. */
const NOTE_SORTS = [{ by: "mtime", label: tr("수정한 날짜"), dir: "desc" }, { by: "created", label: tr("만든 날짜"), dir: "desc" }, { by: "title", label: tr("제목"), dir: "asc" }];
const MEMO_SORTS = [{ by: "ts", label: tr("작성 시간"), dir: "desc" }, { by: "title", label: tr("제목"), dir: "asc" }];
const cmpText = (a, b) => String(a || "").localeCompare(String(b || ""), LOCALE, { numeric: true, sensitivity: "base" });
function sortNotes(list) {
  const { by, dir } = S.nsort, k = dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => k * (by === "title" ? cmpText(a.title, b.title) || a.mtime - b.mtime : by === "created" ? cmpText(a.created, b.created) || a.mtime - b.mtime : a.mtime - b.mtime));
}
/* Memos with the same minute keep the order they were written in (later written counts as newer). */
function sortMemos(entries) {
  const { by, dir } = S.msort, k = dir === "asc" ? 1 : -1;
  return entries.map((e, i) => [e, i]).sort(([a, i], [b, j]) => k * ((by === "title" ? cmpText(memoTitle(a), memoTitle(b)) : cmpText(a.ts, b.ts)) || i - j)).map(([e]) => e);
}
/* Notes the list shows: the scope filter, then the search (title or scope name), in the chosen order. */
function shownNotes() {
  const q = S.nq.trim().toLowerCase();
  return sortNotes(visible().filter((n) => !q || n.title.toLowerCase().includes(q) || scopeLabel(n.scope).toLowerCase().includes(q)));
}
const sortTitle = (opts, cur) => { const o = opts.find((x) => x.by === cur.by) || opts[0]; return tr("정렬: {0} {1}", o.label, cur.dir === "asc" ? "↑" : "↓"); };
/* A small menu under the sort button. Picking the current order again flips its direction. */
function sortMenu(anchor, opts, cur, onPick) {
  const close = () => { menu.remove(); document.removeEventListener("mousedown", outside, true); document.removeEventListener("keydown", esc, true); };
  const outside = (ev) => { if (!menu.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) close(); };
  const esc = (ev) => { if (ev.key === "Escape") close(); };
  const prev = document.querySelector(".smenu");
  if (prev) { prev._close(); if (prev.dataset.for === anchor.id) return; } // a second click on the same button closes it
  const menu = el("div", { class: "smenu", "data-for": anchor.id || "" }, el("div", { class: "shead" }, tr("정렬")),
    ...opts.map((o) => {
      const on = o.by === cur.by;
      return el("button", { class: "sopt" + (on ? " on" : ""), onclick: () => { close(); onPick({ by: o.by, dir: on ? (cur.dir === "asc" ? "desc" : "asc") : o.dir }); } },
        el("span", { class: "chk" }, on ? "✓" : ""), el("span", { class: "grow" }, o.label), on ? el("span", { class: "dir" }, cur.dir === "asc" ? "↑" : "↓") : null);
    }),
    el("div", { class: "shint" }, tr("다시 누르면 순서를 뒤집어요")));
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.round(r.bottom + 4)}px`;
  menu.style.right = `${Math.max(4, Math.round(window.innerWidth - r.right))}px`;
  menu._close = close;
  document.body.append(menu);
  document.addEventListener("mousedown", outside, true);
  document.addEventListener("keydown", esc, true);
}
async function loadSorts() {
  const ok = (v, opts) => v && opts.some((o) => o.by === v.by) && (v.dir === "asc" || v.dir === "desc");
  const n = await store.get("notes.sort.notes", null), m = await store.get("notes.sort.memos", null);
  if (ok(n, NOTE_SORTS)) S.nsort = { by: n.by, dir: n.dir };
  if (ok(m, MEMO_SORTS)) S.msort = { by: m.by, dir: m.dir };
}

function renderList() {
  const items = shownNotes();
  const sortBtn = $("#nsort");
  if (sortBtn) sortBtn.title = sortTitle(NOTE_SORTS, S.nsort);
  $("#list").replaceChildren(items.length
    ? el("div", { class: "items" }, ...items.map((n) => el("div", { class: "item" + (S.cur && S.cur.file === n.file ? " on" : ""), onclick: () => openNote(n.file) },
      el("div", { class: "t" }, el("span", { class: "title" }, n.title)),
      el("div", { class: "meta" }, chip(scopeLabel(n.scope)), el("span", {}, tr("메모 {0}개", n.count)), el("span", {}, ago(new Date(n.mtime).toISOString()))))))
    : el("div", { class: "empty" }, S.nq.trim() ? tr("검색 결과가 없어요.") : tr("노트가 없어요.")));
}
/* Workspace membership for the ws "전체" view, read from Muxy's state file. The command text is identical to the
 * sidebar's refreshMembers (sidebar/core.js) so the same remembered exec approval applies — keep the two in sync. */
async function readMembers() {
  try {
    const r = await muxy.exec({ shell: 'f="$HOME/Library/Application Support/Muxy 2/desktop-state.json"; [ -f "$f" ] || f="$HOME/Library/Application Support/Muxy/desktop-state.json"; plutil -extract workspaces json -o - "$f"; echo; plutil -extract window.focus_history json -o - "$f" 2>/dev/null || echo "[]"; echo; echo "$HOME"' });
    if (r.exitCode !== 0) return {};
    const lines = r.stdout.trimEnd().split("\n").filter((l) => l.trim() !== "");
    lines.pop(); lines.pop(); // $HOME and focus_history; only the workspaces line is needed here
    return Object.fromEntries(JSON.parse(lines.join("\n")).map((w) => [w.id, w.projects || []]));
  } catch (e) { return {}; }
}
async function refreshList() {
  S.notes = await NS.list();
  if (SC && SC.kind === "ws") S.members = await readMembers();
  renderList();
}

/* Opens a note with `entryId` (or its newest memo) in the editor; whatever was typed in the previous note is saved first. */
async function openNote(file, entryId) {
  if (H && S.cur && H.note.file !== file) { showErr(new Error(tr("작성 도우미를 끝낸 뒤 다른 노트로 이동해 주세요."))); return; }
  await leaveMemo();
  S.view = "note"; S.delId = null; S.panel = null; S.q = "";
  const note = H && H.note.file === file ? H.note : await NS.load(file);
  // a note written by hand has no header yet: its first save records when the file was made, not "now"
  if (note.headless) { const listed = S.notes.find((n) => n.file === file); if (listed && listed.created) note.created = listed.created; }
  // a conversation recorded as "live" that no helper is running belongs to a session that ended abruptly
  for (const e of note.entries) if (e.thread && e.thread.state === "live" && !(H && H.entry.id === e.id)) e.thread.state = "dead";
  S.cur = note; S.known = new Set(note.entries.map((e) => e.id));
  const pick = (entryId && note.entries.find((e) => e.id === entryId)) || sortMemos(note.entries)[0];
  S.sel = pick ? pick.id : null;
  renderList(); renderNote();
}

/* ---------- one note ---------- */
function threadBlock(e) {
  const t = e.thread;
  if (!t) return null;
  const live = H && H.entry === e;
  const label = live ? tr("대화 중 · {0}", t.agent) : t.state === "dead" ? tr("중단됨 · 여기까지 저장됨") : tr("대화 끝 · {0}", t.agent);
  const msgs = (t.msgs || []).map((m) => el("div", { class: "msg" }, tr("나") + ": " + m.x));
  return el("div", { class: "thread" },
    el("div", { class: "tst " + (live ? "live" : t.state === "dead" ? "dead" : "") }, label),
    t.summary ? renderMarkdown(t.summary) : el("div", { class: "empty-note" }, live ? tr("대화가 진행되면 여기에 정리돼요") : tr("정리된 내용이 없어요")),
    (msgs.length || t.raw) ? el("details", {}, el("summary", {}, tr("대화 원문")), ...msgs, t.raw ? el("pre", {}, t.raw) : null) : null);
}

/* ---------- one note: memo list (middle column) and editor (right column) ----------
 * 변경 전 정책: 노트를 열면 메모 본문이 시간순으로 모두 펼쳐지고, 아래 입력창에 적어 Enter 로 바로 저장했다. 메모 수정은 행의 편집
 *              버튼으로 작은 입력창을 열어 Enter 로 저장했고, 도우미·편집·삭제 버튼이 행 hover 에 함께 떴다.
 * 변경 후 정책: 노트 목록 | 메모 목록 | 편집기의 3단. 메모 목록은 최신순으로 첫 줄(제목)과 날짜·둘째 줄 미리보기만 보여 주고, 위에
 *              검색창(본문·도우미 정리·이슈 번호)이 있다. 메모를 누르면 오른쪽 편집기에서 바로 고친다: Enter 는 줄바꿈, 입력을 멈추면
 *              자동 저장, Cmd/Ctrl+S 즉시 저장, Tab 들여쓰기. "새 메모"는 빈 메모를 편집기에 열고, 그렇게 새로 만든 메모를 아무것도
 *              적지 않고 떠나면 남기지 않는다(맥 메모처럼; 파일에 있던 빈 메모는 그대로 둔다). 행에는 hover 시 삭제만 보이고, 도우미
 *              대화·이슈 등록은 편집기 상단에 있다.
 * 변경 이유: 대장님 요청 — 입력창 제약 없이 에디터처럼 쓰고, 원노트·맥 메모처럼 목록에서 골라 바로 편집.
 * 영향 범위: 노트 탭의 메모 표시·작성·편집·삭제. 파일 형식(store.js), 빠른 메모, 작성 도우미, 이슈 등록 흐름은 그대로다. */
const SAVE_DELAY_MS = 700;
let saveTimer = null;
const selected = () => (S.cur ? S.cur.entries.find((e) => e.id === S.sel) || null : null);
const firstLine = (x) => (String(x || "").split("\n").find((l) => l.trim()) || "").trim();
const memoTitle = (e) => clipText(firstLine(e.x), 80) || (e.thread ? tr("(작성 도우미 대화)") : tr("새 메모"));
function memoSnippet(e) {
  const lines = String(e.x || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const sum = e.thread && e.thread.summary ? firstLine(String(e.thread.summary).replace(/^\s*[-*]\s*/gm, "")) : "";
  return clipText(lines[1] || (lines.length ? "" : sum), 90);
}
const memoWhen = (ts) => (ts.slice(0, 10) === NS.stampOf().slice(0, 10) ? hhmm(ts)
  : new Date(ts.slice(0, 10) + "T00:00:00").toLocaleDateString(LOCALE, { year: "2-digit", month: "numeric", day: "numeric" }));
/* A memo made with "새 메모" in this tab that still has nothing in it (no text, no helper conversation, no issue) is not
 * kept once it is left. Memos that came from the file are never dropped this way, even when they are empty. */
const isBlank = (e) => !String(e.x || "").trim() && !e.thread && !e.issue;
const fresh = new Set(); // ids of memos made with "새 메모" in this tab
const matches = (e, q) => !q || [e.x, e.thread && e.thread.summary, e.issue && e.issue.label].some((v) => String(v || "").toLowerCase().includes(q));

/* Saving while typing: the open note is written SAVE_DELAY_MS after the last keystroke, on blur, on Cmd/Ctrl+S and before
 * anything that leaves the memo or the note. persist() still merges memos another window added meanwhile. */
function setSaveState() { const s = $("#sstate"); if (s) s.textContent = S.pending || saveTimer ? tr("저장 중…") : tr("저장됨"); }
function scheduleSave() {
  S.pending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flushSave(); }, SAVE_DELAY_MS);
  setSaveState();
}
async function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!S.pending || !S.cur) { setSaveState(); return; }
  S.pending = false;
  try { await persist(S.cur); } catch (e) { S.pending = true; showErr(e); }
  setSaveState();
}
/* Leaving the open memo: a new memo left blank is dropped (written away if it had reached the file; its id stays in
 * S.known so persist() does not take it back as another window's memo), then whatever is pending is saved. */
async function leaveMemo() {
  const e = selected();
  if (e && fresh.has(e.id) && isBlank(e) && !(H && H.entry === e)) {
    fresh.delete(e.id);
    const at = S.cur.entries.indexOf(e), note = S.cur;
    S.cur.entries = S.cur.entries.filter((x) => x !== e);
    // one that had reached the file was typed into at some point: it can be brought back for a few seconds
    if (S.known.has(e.id)) { S.pending = true; offerUndo(note, e, at); }
    S.sel = null;
  }
  await flushSave();
}
async function selectMemo(id) {
  if (S.sel === id) return;
  await leaveMemo();
  S.sel = id; S.delId = null;
  renderMemos(); renderEditor(true);
}
async function newMemo() {
  const cur = selected();
  if (cur && fresh.has(cur.id) && isBlank(cur)) { renderEditor(true); return; } // already on a new, empty memo
  await leaveMemo();
  const e = NS.entry("");
  fresh.add(e.id);
  S.cur.entries.push(e); S.sel = e.id; S.delId = null;
  renderMemos(); renderEditor(true);
}
async function deleteMemo(e) {
  if (H && H.entry === e) await endHelper("done");
  offerUndo(S.cur, e, S.cur.entries.findIndex((x) => x.id === e.id));
  S.cur.entries = S.cur.entries.filter((x) => x.id !== e.id);
  S.delId = null;
  if (S.sel === e.id) { const next = sortMemos(S.cur.entries)[0]; S.sel = next ? next.id : null; }
  clearTimeout(saveTimer); saveTimer = null; S.pending = false;
  await persist(S.cur); // e's id is still in S.known, so the merge does not bring it back from the file
  renderMemos(); renderEditor(false); renderList();
}

/* Undo for a memo that left its note: deleted from the list, or a new memo emptied and left.
 * 변경 전 정책: 삭제한 메모와, 내용을 모두 지우고 떠난 새 메모는 바로 사라졌다(되돌릴 방법이 없었다).
 * 변경 후 정책: 사라질 때 6초 동안 화면 아래에 "되돌리기"를 띄운다. 누르면 메모가 원래 자리로 돌아와 저장되고 편집기에서 열린다.
 *              그사이 다른 노트로 옮겼어도 원래 노트 파일에 되살린다. 아무것도 적지 않은 새 메모를 떠날 때는 띄우지 않는다.
 * 변경 이유: 대장님 요청 — 남은 리스크(실수로 지운 메모, 비우고 떠난 메모의 손실)를 최대한 줄이기.
 * 영향 범위: 노트 탭의 메모 삭제와 빈 새 메모 정리. 삭제 확인(삭제할까요?)은 그대로다. */
const UNDO_MS = 6000;
function offerUndo(note, entry, index) {
  const old = $("#undo");
  if (old) old.remove();
  const box = el("div", { class: "undo", id: "undo", role: "status" }, el("span", {}, tr("메모를 삭제했어요")),
    el("button", { class: "btn", onclick: guard(async () => { box.remove(); await restoreMemo(note, entry, index); }) }, tr("되돌리기")));
  document.body.append(box);
  setTimeout(() => box.remove(), UNDO_MS);
}
async function restoreMemo(note, entry, index) {
  const put = (list) => { if (!list.some((x) => x.id === entry.id)) list.splice(Math.max(0, Math.min(index, list.length)), 0, entry); };
  if (S.cur && S.cur.file === note.file) {
    await leaveMemo();
    put(S.cur.entries);
    S.sel = entry.id; S.delId = null;
    await persist(S.cur);
    renderMemos(); renderEditor(true);
    return;
  }
  const disk = await NS.load(note.file); // the note is no longer open: the memo goes back into its file
  put(disk.entries);
  await persist(disk);
}

function memoItem(e) {
  const stop = (fn) => (ev) => { ev.stopPropagation(); fn(); };
  const acts = S.delId === e.id
    ? el("div", { class: "macts on" }, el("span", { class: "ask" }, tr("삭제할까요?")),
      el("button", { class: "btn", onclick: stop(guard(() => deleteMemo(e))) }, tr("삭제")),
      el("button", { class: "btn", onclick: stop(() => { S.delId = null; renderMemos(); }) }, tr("취소")))
    : el("div", { class: "macts" }, el("button", { class: "btn", title: tr("삭제"), onclick: stop(() => { S.delId = e.id; renderMemos(); }) }, ico("trash")));
  return el("div", { class: "mitem" + (e.id === S.sel ? " on" : ""), "data-id": e.id, onclick: guard(() => selectMemo(e.id)) },
    el("div", { class: "mbody" },
      el("div", { class: "mt" }, el("span", { class: "title" }, memoTitle(e)), e.thread ? ico("chat") : null),
      el("div", { class: "ms" }, el("span", { class: "when" }, memoWhen(e.ts)), el("span", { class: "snip" }, memoSnippet(e) || (e.issue ? e.issue.label : "")))),
    acts);
}
/* The middle column's rows in the chosen order, narrowed by the search; a new memo not written yet stays listed so it can
 * be found. */
function renderMemos() {
  const box = $("#mlist");
  if (!box || !S.cur) return;
  const q = S.q.trim().toLowerCase();
  const sortBtn = $("#msort");
  if (sortBtn) sortBtn.title = sortTitle(MEMO_SORTS, S.msort);
  const rows = sortMemos(S.cur.entries).filter((e) => matches(e, q) || (e.id === S.sel && fresh.has(e.id)));
  box.replaceChildren(...(rows.length ? rows.map(memoItem)
    : [el("div", { class: "empty" }, q ? tr("검색 결과가 없어요.") : tr("메모가 없어요. 새 메모를 눌러 시작하세요."))]));
}
/* Redraws one row in place while its memo is typed into, so the list follows without losing the editor's caret. */
function updateRow(e) {
  const row = document.querySelector(`.mitem[data-id="${e.id}"]`);
  if (row) row.replaceWith(memoItem(e));
}
function refreshThread() {
  const box = $("#ethread"), e = selected();
  if (box && e) box.replaceChildren(...[threadBlock(e)].filter(Boolean));
}

/* The helper's screen and message box, under the editor while a helper runs on this note. */
function helperArea() {
  const ht = el("textarea", { id: "hinput", placeholder: tr("도우미에게 보낼 메시지"), disabled: !H.sid });
  ht.value = S.hdraft || "";
  ht.addEventListener("input", () => { S.hdraft = ht.value; });
  const send = guard(async () => { const v = ht.value.trim(); if (!v) return; S.hdraft = ""; ht.value = ""; await sendToAgent(v); });
  ht.addEventListener("keydown", (ev) => { if (ev.isComposing) return; if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); send(); } });
  return el("div", { class: "harea" }, el("div", { class: "hpanel", id: "hpanel" }),
    el("div", { class: "compose helpermode" }, ht,
      el("div", { class: "crow2" }, el("span", { class: "hint", style: "margin:0" }, tr("Enter 전송 · Shift+Enter 줄바꿈")), el("span", { class: "grow" }),
        el("button", { class: "btn primary", id: "hsend", disabled: !H.sid, onclick: send }, tr("보내기")))));
}

/* Line numbers beside the editor and a status bar under it.
 * 변경 전 정책: 편집기는 줄 번호도 커서 위치 표시도 없는 입력칸이었다.
 * 변경 후 정책: 왼쪽에 줄 번호(현재 줄 강조), 아래 상태바에 Ln·Col, 선택한 글자 수, 전체 줄·글자 수를 보여 준다. 긴 줄은 화면에서
 *              줄바꿈되므로, 같은 폭·글꼴의 숨긴 측정용 요소로 실제 줄(논리 줄)마다 높이를 재서 번호 칸 높이를 맞춘다(번호는 논리
 *              줄 기준, VS Code 의 word wrap 과 같다). Col 은 VS Code 처럼 탭을 다음 탭 위치(편집기 tab-size 4)까지의 칸으로 센다.
 *              긴 메모에서도 입력이 무거워지지 않게, 폭이 바뀔 때만 모든 줄을 재고 입력 때는 바뀐 줄만 다시 잰다(한 프레임에 한 번).
 * 변경 이유: 대장님 요청 — 편집기처럼 줄 번호와 line/col 상태바.
 * 영향 범위: 노트 탭 편집기 표시만. 메모 내용과 저장 방식은 그대로다. */
const EDITOR_TAB = 4; // keep equal to tab-size of textarea.editor in notes.css
let editorRO = null; // the open editor's ResizeObserver; replaced with the editor
const caretOf = (ta) => (ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd);
/* 1-based column of the caret, a tab counting up to the next tab stop. */
function columnOf(lineText) {
  let col = 0;
  for (const ch of lineText) col = ch === "\t" ? col + EDITOR_TAB - (col % EDITOR_TAB) : col + 1;
  return col + 1;
}
function editorChrome(ta) {
  const gutter = el("div", { class: "egutter", "aria-hidden": "true" });
  const pad = el("div", { class: "pad" });
  gutter.append(pad);
  const mirror = el("div", { class: "emirror", "aria-hidden": "true" });
  const pos = el("span", { class: "epos" }), sel = el("span", { class: "esel" }), total = el("span", { class: "etotal" });
  const status = el("div", { class: "estatus" }, pos, sel, el("span", { class: "grow" }), total);
  let lines = [], heights = [], width = -1, frame = 0, curLine = 0;
  const rows = () => gutter.children; // number rows, then the pad
  const markLine = () => {
    const n = ta.value.slice(0, caretOf(ta)).split("\n").length;
    if (n === curLine) return;
    const old = rows()[curLine - 1], now = rows()[n - 1];
    if (old && old !== pad) old.classList.remove("on");
    if (now && now !== pad) now.classList.add("on");
    curLine = n;
  };
  const paintStatus = () => {
    const at = caretOf(ta), before = ta.value.slice(0, at), start = before.lastIndexOf("\n") + 1;
    pos.textContent = `Ln ${before.split("\n").length}, Col ${columnOf(before.slice(start))}`;
    const n = Math.abs(ta.selectionEnd - ta.selectionStart);
    sel.textContent = n ? tr("{0}자 선택", n) : "";
    total.textContent = tr("{0}줄 · {1}자", (ta.value.match(/\n/g) || []).length + 1, ta.value.length);
    markLine();
  };
  const measure = (list) => {
    mirror.replaceChildren(...list.map((l) => el("div", {}, l || "\u200b")));
    return [...mirror.children].map((d) => d.getBoundingClientRect().height);
  };
  /* Each logical line is measured in the mirror (same width, font and wrapping as the text area), so a wrapped line's
   * number takes the height of all its rows. With the width unchanged, the lines equal at the start and at the end keep
   * their measured height and only the edited middle is measured again. */
  const paintLines = () => {
    frame = 0;
    if (!ta.isConnected) return;
    const cs = getComputedStyle(ta);
    const w = Math.max(0, ta.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    const next = ta.value.split("\n");
    let from = 0;
    if (w !== width) {
      width = w; mirror.style.width = `${w}px`;
      heights = measure(next);
    } else {
      let tail = 0;
      while (from < next.length && from < lines.length && next[from] === lines[from]) from++;
      while (tail < next.length - from && tail < lines.length - from && next[next.length - 1 - tail] === lines[lines.length - 1 - tail]) tail++;
      heights = [...heights.slice(0, from), ...measure(next.slice(from, next.length - tail)), ...heights.slice(heights.length - tail)];
    }
    lines = next;
    // rows are numbered by position, so only the count and the heights from the first edited line on change
    while (rows().length - 1 > heights.length) gutter.removeChild(pad.previousSibling);
    for (let i = rows().length - 1; i < heights.length; i++) gutter.insertBefore(el("div", {}, String(i + 1)), pad);
    for (let i = from; i < heights.length; i++) rows()[i].style.height = `${heights[i]}px`;
    for (const old of gutter.querySelectorAll(".on")) old.classList.remove("on"); // a mark left on a reused row goes too
    curLine = 0;
    markLine();
    gutter.scrollTop = ta.scrollTop;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(paintLines); };
  ta.addEventListener("input", () => { schedule(); paintStatus(); });
  ta.addEventListener("scroll", () => { gutter.scrollTop = ta.scrollTop; });
  for (const ev of ["keyup", "mouseup", "select", "focus"]) ta.addEventListener(ev, paintStatus);
  if (editorRO) editorRO.disconnect();
  editorRO = new ResizeObserver(() => schedule());
  editorRO.observe(ta);
  return { wrap: el("div", { class: "ewrap" }, gutter, ta, mirror), status, paint: () => { paintLines(); paintStatus(); }, paintStatus };
}
let editorStatus = null; // paints the open editor's status bar on any caret move (see the selectionchange listener)
document.addEventListener("selectionchange", () => { if (editorStatus && document.activeElement && document.activeElement.classList.contains("editor")) editorStatus(); });

/* The right column: the open memo in a full-height editor, its issue and helper conversation below. */
function renderEditor(focus) {
  const box = $("#ecol");
  if (!box || !S.cur) return;
  const helper = H && H.note === S.cur ? helperArea() : null;
  const e = selected();
  if (!e) {
    if (editorRO) { editorRO.disconnect(); editorRO = null; }
    editorStatus = null;
    box.replaceChildren(el("div", { class: "empty grow" }, S.cur.entries.length ? tr("메모를 고르거나 새 메모를 만드세요.") : tr("새 메모를 눌러 첫 메모를 적어 보세요.")), helper);
    renderHelper();
    return;
  }
  const ta = el("textarea", { class: "editor", placeholder: tr("메모를 입력하세요"), spellcheck: "false" });
  ta.value = e.x || "";
  ta.addEventListener("input", () => { e.x = ta.value; scheduleSave(); updateRow(e); });
  ta.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === "s") { ev.preventDefault(); flushSave(); }
    else if (ev.key === "Tab" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) { ev.preventDefault(); document.execCommand("insertText", false, "\t"); }
  });
  ta.addEventListener("blur", () => { if (S.pending) flushSave(); });
  const tools = el("div", { class: "etools" },
    el("span", { class: "when" }, `${dayLabel(e.ts)} ${hhmm(e.ts)}`),
    el("span", { class: "sstate", id: "sstate" }),
    el("span", { class: "grow" }),
    el("button", { class: "btn", title: tr("에이전트와 대화로 이어가기"), disabled: !!H, onclick: () => openHelperPicker(e) }, ico("chat"), " ", tr("도우미")),
    el("button", { class: "btn", onclick: guard(async () => { if (!String(e.x || "").trim()) return; await flushSave(); await registerIssue(e); }) }, tr("이슈로 등록")));
  const chrome = editorChrome(ta);
  editorStatus = chrome.paintStatus;
  box.replaceChildren(tools, chrome.wrap, chrome.status,
    e.issue ? el("div", { class: "eissue meta" }, tr("이슈"), el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); openUrl(e.issue.url); } }, e.issue.label)) : null,
    el("div", { id: "ethread" }, ...[threadBlock(e)].filter(Boolean)),
    helper);
  setSaveState();
  renderHelper();
  chrome.paint(); // after the editor is in place, so its width can be measured
  if (focus) setTimeout(() => ta.focus(), 0);
}

/* With no note open the detail pane still has to host a panel: "새 노트" sets S.panel and calls this, and the slot is
 * only built further down, past the early return.
 * Before: no note selected meant an early return with just the empty hint, so the new-note form (and the issue-project
 *         picker) had nowhere to attach — the button looked dead.
 * Now: the empty state carries the same panel slot, and a pending panel is appended to it.
 * Why: the owner pressed 새 노트 on an empty note list and nothing happened.
 * Affects: every panel opened while no note is selected. */
function renderNote() {
  if (S.view === "settings") return renderSettings();
  const note = S.cur;
  const detail = $("#detail");
  if (!note) {
    const slot = el("div", { class: "pp-slot", id: "slot" });
    detail.replaceChildren(el("div", { class: "empty" }, tr("왼쪽에서 노트를 고르거나 새 노트를 만드세요.")), slot);
    if (S.panel) slot.append(S.panel());
    renderHelper();
    return;
  }
  const head = el("div", { class: "nhead" },
    el("h2", { title: tr("제목을 눌러 이름 바꾸기"), style: "cursor:pointer", onclick: guard(async () => { const n = await muxy.dialog.prompt({ title: tr("노트 제목"), placeholder: note.title }); if (n && n.trim()) { note.title = n.trim(); await persist(note); renderNote(); refreshList(); } }) }, note.title),
    chip(scopeLabel(note.scope)),
    el("span", { class: "path", title: note.file }, note.file),
    el("button", { class: "btn", disabled: !!H, onclick: () => openHelperPicker(null) }, tr("작성 도우미")),
    el("button", { class: "btn", onclick: guard(async () => {
      const c = await muxy.dialog.confirm({ title: tr("\"{0}\" 노트를 삭제할까요?", note.title), message: tr("파일은 휴지통으로 이동해요."), buttons: [tr("삭제"), tr("취소")], default: tr("취소"), cancel: tr("취소") });
      if (c !== tr("삭제")) return;
      if (H) await endHelper("done");
      clearTimeout(saveTimer); saveTimer = null; S.pending = false; // the file goes to the Trash; nothing left to save
      await NS.trash(note.file); S.cur = null; S.sel = null; await refreshList(); renderNote();
    }) }, tr("노트 삭제")));
  const q = el("input", { type: "text", class: "msearch", placeholder: tr("메모 검색"), value: S.q });
  q.addEventListener("input", () => { S.q = q.value; renderMemos(); });
  q.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && q.value) { q.value = ""; S.q = ""; renderMemos(); } });
  const memos = el("div", { class: "mcol" },
    el("div", { class: "mtools" }, q, el("button", { class: "btn", title: tr("새 메모"), onclick: guard(newMemo) }, ico("pen"), " ", tr("새 메모")),
      el("button", { class: "btn sortbtn", id: "msort", "aria-label": tr("정렬"), title: sortTitle(MEMO_SORTS, S.msort),
        onclick: (ev) => sortMenu(ev.currentTarget, MEMO_SORTS, S.msort, (v) => { S.msort = v; store.set("notes.sort.memos", v).catch(() => {}); renderMemos(); }) }, ico("sort"))),
    el("div", { class: "mlist", id: "mlist" }));
  const keep = $("#mlist"), top = keep ? keep.scrollTop : 0;
  detail.replaceChildren(head, el("div", { class: "pp-slot", id: "slot" }), el("div", { class: "nbody" }, memos, el("div", { class: "ecol", id: "ecol" })));
  if (S.panel) $("#slot").append(S.panel());
  renderMemos();
  $("#mlist").scrollTop = top;
  renderEditor(false);
}

/* ---------- new note / settings ---------- */
async function loadChoices() {
  S.projects = await muxy.projects.list().catch(() => []);
  S.workspaces = await muxy.workspaces.list().catch(() => []);
}
function scopeOptions() {
  return [{ kind: "global", name: "" }, ...S.workspaces.map((w) => ({ kind: "ws", id: w.id, name: w.name })), ...S.projects.map((p) => ({ kind: "proj", id: p.id, name: p.name }))];
}
function newNoteForm() {
  const title = el("input", { type: "text", placeholder: tr("제목") });
  const opts = scopeOptions();
  const sel = el("select", {}, ...opts.map((o, i) => el("option", { value: String(i) }, o.kind === "global" ? tr("전역") : `${scopeKind[o.kind]} · ${o.name}`)));
  if (SC) sel.value = String(opts.findIndex((o) => sameScope(o, SC)));
  else if (S.filter !== "all") { const i = opts.findIndex((o) => o.kind === S.filter); if (i >= 0) sel.value = String(i); }
  const make = guard(async () => {
    const n = NS.create(opts[+sel.value], title.value.trim() || tr("새 노트"));
    await NS.save(n); S.panel = null; await refreshList(); await openNote(n.file);
  });
  title.addEventListener("keydown", (ev) => { if (!ev.isComposing && ev.key === "Enter") { ev.preventDefault(); make(); } });
  setTimeout(() => title.focus(), 0);
  return el("div", { class: "pp" }, title, el("div", { class: "frow", style: "display:flex;gap:6px" }, sel, el("button", { class: "btn primary", onclick: make }, tr("만들기")), el("button", { class: "btn", onclick: () => { S.panel = null; renderNote(); } }, tr("취소"))));
}

async function renderSettings() {
  S.view = "settings";
  const { list, last } = await loadAgents();
  const def = (await store.get("notes.agent", null)) || last;
  const root = el("input", { type: "text" }); root.value = await NS.root();
  const agent = el("select", {}, ...list.map((a) => el("option", { value: a.id }, a.name))); agent.value = list.some((a) => a.id === def) ? def : last;
  const msg = el("div", { class: "fhint" });
  // the binding Muxy actually applies (it follows what the user set in Settings → Keyboard), not the manifest default
  let combo = "";
  try {
    const b = (await muxy.shortcuts.list()).find((x) => x.id === "quick-note");
    if (b) {
      const order = ["cmd", "ctrl", "opt", "shift"], names = { cmd: "Cmd", ctrl: "Ctrl", opt: "Option", shift: "Shift" };
      const parts = String(b.combo).toLowerCase().split("+");
      combo = [...order.filter((m) => parts.includes(m)).map((m) => names[m]), ...parts.filter((k) => !order.includes(k)).map((k) => k.toUpperCase())].join(" + ");
    }
  } catch { /* shown as not assigned */ }
  $("#detail").replaceChildren(el("div", { class: "sform" },
    el("h2", {}, tr("노트 설정")),
    el("label", {}, tr("저장 경로")),
    el("div", { class: "frow" }, root, el("button", { class: "btn", onclick: guard(async () => { const p = await muxy.dialog.pickFolder({ title: tr("노트를 저장할 폴더") }); if (p) root.value = p; }) }, tr("폴더 선택…"))),
    el("div", { class: "fhint" }, tr("범위별 하위 폴더(global, ws-…, proj-…)가 이 아래에 만들어져요. 경로를 바꿔도 기존 노트는 옮기거나 지우지 않아요.")),
    el("label", {}, tr("작성 도우미 기본 에이전트")), agent,
    el("label", {}, tr("빠른 메모 단축키")),
    el("div", { class: "frow" }, el("input", { type: "text", value: combo || tr("지정 안 됨"), disabled: true }), el("button", { class: "btn", onclick: () => muxy.ui.openSettings("keyboard") }, tr("키보드 설정 열기"))),
    el("div", { class: "fhint" }, tr("기본 단축키가 Muxy 내장 단축키나 다른 확장과 겹치면 적용되지 않아요. 바꾸거나 해제는 Settings → Keyboard에서 해요.")),
    el("div", { class: "fact" }, el("button", { class: "btn primary", onclick: guard(async () => {
      await NS.setRoot(root.value.trim() || NOTE_ROOT_DEFAULT); await store.set("notes.agent", agent.value);
      msg.textContent = tr("저장했어요."); await refreshList();
    }) }, tr("저장")), el("button", { class: "btn", onclick: () => { S.view = "note"; renderNote(); } }, tr("닫기"))), msg));
}

/* ---------- handing a memo (or the note) to the issue modal ---------- */
function pickProject() {
  return new Promise((resolve) => {
    const sc = S.cur.scope;
    if (sc.kind === "proj") { const p = S.projects.find((x) => x.id === sc.id); if (p) return resolve(p); }
    const sel = el("select", {}, ...S.projects.map((p) => el("option", { value: p.id }, p.name)));
    const done = (v) => { S.panel = null; renderNote(); resolve(v); };
    S.panel = () => el("div", { class: "pp" }, el("div", { class: "hint", style: "margin:0 0 6px" }, tr("이슈를 등록할 프로젝트")), el("div", { style: "display:flex;gap:6px" }, sel, el("button", { class: "btn primary", onclick: () => done(S.projects.find((p) => p.id === sel.value)) }, tr("계속")), el("button", { class: "btn", onclick: () => done(null) }, tr("취소"))));
    renderNote();
  });
}
async function registerIssue(e) {
  const p = await pickProject();
  if (!p) return;
  const first = (e.x.split("\n")[0] || tr("노트")).slice(0, 80);
  const summary = e.thread && e.thread.summary ? "\n\n" + e.thread.summary : "";
  const res = await muxy.modal.openWebview({ entry: "modal/create.html", width: 840, height: 760, dismissOnOutsideClick: false, data: { name: p.name, path: p.path, prefill: { title: first, body: e.x + summary } } });
  if (res && res.url) { e.issue = { label: String(res.url).split("/").pop(), url: res.url }; await persist(S.cur); renderNote(); }
}

/* ---------- writing helper ---------- */
async function openHelperPicker(entry) {
  const { list, last } = await loadAgents();
  const def = (await store.get("notes.agent", null)) || last;
  const sel = el("select", {}, ...list.map((a) => el("option", { value: a.id }, a.name))); sel.value = list.some((a) => a.id === def) ? def : last;
  const ctxBox = el("input", { type: "checkbox", id: "hctx" });
  S.panel = () => el("div", { class: "pp" },
    entry ? el("div", { class: "hint", style: "margin:0 0 6px" }, tr("이 메모를 이어서 대화해요: {0}", (entry.x || "").slice(0, 40))) : null,
    el("div", { style: "display:flex;gap:6px;align-items:center" }, sel,
      el("button", { class: "btn primary", onclick: guard(async () => { S.panel = null; await store.set("notes.agent", sel.value); await startHelper(list.find((a) => a.id === sel.value), entry, ctxBox.checked); }) }, tr("대화 시작")),
      el("button", { class: "btn", onclick: () => { S.panel = null; renderNote(); } }, tr("취소"))),
    el("label", { style: "display:flex;gap:6px;align-items:center;margin-top:6px;font-size:12px" }, ctxBox, tr("노트의 다른 메모도 대화 맥락으로 넘기기")));
  renderNote();
}

function helperPrompt(agentName, entry, draftPath, withNote, noteAbs) {
  const prev = entry.thread && (entry.thread.summary || (entry.thread.msgs || []).length) ? `\nEarlier conversation on this memo (summary):\n${entry.thread.summary || (entry.thread.msgs || []).map((m) => m.x).join("\n")}\n` : "";
  return [
    "You are my writing partner for a note. We talk here in this terminal: answer my messages normally, in the language I write in.",
    `After EVERY reply of yours, overwrite this file with a short Markdown bullet summary of the whole conversation so far: ${draftPath}`,
    'Use lines such as "- 논의: ..." for topics discussed and "- 결론: ..." for conclusions or decisions. Put nothing else in that file, and do not edit any other file unless I ask.',
    entry.x ? `\nThe memo we continue from:\n${entry.x}\n` : "",
    prev,
    withNote ? `The whole note is at ${noteAbs}; read it for context, but do not change it.` : "",
    entry.x ? "Start by asking how I want to continue from the memo." : "Start by asking what I want to think through.",
  ].filter((x) => x !== "").join("\n");
}

async function startHelper(agent, entry, withNote) {
  if (H) return;
  const note = S.cur;
  if (entry !== selected()) await leaveMemo();
  if (!entry) { entry = NS.entry(""); note.entries.push(entry); }
  S.sel = entry.id; // the conversation's memo is the one open in the editor
  entry.thread = { agent: agent.name, state: "live", summary: (entry.thread && entry.thread.summary) || "", raw: (entry.thread && entry.thread.raw) || "", msgs: (entry.thread && entry.thread.msgs) || [], at: NS.stampOf() };
  await persist(note);
  const draftPath = await NS.abs(`.threads/${entry.id}.md`);
  await NS.writeThread(entry.id, entry.thread.summary || "");
  const noteAbs = await NS.abs(note.file);
  await muxy.exec({ shell: `rm -f ${HELPER_SID_FILE}`, timeoutMs: 5000 });
  const proj = note.scope.kind === "proj" ? S.projects.find((p) => p.id === note.scope.id) : null;
  const dir = proj ? shellQuote(proj.path) : '"$HOME"';
  // same prompt file and saved model / effort as every other agent launch (see tab/agents.js)
  let command;
  try { command = `cd ${dir} && echo "$MUXY_SESSION_ID" > ${HELPER_SID_FILE} && ${HELPER_WATCHDOG} ` + await agentCommand(agent, helperPrompt(agent.name, entry, draftPath, withNote, noteAbs), dir); }
  catch (e) { entry.thread.state = "dead"; await persist(note).catch(() => {}); renderNote(); throw e; } // nothing was started
  H = { note, entry, agent, sid: null, tabId: null, screen: "", miss: 0, busy: false, dirty: false, lastRaw: 0, tries: 0, err: null };
  renderNote();
  try {
    H.tabId = await muxy.tabs.open({ kind: "terminal", command });
    await focusSelf();
  } catch (e) { await endHelper("dead"); throw e; }
  H.timer = setInterval(tick, POLL_MS);
  tick();
}

async function focusSelf() {
  try { const me = (await muxy.tabs.list()).find((t) => t.title === myTitle); if (me) await muxy.tabs.switchTo(me.id); } catch { /* staying on the terminal tab is fine */ }
}

const cleanScreen = (out) => out.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => !/^[\s─━═—_│┃╌╍┄┈-]{6,}$/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");

/* Every few seconds: pull the agent's own summary file into the memo, check the session is still alive and keep the last
 * screen. The memo is written to disk whenever something changed, so an agent that dies loses nothing recorded so far. */
async function tick() {
  if (!H || H.busy) return;
  const h = H; h.busy = true;
  let changed = false;
  try {
    const t = h.entry.thread;
    const d = await NS.readThread(h.entry.id, h.sid || "");
    if (d != null && d.trim() !== (t.summary || "").trim()) { t.summary = d.trim(); h.dirty = true; changed = true; }
    if (!h.sid) {
      const r = await muxy.exec({ shell: `cat ${HELPER_SID_FILE} 2>/dev/null`, timeoutMs: 5000 });
      const sid = r.stdout.trim();
      h.sid = SID_OK.test(sid) ? sid : null;
      if (!h.sid && ++h.tries > 10) h.err = tr("에이전트 세션을 찾지 못했어요. 터미널 탭에서 에이전트가 시작됐는지 확인해 주세요.");
    }
    if (h.sid) {
      const ls = await muxyCLI(["session", "list", "--json"], { timeoutMs: 15000 });
      let alive = true;
      if (ls.exitCode === 0) { try { alive = JSON.parse(ls.stdout).some((s) => String(s.id) === h.sid); } catch { alive = true; } }
      h.miss = alive ? 0 : h.miss + 1;
      if (alive) {
        const sc = await muxyCLI(["session", "read-screen", h.sid, "--lines", "60"], { timeoutMs: 15000 });
        if (sc.exitCode === 0) {
          h.screen = cleanScreen(sc.stdout);
          const raw = h.screen.slice(-4000);
          if (raw !== t.raw && Date.now() - h.lastRaw > 15000) { t.raw = raw; h.lastRaw = Date.now(); h.dirty = true; }
        }
      }
      if (h.miss >= 2) { h.busy = false; await endHelper("dead"); return; }
    }
    if (h.dirty) { h.dirty = false; t.at = NS.stampOf(); await persist(h.note); }
    h.err = h.err && !h.sid ? h.err : null;
  } catch (e) { h.err = String((e && e.message) || e); }
  h.busy = false;
  // only the conversation part and the memo's row are redrawn, so typing in the editor or the message box goes on
  if (H === h) { renderHelper(); if (changed && S.cur === h.note) { refreshThread(); updateRow(h.entry); } }
}

async function sendToAgent(text) {
  if (!H || !H.sid) return;
  const h = H;
  await muxyCLI(["session", "send", h.sid, "--stdin"], { timeoutMs: 15000, stdin: text });
  await muxyCLI(["session", "send-keys", h.sid, "Enter"], { timeoutMs: 15000 });
  h.entry.thread.msgs.push({ t: NS.stampOf().slice(11), x: text });
  await persist(h.note); // the user's message is on disk before the agent has answered
  setTimeout(tick, 1500);
  refreshThread();
}

/* Ending the helper also ends its agent session and closes the terminal tab it opened, so nothing is left behind. */
async function closeHelperTab(h) {
  if (h.sid) {
    await muxyCLI(["session", "end", h.sid, "--yes"], { timeoutMs: 15000 }).catch(() => {});
    await muxy.exec({ shell: 'rm -f "$HOME/.local/share/workdeck/run/hb-$HB_SID"', env: { HB_SID: h.sid }, timeoutMs: 5000 }).catch(() => {});
  }
  if (h.tabId) await Promise.resolve(muxy.tabs.close(h.tabId)).catch(() => {}); // already closed by the user is fine
}

async function endHelper(state) {
  const h = H;
  if (!h) return;
  clearInterval(h.timer); H = null;
  await closeHelperTab(h);
  const t = h.entry.thread;
  t.state = state; if (h.screen) t.raw = h.screen.slice(-4000);
  try { await persist(h.note); } catch (e) { showErr(e); }
  renderNote();
  renderList();
}

function renderHelper() {
  const box = $("#hpanel");
  if (!box || !H) return;
  // the message box opens once the agent's session is known (it is not yet when the helper area is first drawn)
  for (const id of ["#hinput", "#hsend"]) { const n = $(id); if (n) n.disabled = !H.sid; }
  const t = H.entry.thread;
  const scr = el("div", { class: "hscreen" }, H.screen ? renderScreen(H.screen) : el("div", { class: "empty-note" }, H.sid ? tr("화면을 불러오는 중…") : tr("에이전트를 시작하는 중…")));
  box.replaceChildren(
    el("div", { class: "hhead" }, el("b", {}, tr("작성 도우미")), chip(H.agent.name),
      el("span", { class: "hstat" }, tr("대화 내용은 메모에 자동 저장 · {0}", t.at ? t.at.slice(11) : "")),
      el("button", { class: "btn", onclick: guard(async () => { await endHelper("done"); }) }, tr("끝내기"))),
    H.err ? el("div", { class: "err hwarn" }, H.err) : null,
    scr);
  scr.scrollTop = scr.scrollHeight;
}

/* ---------- closing the tab ends the helper (and its agent) first ---------- */
try {
  muxy.lifecycle.onBeforeClose(async () => {
    await Promise.race([leaveMemo(), new Promise((r) => setTimeout(r, 4000))]).catch(() => {}); // what was typed is written first
    if (H) await Promise.race([endHelper("done"), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
    return false;
  });
} catch { /* without the hook the agent's watchdog still ends it */ }

/* ---------- boot ---------- */
const myTitle = SC ? `${tr("노트")} · ${SC.name || tr("전역")}` : tr("노트");
$("#title").textContent = SC ? myTitle : tr("노트");
/* A ws tab offers 전체 (ws + member projects) / 워크스페이스 (ws only); a proj tab has no sub-scopes. */
if (SC && SC.kind === "ws") {
  $("#scopes").replaceChildren(el("button", { "data-s": "all", class: "on" }, tr("전체")), el("button", { "data-s": "ws" }, tr("워크스페이스")));
  $("#scopes").hidden = false;
} else {
  $("#scopes").hidden = !!SC;
}
$("#scopes").addEventListener("click", guard(async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (H) { showErr(new Error(tr("작성 도우미를 끝낸 뒤 다른 노트로 이동해 주세요."))); return; }
  await leaveMemo(); // what was typed in the open memo is saved before the note closes
  S.filter = b.dataset.s;
  $("#scopes").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  // choosing another scope closes the open note (a half-written panel goes with it)
  S.cur = null; S.known = new Set(); S.sel = null; S.q = ""; S.delId = null; S.panel = null; S.view = "note";
  renderList(); renderNote();
}));
$("#new").addEventListener("click", () => { S.view = "note"; S.panel = newNoteForm; renderNote(); });
/* The note list's search (title or scope name) and order, in the list's own header. */
$("#nsearch").addEventListener("input", (ev) => { S.nq = ev.target.value; renderList(); });
$("#nsearch").addEventListener("keydown", (ev) => { if (ev.key === "Escape" && ev.target.value) { ev.target.value = ""; S.nq = ""; renderList(); } });
$("#nsort").replaceChildren(ico("sort"));
$("#nsort").addEventListener("click", (ev) => sortMenu(ev.currentTarget, NOTE_SORTS, S.nsort, (v) => { S.nsort = v; store.set("notes.sort.notes", v).catch(() => {}); renderList(); }));
$("#settings").addEventListener("click", () => { if (S.view === "settings") { S.view = "note"; renderNote(); } else renderSettings(); });
/* Re-reading the open note from disk is skipped while something typed is not on disk yet: changes waiting for the
 * autosave, or a new memo that has no text so far. The memo open in the editor stays open when it is still there. */
const unsavedTyping = () => !!(S.pending || saveTimer || (selected() && !S.known.has(S.sel)));
function adoptLoaded(note) {
  S.cur = note; S.known = new Set(note.entries.map((x) => x.id));
  if (!note.entries.some((x) => x.id === S.sel)) { const first = sortMemos(note.entries)[0]; S.sel = first ? first.id : null; }
  renderNote();
}
/* Explicit reload: re-read the list (and membership), then the open note from disk — never over unsaved typing or a running helper. */
$("#refresh").addEventListener("click", guard(async () => {
  await refreshList();
  if (H || unsavedTyping() || S.view !== "note" || !S.cur) return;
  const note = await NS.load(S.cur.file).catch(() => null);
  if (note) adoptLoaded(note);
}));
/* "저장 후 이슈로 등록" from the quick-note window (storage "notes.open", at most a minute old): the memo opens and the issue
 * form follows. The window reuses a notes tab that is already open (openNotesTab), so the hand-over is taken at start
 * and also whenever the tab comes forward again — by a tab that lists that note, so another notes tab leaves it alone. */
let booted = false;
async function takeHandoff() {
  const h = await store.get("notes.open", null);
  if (!h || !h.file || Date.now() - (h.at || 0) >= 60000) return false;
  if (!S.notes.some((n) => n.file === h.file)) await refreshList();
  if (!visible().some((n) => n.file === h.file)) return false;
  await store.set("notes.open", null);
  await openNote(h.file, h.entryId);
  const e = S.cur && S.cur.file === h.file ? S.cur.entries.find((x) => x.id === h.entryId) : null;
  if (e && h.issue) await registerIssue(e);
  return true;
}
document.addEventListener("visibilitychange", guard(async () => { if (booted && !document.hidden) await takeHandoff(); }));
/* Coming back to the tab picks up memos another window (the quick-note modal) added; the open memo keeps its caret
 * unless the set of memos changed. */
window.addEventListener("focus", guard(async () => {
  if (H || S.view === "settings") return;
  if (booted && (await takeHandoff())) return;
  await refreshList();
  if (!S.cur || unsavedTyping()) return;
  const note = await NS.load(S.cur.file).catch(() => null);
  if (note && JSON.stringify(note.entries.map((e) => e.id)) !== JSON.stringify(S.cur.entries.map((e) => e.id))) adoptLoaded(note);
}));
/* Leaves this tab's id in the shared record (sidebar/shared.js), so openNotesTab finds it again even after Muxy restores it
 * unloaded (with the manifest title only). Done only when the title names a single tab, so it is surely this one. */
async function registerNotesTab() {
  const mine = [];
  for (const p of await muxy.projects.list().catch(() => [])) for (const t of await muxy.tabs.list({ project: p.id }).catch(() => [])) if (t.kind === "extensionWebView" && (t.customTitle || t.title) === myTitle) mine.push(t.id);
  if (mine.length === 1) await rememberTabKey(notesKey(SC), mine[0]);
}
(async () => {
  try { await muxy.tabs.setTitle(myTitle); } catch { /* the default title stays */ }
  registerNotesTab().catch(() => {});
  tabIcon("note.text");
  await loadChoices();
  await loadSorts();
  try { await refreshList(); } catch (e) { showErr(e); renderList(); }
  booted = true;
  try { if (await takeHandoff()) return; } catch (err) { showErr(err); }
  const first = shownNotes()[0];
  if (first) await openNote(first.file); else renderNote();
})();
