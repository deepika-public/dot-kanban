// Acceptance test in a real Obsidian Desktop, on a disposable vault and profile. Drives
// the board as a user would (pointer drags, clicks, keys, menus) and checks the Markdown
// files on disk after each action. Tasks is installed, first disabled, then enabled.
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchObsidian, makeVault, shutdown, sleep, until, TASKS_ID, TASKS_STATUSES } from "./obsidian.mjs";

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

const BOARD = [
  "# Board",
  "",
  "```dot-kanban",
  "column [ ]",
  "column [/]",
  "column [?] Clarify",
  "column [x] | sort by done reverse",
  "path does not include Archive/",
  "add to Inbox/New",
  "width 150px",
  "```",
  "",
].join("\n");

const LANES = ["```dot-kanban", "column [ ]", "path includes Projects/", "group by o", "hide path, due", "colum [x]", "```", ""].join("\n");

const ALPHA = [
  "---",
  "title: Alpha project",
  "owner: Carol",
  "---",
  "# Alpha",
  "",
  "- [ ] Plan the launch ⏫ [owner:: Alice, Bob]",
  "- [/] Build the thing",
  "    - [x] Sub done",
  "    - [ ] Sub open",
  "- [?] Ask the client",
  "- [x] Old done ✅ 2026-01-02",
  "- [ ] Water plants 🔁 every week 📅 2026-01-05",
  '- [ ] Read [the spec](https://example.com/spec) <img src=x onerror="window.__pwned=1">',
  "- [-] Dropped",
  "- [r] Mystery",
  "",
].join("\n");

const WIDE = ["```dot-kanban", "column [ ]", "column [/]", "column [?]", "column [x]", "path includes Projects/", "width 700px", "```", ""].join("\n");

const files = {
  "Board.md": BOARD,
  "Wide.md": WIDE,
  "Narrow.md": ["```dot-kanban", "column [ ]", "path includes Projects/", "width 200px", "```", ""].join("\n"),
  "Lanes.md": LANES,
  "Projects/Alpha.md": ALPHA,
  "Projects/Windows.md": "- [ ] Crlf task [o:: Dana]\r\n- [ ] Other line\r\n",
  "Archive/Old.md": "- [ ] Archived task\n",
};

const base = mkdtempSync(join(tmpdir(), "dot-kanban-obs-"));
const processes = [];
const sockets = [];
let failed = false;
let dev;
try {
  console.log("Isolated profile and vault:", base);
  // Tasks cycles ` ` → `<` → `/` → `x`: completing a recurring task goes through them.
  const vault = await makeVault(base, files, { tasks: true, tasksData: TASKS_STATUSES });
  const read = (path) => readFileSync(join(vault, path), "utf8");
  ({ dev } = await launchObsidian(base, vault, { processes, sockets }));
  await dev.eval(`app.plugins.disablePlugin('${TASKS_ID}').then(()=>true)`);

  // Helpers living in the page: boards, columns and cards as the user sees them.
  const helpers = `window.__k = {
    board: (i = 0) => document.querySelectorAll('.markdown-reading-view .dot-kanban')[i],
    columns: (i = 0) => Object.fromEntries([...(window.__k.board(i)?.querySelectorAll('.dot-kanban-column') ?? [])].map((c) =>
      [c.dataset.status, [...c.querySelectorAll('.dot-kanban-card-title')].map((t) => t.textContent.trim())])),
    card: (title, i = 0) => [...window.__k.board(i).querySelectorAll('.dot-kanban-card')].find((c) =>
      c.querySelector('.dot-kanban-card-title').textContent.includes(title)),
    notices: () => [...document.querySelectorAll('.notice')].map((n) => n.textContent),
  }; true`;
  const columns = (i = 0) => dev.eval(`window.__k.columns(${i})`);
  const inColumn = (status, title, i = 0) => async () => (await columns(i))[status]?.some((t) => t.includes(title));
  const openBoard = (file = "Board.md") =>
    dev.eval(`(async()=>{const leaf=app.workspace.getLeaf(false);await leaf.setViewState({type:'markdown',state:{file:'${file}',mode:'preview'}});app.workspace.setActiveLeaf(leaf,{focus:true});return true})()`);
  const mouse = (type, x, y, buttons) => dev.call("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
  /** A real pointer drag, from the middle of a card's title to the middle of a cell. */
  const drag = async (cardExpr, cellExpr) => {
    await dev.eval(`(${cardExpr}).scrollIntoView({block:'center'}), true`);
    // Reading view renders the sections it scrolls to: let the layout settle first.
    await sleep(500);
    const a = await dev.eval(`(()=>{const r=(${cardExpr}).querySelector('.dot-kanban-card-title').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    // Pick the card up first: priority bands appear then, and move what is below.
    await mouse("mousePressed", a.x, a.y, 1);
    for (let i = 1; i <= 3; i++) await mouse("mouseMoved", a.x + i * 3, a.y, 1);
    await sleep(100);
    const b = await dev.eval(`(()=>{const r=(${cellExpr}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+Math.min(r.height/2,30)}})()`);
    for (let i = 1; i <= 12; i++) await mouse("mouseMoved", a.x + ((b.x - a.x) * i) / 12, a.y + ((b.y - a.y) * i) / 12, 1);
    await sleep(100);
    await mouse("mouseReleased", b.x, b.y, 0);
  };
  const clickUndo = () => dev.eval(`(()=>{const b=[...document.querySelectorAll('.dot-kanban-notice-undo')].pop();b.click();return true})()`);

  await dev.eval(`(()=>{window.__errors=[];const o=console.error;console.error=(...a)=>{window.__errors.push(a.map((x)=>x?.stack??String(x)).join(' ').slice(0,500));o(...a)};
    window.addEventListener('error',(e)=>window.__errors.push(String(e.error?.stack??e.message).slice(0,500)));
    window.addEventListener('unhandledrejection',(e)=>window.__errors.push(String(e.reason?.stack??e.reason).slice(0,500)));return true})()`);
  await openBoard();
  await dev.eval(helpers);
  const first = await until(async () => {
    const c = await columns();
    return c["to-do"]?.some((t) => t.includes("Water plants")) && c;
  }, 30000, "the board");
  assert.deepEqual(Object.keys(first), ["to-do", "incomplete", "question", "done"]);
  assert.deepEqual(first.incomplete, ["Build the thing"]);
  assert.deepEqual(first.question, ["Ask the client"]);
  assert.equal(first["to-do"][0], "Plan the launch [owner:: Alice, Bob]", "priority first; only Tasks emojis leave the title");
  assert.ok(first["to-do"].includes("Crlf task [o:: Dana]") && !JSON.stringify(first).includes("Archived task"), "path filter");
  assert.ok(!JSON.stringify(first).includes("Sub open"), "sub-tasks are not cards");
  console.log("PASS: one column per checkbox, sort, path filter, sub-tasks folded.");

  // Card content: people (inherited or not), progress, note, safe title.
  const card = await dev.eval(`(()=>{const k=window.__k;const plan=k.card('Plan the launch'),build=k.card('Build the thing'),read=k.card('Read');
    return {plan:[...plan.querySelectorAll('.dot-kanban-person')].map(p=>p.getAttribute('aria-label')),
      build:[...build.querySelectorAll('.dot-kanban-person')].map(p=>p.getAttribute('aria-label')),
      inherited:build.querySelector('.dot-kanban-people').classList.contains('is-inherited'),
      progress:build.querySelector('.dot-kanban-meta').textContent, source:build.querySelector('.dot-kanban-card-source').textContent,
      img:!!read.querySelector('img'), pwned:!!window.__pwned, href:read.querySelector('a.external-link')?.getAttribute('href'),
      overdue:k.card('Water plants').querySelector('.dot-kanban-meta.is-overdue')!==null}})()`);
  assert.deepEqual(card, {
    plan: ["Alice", "Bob"],
    build: ["Carol"],
    inherited: true,
    progress: "1/2",
    source: "Projects/Alpha.md",
    img: false,
    pwned: false,
    href: "https://example.com/spec",
    overdue: true,
  });
  console.log("PASS: people, inheritance, progress, source, overdue date, HTML shown as text.");

  // The board's </> opens the block's source; then back to reading.
  await dev.eval(`[...window.__k.board().querySelectorAll('.dot-kanban-icon-button')].find((b)=>/bloc|block/.test(b.getAttribute('aria-label'))).click(), true`);
  await until(() => dev.eval(`(()=>{const e=app.workspace.activeEditor?.editor;return app.workspace.activeLeaf.view.getMode()==='source'&&e&&e.getLine(e.getCursor().line)==='column [ ]'})()`), 5000, "</> in the block's source");
  await openBoard();
  await until(() => dev.eval(`window.__k.board()?.querySelectorAll('.dot-kanban-card').length > 0`), 10000, "the board again");
  console.log("PASS: </> opens the block's source.");

  // The note's own checkboxes: [?] drawn in its color, [/] not crossed out, [x] crossed out.
  await dev.eval(`(async()=>{const leaf=app.workspace.getLeaf(false);await leaf.setViewState({type:'markdown',state:{file:'Projects/Alpha.md',mode:'preview'}});return true})()`);
  const boxes = await until(() => dev.eval(`(()=>{const li=(t)=>[...document.querySelectorAll('.markdown-reading-view li.task-list-item')].find((l)=>l.textContent.includes(t));
    const ask=li('Ask the client'), build=li('Build the thing'), old=li('Old done');
    return ask && {body:document.body.classList.contains('dot-kanban-checkboxes'),
      ask:getComputedStyle(ask.querySelector('input')).backgroundColor, done:getComputedStyle(old.querySelector('input')).backgroundColor,
      build:getComputedStyle(build).textDecorationLine, old:getComputedStyle(old).textDecorationLine}})()`), 10000, "the note's checkboxes");
  assert.ok(boxes.body && boxes.ask !== boxes.done, `[?] has its own color: ${JSON.stringify(boxes)}`);
  assert.ok(!boxes.build.includes("line-through") && boxes.old.includes("line-through"), JSON.stringify(boxes));
  await openBoard();
  await until(() => dev.eval(`window.__k.board()?.querySelectorAll('.dot-kanban-card').length > 0`), 10000, "the board again");
  console.log("PASS: checkboxes drawn in notes.");

  // What is read but not shown is counted and listed with its reason.
  await dev.eval(`window.__k.board().querySelector('.dot-kanban-summary .dot-kanban-link').click(), true`);
  const hidden = await until(() => dev.eval(`[...document.querySelectorAll('.dot-kanban-hidden-item')].map(i=>i.textContent)`), 5000, "hidden list");
  assert.equal(hidden.length, 2);
  assert.ok(hidden.some((h) => h.includes("Dropped")) && hidden.some((h) => h.includes("Mystery")));
  await dev.eval(`document.querySelector('.modal-close-button').click(), true`);
  console.log("PASS: hidden tasks listed with their reason.");

  // Drag a card to another column: the checkbox changes, nothing else.
  // Dropped in the band of its own priority (none): only the checkbox changes.
  await drag(`window.__k.card('Build the thing')`, `window.__k.board().querySelector('.dot-kanban-column[data-status="question"] .dot-kanban-band[data-priority="none"]')`);
  await until(() => read("Projects/Alpha.md").includes("- [?] Build the thing\n"), 10000, "drag written");
  await until(inColumn("question", "Build the thing"), 10000, "drag shown");
  console.log("PASS: a pointer drag changes the checkbox.");

  // The checkbox completes and dates; Undo puts the line back.
  await dev.eval(`window.__k.card('Plan the launch').querySelector('.dot-kanban-check').click(), true`);
  await until(() => read("Projects/Alpha.md").includes(`- [x] Plan the launch ⏫ [owner:: Alice, Bob] ✅ ${today}`), 10000, "check written");
  await until(async () => (await columns()).done?.[0]?.startsWith("Plan the launch"), 10000, "newest done first");
  await clickUndo();
  await until(() => read("Projects/Alpha.md").includes("- [ ] Plan the launch ⏫ [owner:: Alice, Bob]\n"), 10000, "undo written");
  console.log("PASS: check, done date, sort by done reverse, undo.");

  // Right click: the menu's Priority submenu writes the Tasks emoji.
  await dev.eval(`(()=>{const c=window.__k.card('Read');const r=c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:r.left+20,clientY:r.top+10}));return true})()`);
  const item = (pattern) =>
    dev.eval(`(()=>{const i=[...document.querySelectorAll('.menu-item')].find((m)=>${pattern}.test(m.textContent.trim()));if(!i)return false;
      i.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));i.click();return true})()`);
  await until(() => item("/^Priorit/"), 5000, "the Priority item");
  await until(() => item("/^(Haute|High)$/"), 5000, "the High item");
  await until(() => read("Projects/Alpha.md").includes('<img src=x onerror="window.__pwned=1"> ⏫'), 10000, "priority written");
  console.log("PASS: card menu, priority submenu.");

  // Keyboard: Space lifts, → targets the next column, Space drops.
  const key = (title, k) => dev.eval(`(()=>{const c=window.__k.card(${JSON.stringify(title)});c.focus();c.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(k)},bubbles:true}));return true})()`);
  await key("Ask the client", " ");
  await key("Ask the client", "ArrowRight");
  await key("Ask the client", " ");
  await until(() => read("Projects/Alpha.md").includes(`- [x] Ask the client ✅ ${today}`), 10000, "keyboard move written");
  console.log("PASS: keyboard move.");

  // A recurring task waits for Tasks; with Tasks, the next occurrence is written.
  // Reading view can draw the note again meanwhile: the card is looked for until it is there.
  const clickCheck = (title) =>
    until(() => dev.eval(`(()=>{const b=window.__k.card(${JSON.stringify(title)})?.querySelector('.dot-kanban-check');b?.click();return !!b})()`), 10000, `the check of ${title}`);
  const before = read("Projects/Alpha.md");
  await clickCheck("Water plants");
  await until(() => dev.eval(`window.__k.notices().some(n=>n.includes('🔁'))`), 5000, "recurring notice");
  await sleep(300);
  assert.equal(read("Projects/Alpha.md"), before);
  await dev.eval(`app.plugins.enablePlugin('${TASKS_ID}').then(()=>true)`);
  await until(() => dev.eval(`!!app.plugins.plugins['${TASKS_ID}']?.apiV1`), 15000, "Tasks API");
  // Tasks read the suggested statuses: its cycle goes from [ ] to [<].
  assert.equal(await dev.eval(`app.plugins.plugins['${TASKS_ID}'].apiV1.executeToggleTaskDoneCommand('- [ ] a', 'a.md')`), "- [<] a");
  await clickCheck("Water plants");
  await until(() => /- \[ \] Water plants 🔁 every week 📅 2026-01-12\n- \[x\] Water plants 🔁 every week 📅 2026-01-05 ✅ \d{4}-\d{2}-\d{2}\n/.test(read("Projects/Alpha.md")), 10000, "recurrence written by Tasks");
  console.log("PASS: recurring tasks: refused without Tasks, next occurrence with it, through Tasks' cycle.");

  // Lanes: errors listed with a suggestion; a drag to another lane rewrites `to`, CRLF kept.
  await openBoard("Lanes.md");
  await until(() => dev.eval(`window.__k.board()?.querySelectorAll('.dot-kanban-lane').length >= 4`), 15000, "the lanes");
  const errors = await dev.eval(`window.__k.board().querySelector('.dot-kanban-errors')?.textContent`);
  assert.match(errors, /colum/);
  assert.match(errors, /column/);
  const lanes = await dev.eval(`[...window.__k.board().querySelectorAll('.dot-kanban-lane-label')].map(l=>l.textContent)`);
  assert.deepEqual(lanes.slice(0, 4), ["Alice", "Bob", "Carol", "Dana"]);
  await drag(
    `[...window.__k.board().querySelectorAll('.dot-kanban-card')].find(c=>c.textContent.includes('Crlf task'))`,
    `[...window.__k.board().querySelectorAll('.dot-kanban-lane')].find(l=>l.textContent.includes('Carol')).querySelector('.dot-kanban-cell[data-column="0"] .dot-kanban-band[data-priority="none"]')`,
  );
  await until(() => read("Projects/Windows.md") === "- [ ] Crlf task [owner:: Carol]\r\n- [ ] Other line\r\n", 10000, "lane drag written");
  console.log("PASS: block errors, lanes by person, drag between lanes, CRLF kept.");
  await openBoard();

  const lineOf = (text) => read("Projects/Alpha.md").split("\n").findIndex((l) => l.includes(text));
  // A change made outside Obsidian reaches the board.
  await openBoard();
  appendFileSync(join(vault, "Projects/Alpha.md"), "- [ ] Added from outside\n");
  await until(inColumn("to-do", "Added from outside"), 15000, "external change");
  writeFileSync(join(vault, "Projects/Alpha.md"), read("Projects/Alpha.md").replace("Added from outside", "Renamed outside"));
  await until(inColumn("to-do", "Renamed outside"), 15000, "external edit");
  console.log("PASS: external changes are followed.");

  // An edit in an open note shows on the board before Obsidian saves the note.
  const editLine = lineOf("Renamed outside");
  await dev.eval(`(async()=>{const leaf=app.workspace.getLeaf('split');await leaf.setViewState({type:'markdown',state:{file:'Projects/Alpha.md',mode:'source',source:false}});
    leaf.view.editor.setLine(${editLine}, '- [/] Renamed outside');return true})()`);
  const started = Date.now();
  await until(inColumn("incomplete", "Renamed outside"), 3000, "the board following the editor");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500 && read("Projects/Alpha.md").includes("- [ ] Renamed outside"), `followed in ${elapsed} ms, before the save`);
  await until(() => read("Projects/Alpha.md").includes("- [/] Renamed outside"), 5000, "the editor's save");
  await dev.eval(`app.workspace.getLeavesOfType('markdown').filter((l)=>l.view.file?.path!=='Board.md').forEach((l)=>l.detach()), true`);
  console.log(`PASS: an edit in an open note shows on the board in ${elapsed} ms, before the save.`);

  // A drag into a priority band of the same column writes the priority.
  await drag(`window.__k.card('Renamed outside')`, `window.__k.board().querySelector('.dot-kanban-column[data-status="incomplete"] .dot-kanban-band[data-priority="highest"]')`);
  await until(() => read("Projects/Alpha.md").includes("- [/] Renamed outside 🔺"), 10000, "the band's priority written");
  // The note is written first, the board drawn again a moment later.
  await until(() => dev.eval(`window.__k.board().querySelectorAll('.dot-kanban-band').length === 0`), 2000, "bands only while dragging");
  console.log("PASS: a drag into a priority band writes the priority.");

  // Toolbar: search, case and accent-insensitive, applied once the typing pauses.
  await dev.eval(`(()=>{const i=window.__k.board().querySelector('.dot-kanban-search input');i.value='CRLF';i.dispatchEvent(new Event('input'));return true})()`);
  await until(async () => (await columns())["to-do"]?.length === 1, 5000, "the search applied");
  assert.deepEqual((await columns())["to-do"], ["Crlf task [owner:: Carol]"]);
  await dev.eval(`(()=>{const i=window.__k.board().querySelector('.dot-kanban-search input');i.value='';i.dispatchEvent(new Event('input'));return true})()`);
  await until(async () => (await columns())["to-do"]?.length > 1, 5000, "the search cleared");
  // A card selected before keeps the focus no more once the search has it: each redraw
  // after a keystroke leaves the focus in the search.
  await dev.eval(`(()=>{window.__k.card('Old done').focus();const i=window.__k.board().querySelector('.dot-kanban-search input');i.focus();
    i.value='o';i.dispatchEvent(new Event('input'));return true})()`);
  await sleep(500);
  assert.ok(await dev.eval(`document.activeElement===window.__k.board().querySelector('.dot-kanban-search input')`), "the search keeps the focus");
  await dev.eval(`(()=>{const i=window.__k.board().querySelector('.dot-kanban-search input');i.value='';i.dispatchEvent(new Event('input'));i.blur();return true})()`);
  await until(async () => (await columns())["to-do"]?.length > 1, 5000, "the search cleared");
  console.log("PASS: search, the focus kept while typing.");

  // A click selects the card and opens its note in a split next to the board, cursor on the
  // task, the focus kept on the board; a click on another card shows its task there, as
  // Ctrl+click and right click › Open the note alongside do.
  const alongside = (path = "Projects/Alpha.md") =>
    dev.eval(`(()=>{const l=app.workspace.getLeavesOfType('markdown').find(l=>l.view.file?.path==='${path}');
      return l && {line:l.view.editor.getCursor().line,board:!!window.__k.board(),leaves:app.workspace.getLeavesOfType('markdown').length}})()`);
  const boardActive = () => dev.eval(`app.workspace.getActiveFile()?.path === 'Board.md'`);
  const closeAlongside = async () => {
    await dev.eval(`app.workspace.getLeavesOfType('markdown').filter((l)=>l.view.file?.path!=='Board.md').forEach((l)=>l.detach()), true`);
    // A closed window leaves the main one behind: it draws again once in front.
    await dev.call("Page.bringToFront").catch(() => {});
    await openBoard();
    await until(() => dev.eval(`!!window.__k.board()`), 10000, "the board again");
  };
  await dev.eval(`window.__k.card('Old done').querySelector('.dot-kanban-card-source').click(), true`);
  // Splitting the pane draws the board's note again: the board is awaited.
  await until(async () => JSON.stringify(await alongside()) === JSON.stringify({ line: lineOf("Old done"), board: true, leaves: 2 }), 5000, "the cursor on the task").catch(() => {});
  assert.deepEqual(await alongside(), { line: lineOf("Old done"), board: true, leaves: 2 });
  assert.ok(await dev.eval(`window.__k.card('Old done').classList.contains('is-focused')`), "a click selects the card");
  await until(boardActive, 3000, "the focus stays on the board");
  await dev.eval(`window.__k.card('Ask the client').querySelector('.dot-kanban-card-source').click(), true`);
  await until(async () => (await alongside())?.line === lineOf("Ask the client"), 5000, "the note following the click");
  await dev.eval(`window.__k.card('Build the thing').querySelector('.dot-kanban-card-source').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true,metaKey:true})), true`);
  await until(async () => (await alongside())?.line === lineOf("Build the thing"), 5000, "Ctrl+click in the same split");
  await dev.eval(`(()=>{const c=window.__k.card('Old done');const r=c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:r.left+20,clientY:r.top+10}));return true})()`);
  await until(() => item("/^(Ouvrir la note à côté|Open the note alongside)$/"), 5000, "the Open item");
  await until(async () => (await alongside())?.line === lineOf("Old done"), 5000, "Open the note alongside");
  assert.equal((await alongside()).leaves, 2, "one note alongside, reused");
  console.log("PASS: a click opens the note alongside, then follows; Ctrl+click; Open the note alongside; the same split.");

  // A group of tabs already open next to the board: a card's note is added there as its last
  // tab, the note shown before kept; a tab already showing the note is shown again.
  await closeAlongside();
  await dev.eval(`(async()=>{const board=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='Board.md');const l=app.workspace.getLeaf('split','vertical');
    await l.openFile(app.vault.getAbstractFileByPath('Narrow.md'),{active:false});app.workspace.setActiveLeaf(board,{focus:true});return true})()`);
  await until(() => dev.eval(`app.workspace.getLeavesOfType('markdown').length===2 && !!window.__k.board()`), 5000, "a note next to the board");
  const tabs = () => dev.eval(`(()=>{const n=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='Narrow.md');
    return n.parent.children.map((l)=>[l.view.file?.path,l.view.containerEl.isShown()])})()`);
  await dev.eval(`window.__k.card('Old done').querySelector('.dot-kanban-card-source').click(), true`);
  await until(async () => (await alongside())?.line === lineOf("Old done"), 5000, "the task in a new last tab");
  assert.deepEqual(await tabs(), [["Narrow.md", false], ["Projects/Alpha.md", true]], "added as the last tab, shown");
  await until(boardActive, 3000, "the focus stays on the board");
  // Narrow shown again: a click on a card of Alpha shows Alpha's tab, no new one.
  await dev.eval(`(()=>{const n=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='Narrow.md');app.workspace.revealLeaf(n);return true})()`);
  await until(async () => (await tabs())[0][1], 5000, "Narrow shown");
  await dev.eval(`window.__k.card('Ask the client').querySelector('.dot-kanban-card-source').click(), true`);
  await until(async () => (await alongside())?.line === lineOf("Ask the client"), 5000, "the tab already showing the note");
  assert.deepEqual(await tabs(), [["Narrow.md", false], ["Projects/Alpha.md", true]], "the same tab, shown");
  console.log("PASS: next to the board, a tab showing the note is reused, else one is added last.");

  // Only a group to the left of the board: the note goes there. With one to the right too,
  // the right one is taken.
  const groupOf = (path) => dev.eval(`(()=>{const l=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='${path}');
    return l.parent.children.map((c)=>c.view.file?.path)})()`);
  const splitBoard = (path, before) => dev.eval(`(async()=>{const board=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='Board.md');
    const l=app.workspace.createLeafBySplit(board,'vertical',${before});await l.openFile(app.vault.getAbstractFileByPath('${path}'),{active:false});
    app.workspace.setActiveLeaf(board,{focus:true});return true})()`);
  await closeAlongside();
  await splitBoard("Narrow.md", true);
  await until(() => dev.eval(`app.workspace.getLeavesOfType('markdown').length===2 && !!window.__k.board()`), 5000, "a note left of the board");
  await dev.eval(`window.__k.card('Old done').querySelector('.dot-kanban-card-source').click(), true`);
  await until(async () => (await alongside())?.line === lineOf("Old done"), 5000, "the task in the group on the left");
  assert.deepEqual(await groupOf("Projects/Alpha.md"), ["Narrow.md", "Projects/Alpha.md"], "added to the group on the left");
  // Projects/Windows.md is kept out of the editor: Obsidian would save it with LF endings.
  await closeAlongside();
  await splitBoard("Narrow.md", true);
  await splitBoard("Wide.md", false);
  await until(() => dev.eval(`app.workspace.getLeavesOfType('markdown').length===3 && !!window.__k.board()`), 5000, "notes left and right of the board");
  await dev.eval(`window.__k.card('Old done').querySelector('.dot-kanban-card-source').click(), true`);
  await until(async () => (await alongside())?.line === lineOf("Old done"), 5000, "the task in the group on the right");
  assert.deepEqual(await groupOf("Projects/Alpha.md"), ["Wide.md", "Projects/Alpha.md"], "the group on the right first");
  console.log("PASS: the group to the right of the board first, else the one to its left.");

  // A note in another window is no tab alongside: the board's own window gets a split.
  await closeAlongside();
  await dev.eval(`(async()=>{const board=app.workspace.getLeavesOfType('markdown').find((l)=>l.view.file?.path==='Board.md');
    const l=app.workspace.openPopoutLeaf();await l.openFile(app.vault.getAbstractFileByPath('Projects/Alpha.md'),{active:false});
    app.workspace.setActiveLeaf(board,{focus:true});return true})()`);
  await until(() => dev.eval(`app.workspace.getLeavesOfType('markdown').length===2 && !!window.__k.board()`), 10000, "a note in another window");
  await dev.eval(`window.__k.card('Old done').querySelector('.dot-kanban-card-source').click(), true`);
  await until(() => dev.eval(`app.workspace.getLeavesOfType('markdown').filter((l)=>l.view.file?.path==='Projects/Alpha.md'&&l.view.containerEl.win===window).length===1`), 5000, "the note in the board's window");
  assert.equal(await dev.eval(`app.workspace.getLeavesOfType('markdown').length`), 3, "a split in the board's window, the other window left alone");
  console.log("PASS: another window is left alone.");
  // Back to the board alone: close the notes the gestures opened.
  await closeAlongside();

  // A wide board scrolls from a bar above it too; a narrow one shows none.
  const topBar = (i = 0) =>
    dev.eval(`(()=>{const b=window.__k.board(${i});const top=b.querySelector('.dot-kanban-scroll-top'),s=b.querySelector('.dot-kanban-scroller');
      return {hidden:top.classList.contains('is-hidden'),width:top.firstElementChild.offsetWidth,scrollWidth:s.scrollWidth,left:s.scrollLeft,topLeft:top.scrollLeft}})()`);
  const shownBoard = (file) =>
    until(() => dev.eval(`app.workspace.getActiveFile()?.path==='${file}' && document.querySelectorAll('.markdown-reading-view .dot-kanban').length===1
      && !!window.__k.board().querySelector('.dot-kanban-card')`), 10000, file);
  await openBoard("Narrow.md");
  await shownBoard("Narrow.md");
  await sleep(300);
  assert.equal((await topBar()).hidden, true, "no bar above a board that fits");
  assert.equal(await dev.eval(`!!window.__k.board().querySelector('.dot-kanban-add')`), false, "no Add button without `add to`");
  await openBoard("Wide.md");
  await shownBoard("Wide.md");
  await until(async () => !(await topBar()).hidden, 10000, "the bar above a wide board");
  const wide = await topBar();
  assert.equal(wide.width, wide.scrollWidth, "as wide as the board");
  await dev.eval(`(()=>{window.__k.board().querySelector('.dot-kanban-scroll-top').scrollLeft=300;return true})()`);
  await until(async () => (await topBar()).left === 300, 5000, "the board following the bar above");
  await dev.eval(`(()=>{window.__k.board().querySelector('.dot-kanban-scroller').scrollLeft=120;return true})()`);
  await until(async () => (await topBar()).topLeft === 120, 5000, "the bar above following the board");
  console.log("PASS: a scroll bar above a wide board, following the one below.");

  // Add: the note is the one the block names; Tasks' dialog when Tasks is on, a description otherwise.
  await openBoard();
  await until(() => dev.eval(`!!window.__k.board()?.querySelector('.dot-kanban-add')`), 10000, "the Add button");
  // Turning Tasks on or off draws the note again: the button is looked for until it is there.
  const clickAdd = () => until(() => dev.eval(`(()=>{const b=window.__k.board()?.querySelector('.dot-kanban-add');b?.click();return !!b})()`), 10000, "the Add button");
  await dev.eval(`app.plugins.enablePlugin('${TASKS_ID}').then(()=>true)`);
  await until(() => dev.eval(`!!app.plugins.plugins['${TASKS_ID}']?.apiV1?.createTaskLineModal`), 10000, "Tasks' API");
  await clickAdd();
  await until(() => dev.eval(`document.querySelectorAll('.modal-container').length===1`), 5000, "Tasks' dialog");
  await dev.eval(`(()=>{document.querySelector('.modal-container .modal-close-button').click();return true})()`);
  await until(() => dev.eval(`document.querySelectorAll('.modal-container').length===0`), 5000, "the dialog closed");
  await sleep(300);
  assert.equal(await dev.eval(`!!app.vault.getAbstractFileByPath('Inbox/New.md')`), false, "nothing written when cancelled");
  // What Tasks' dialog gives back is written as is, in a note and folder created for it.
  // `apiV1` is a getter, a new object each time: the dialog's answer is given through it.
  await dev.eval(`(()=>{const p=app.plugins.plugins['${TASKS_ID}'];const api=p.apiV1;
    Object.defineProperty(p,'apiV1',{configurable:true,get:()=>({...api,createTaskLineModal:async()=>'- [ ] From Tasks 📅 2026-12-01'})});return true})()`);
  await clickAdd();
  await until(() => { try { return read("Inbox/New.md") === "- [ ] From Tasks 📅 2026-12-01"; } catch { return false; } }, 10000, "the task from Tasks");
  await dev.eval(`app.plugins.disablePlugin('${TASKS_ID}').then(()=>true)`);
  await clickAdd();
  await until(() => dev.eval(`!!document.querySelector('.dot-kanban-new-task input')`), 5000, "the description dialog");
  await dev.eval(`(()=>{const i=document.querySelector('.dot-kanban-new-task input');i.value='Typed task';i.dispatchEvent(new Event('input'));
    document.querySelector('.dot-kanban-new-task button').click();return true})()`);
  await until(() => read("Inbox/New.md") === "- [ ] From Tasks 📅 2026-12-01\n- [ ] Typed task", 10000, "the typed task at the end");
  // The note is shown alongside, cursor on the new task, the focus kept on the board.
  await until(async () => (await alongside("Inbox/New.md"))?.line === 1, 5000, "the new task shown alongside");
  await until(boardActive, 3000, "the focus stays on the board after Add");
  // The notice comes just after the write: Undo is the one of this task.
  await until(async () => (await dev.eval(`window.__k.notices()`)).at(-1)?.includes("Typed task"), 5000, "the notice of the typed task");
  await clickUndo();
  await until(() => read("Inbox/New.md") === "- [ ] From Tasks 📅 2026-12-01", 10000, "Undo of an added task");
  // `| top`: before the first task of the note.
  writeFileSync(join(vault, "Board.md"), read("Board.md").replace("add to Inbox/New\n", "add to Inbox/New | top\n"));
  await until(() => dev.eval(`/au début|at the top/.test(window.__k.board()?.querySelector('.dot-kanban-add')?.getAttribute('aria-label') ?? '')`), 10000, "the board with | top");
  await clickAdd();
  await until(() => dev.eval(`!!document.querySelector('.dot-kanban-new-task input')`), 5000, "the description dialog");
  await dev.eval(`(()=>{const i=document.querySelector('.dot-kanban-new-task input');i.value='Top task';i.dispatchEvent(new Event('input'));
    document.querySelector('.dot-kanban-new-task button').click();return true})()`);
  await until(() => read("Inbox/New.md") === "- [ ] Top task\n- [ ] From Tasks 📅 2026-12-01", 10000, "the typed task at the top");
  await until(async () => (await alongside("Inbox/New.md"))?.line === 0, 5000, "the top task shown alongside");
  writeFileSync(join(vault, "Board.md"), read("Board.md").replace("add to Inbox/New | top\n", "add to Inbox/New\n"));
  await closeAlongside();
  console.log("PASS: Add, with Tasks' dialog or a description, at the end of the note the block names, or at the top; shown alongside; no button without it; Undo.");

  // Renaming a note keeps its cards writable.
  await dev.eval(`app.fileManager.renameFile(app.vault.getAbstractFileByPath('Projects/Windows.md'),'Projects/Renamed.md').then(()=>true)`);
  await until(async () => (await dev.eval(`window.__k.card('Crlf task')?.querySelector('.dot-kanban-card-source')?.textContent`)) === "Projects/Renamed.md", 10000, "rename");
  await dev.eval(`window.__k.card('Crlf task').querySelector('.dot-kanban-check').click(), true`);
  await until(() => read("Projects/Renamed.md").startsWith(`- [x] Crlf task [owner:: Carol] ✅ ${today}\r\n`), 10000, "write after rename");
  console.log("PASS: renamed notes stay writable.");
  console.log("ALL PASS");
} catch (error) {
  failed = true;
  console.error(error);
  const shown = await dev
    ?.eval(`JSON.stringify([...(document.querySelectorAll('.markdown-reading-view .dot-kanban') ?? [])].map((b) => b.innerText.replace(/\\s+/g, " ").slice(0, 600)))`)
    .catch(() => null);
  if (shown) console.error("Boards:", shown);
  const state = await dev
    ?.eval(`JSON.stringify({leaves:app.workspace.getLeavesOfType('markdown').map((l)=>[l.view.file?.path,l.view.getMode()]),
      modals:[...document.querySelectorAll('.modal-container')].map((m)=>m.innerText.slice(0,120)),
      plugins:[...app.plugins.enabledPlugins], loaded:Object.keys(app.plugins.plugins), dot-kanban:document.querySelectorAll('.dot-kanban').length, errors:window.__errors,
      reading:[...document.querySelectorAll('.markdown-reading-view')].map((r)=>r.innerText.slice(0,200))})`)
    .catch(() => null);
  if (state) console.error("Obsidian:", state);
  const shot = await dev?.call("Page.captureScreenshot", { format: "png" }).catch(() => null);
  if (shot) {
    writeFileSync(join(base, "failure.png"), Buffer.from(shot.data, "base64"));
    console.error("Screenshot:", join(base, "failure.png"));
  }
  console.error("Kept for inspection:", base);
} finally {
  await shutdown(processes, sockets);
  if (!failed && !process.env.KEEP) rmSync(base, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
