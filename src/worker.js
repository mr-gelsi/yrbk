// Yearbook Hub API for Cloudflare Workers + D1 (SQLite). The web page itself is served from /public.
import { SEED } from "./seed.js";
import { newPage, stage, taskList, STEPS, MAX_ON_PAGE } from "../public/logic.js";

const json = (data, status = 200) =>
  new Response(typeof data === "string" ? data : JSON.stringify(data), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const fail = (msg, status = 400) => json({ error: msg }, status);

// ---------- teams & ranked page requests ----------
const MAX_TEAM = MAX_ON_PAGE, CHOICES = 3;   // up to 4 students on a page, and up to 4 on a team
// "grants" remember which ranked request an assignment came from (for the green / yellow / red circles).
const pruneGrants = (p) => { if (p.grants) p.grants = p.grants.map((g) => ({ ...g, names: g.names.filter((n) => p.assignees.includes(n)) })).filter((g) => g.names.length); };
const rkey = (r) => (r.team ? "t:" + r.team : "s:" + r.name);   // who made a request: a student or a team
const groupOf = (p) => p.deadline ?? null;                       // each deadline has its own set of 3 choices
const isActive = (r) => r.status !== "declined";                 // declined requests free up their choice
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";            // no 0/O/1/I so codes are easy to read aloud
const rand = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => CODE_CHARS[x % CODE_CHARS.length]).join("");

// A spread is two pages designed together. Both pages always share their students, deadline, and proofs.
// Page requests live on the lower-numbered page only, so a spread is ONE choice.
const leadOf = async (env, page) => {
  if (page.spread && page.spread < page.num) return (await getPage(env, page.spread)) || page;
  return page;
};
const mateOf = async (env, page) => (page.spread ? await getPage(env, page.spread) : null);

// ---------- database helpers ----------
const pickDates = (o = {}) => ({ s1: o.s1 || "", s2: o.s2 || "", s3: o.s3 || "", first: o.first || "", second: o.second || "", editor: o.editor || "" });
const defaultSets = (flat) => [
  { id: 1, name: "Deadline 1", dates: pickDates(flat) },
  { id: 2, name: "Deadline 2", dates: pickDates() },
  { id: 3, name: "Deadline 3", dates: pickDates() },
];

let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS pages (num INTEGER PRIMARY KEY, data TEXT NOT NULL)"),
  ]);
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'settings'").first();
  if (!row) {
    // First visit: load the roster, pages 1-124, and checklists. Pages start with NO students assigned.
    const settings = { deadlineSets: defaultSets(SEED.deadlines), spotlight: true, requestsOpen: true, requestLimit: 5, templates: SEED.templates };
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO pages (num, data) SELECT json_extract(value, '$.num'), value FROM json_each(?)").bind(JSON.stringify(SEED.pages.map(newPage))),
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('roster', ?)").bind(JSON.stringify(SEED.roster)),
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('version', '1')"),
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('teams', '[]')"),
      env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('settings', ?)").bind(JSON.stringify(settings)),
    ]);
  }
  ready = true;
}
async function readMeta(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM meta").all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  return { settings: JSON.parse(m.settings), roster: JSON.parse(m.roster), version: Number(m.version), teams: JSON.parse(m.teams || "[]"), raw: m };
}
const rawPages = async (env) => (await env.DB.prepare("SELECT data FROM pages ORDER BY num").all()).results.map((r) => r.data);
const loadPages = async (env) => (await rawPages(env)).map((s) => JSON.parse(s));
async function getPage(env, n) {
  const r = await env.DB.prepare("SELECT data FROM pages WHERE num = ?").bind(Number(n)).first();
  return r ? JSON.parse(r.data) : null;
}
// Statements (not yet run). Every write batch also bumps the version so other browsers know to refresh.
const pageStmts = (env, pages) => {
  const out = [];
  for (let i = 0; i < pages.length; i += 100)
    out.push(env.DB.prepare("INSERT OR REPLACE INTO pages (num, data) SELECT json_extract(value, '$.num'), value FROM json_each(?)").bind(JSON.stringify(pages.slice(i, i + 100))));
  return out;
};
const metaStmt = (env, key, value) => env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value));
const write = (env, stmts) => env.DB.batch([...stmts, env.DB.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'version'")]);
const savePage = (env, page) => write(env, pageStmts(env, [page]));

function auth(request, env, roster) {
  const adv = request.headers.get("x-advisor");
  if (adv && env.ADVISOR_PASSCODE && adv === env.ADVISOR_PASSCODE) return { role: "advisor", name: "Advisor" };
  const code = request.headers.get("x-code");
  let name = "";
  try { name = decodeURIComponent(request.headers.get("x-name") || ""); } catch {}
  if (code && env.STUDENT_CODE && code === env.STUDENT_CODE && roster.some((r) => r.name === name)) return { role: "student", name };
  return null;
}

// ---------- handler ----------
export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(request) : fail("Not found", 404);
      if (!env.DB) return fail("The database isn't connected yet. Check the d1_databases section of wrangler.jsonc (SETUP.md, step 2).", 500);
      const path = url.pathname.replace(/^\/api\/?/, "");
      await init(env);
      const meta = await readMeta(env);
      const { settings, roster } = meta;

      if (path === "roster" && request.method === "GET") return json({ names: roster.map((r) => r.name) });

      if (!env.STUDENT_CODE || !env.ADVISOR_PASSCODE)
        return fail("Site setup incomplete: add STUDENT_CODE and ADVISOR_PASSCODE as secrets in Cloudflare (Settings > Variables and Secrets), then redeploy.", 500);

      const user = auth(request, env, roster);
      if (path === "login") return user ? json({ role: user.role, name: user.name }) : fail("Wrong name or code.", 401);
      if (!user) return fail("Please sign in again.", 401);

      const isAdv = user.role === "advisor";
      // Only advisors and editors can see everyone's page requests. Students only get their own.
      const reviewer = isAdv || !!roster.find((r) => r.name === user.name)?.editor;
      const myTeam = meta.teams.find((t) => t.members.includes(user.name)) || null;
      // Students see only their own requests and their team's. Advisors and editors see everything.
      const clean = (p) => reviewer ? p : { ...p, requests: (p.requests || []).filter((r) => r.name === user.name || (myTeam && r.team === myTeam.id)), requestCount: (p.requests || []).filter(isActive).length, grants: undefined };
      // Join codes are only shown to the team's own members and to the advisor.
      const teamsFor = (list) => list.filter((t) => reviewer || t.members.includes(user.name))
        .map((t) => ({ id: t.id, members: t.members, ...(isAdv || t.members.includes(user.name) ? { code: t.code } : {}) }));

      if (path === "state" && request.method === "GET") {
        const v = url.searchParams.get("v");
        if (v && Number(v) === meta.version) return json({ unchanged: true, version: meta.version });
        const rows = await rawPages(env);
        // Pages with no requests can be passed straight through, which keeps the work per request small.
        const body = reviewer ? rows.join(",") : rows.map((s) => s.includes('"requests":[]') && !s.includes('"grants":[{') ? s : JSON.stringify(clean(JSON.parse(s)))).join(",");
        return json(`{"settings":${meta.raw.settings},"roster":${meta.raw.roster},"pages":[${body}],"me":${JSON.stringify(user)},"teams":${JSON.stringify(teamsFor(meta.teams))},"version":${meta.version}}`);
      }
      if (request.method !== "POST") return fail("Not found", 404);
      const b = await request.json();

      // ----- checklist -----
      if (path === "check") {
        const page = await getPage(env, b.page);
        if (!page) return fail("No such page", 404);
        if (!isAdv && !page.assignees.includes(user.name)) return fail("Only students assigned to this page can check boxes.", 403);
        if (!taskList(settings.templates[page.template]).some((t) => t.key === b.key)) return fail("Unknown task");
        // Change just this one box inside the stored page, so two students checking at once never overwrite each other.
        const sql = b.value
          ? "UPDATE pages SET data = json_set(data, '$.checks.\"' || ? || '\"', json('true')) WHERE num = ?"
          : "UPDATE pages SET data = json_remove(data, '$.checks.\"' || ? || '\"') WHERE num = ?";
        await write(env, [env.DB.prepare(sql).bind(b.key, Number(b.page))]);
        if (b.value) page.checks[b.key] = true; else delete page.checks[b.key];
        return json({ page: clean(page) });
      }

      // ----- proofing -----
      if (path === "proof") {
        const page = await getPage(env, b.page);
        if (!page) return fail("No such page", 404);
        const step = b.step;
        if (!STEPS.includes(step)) return fail("Unknown proof step");
        const rec = page.proof[step] || (page.proof[step] = {});
        const mate = await mateOf(env, page);
        const st = stage(page, settings.templates, mate ? [mate] : []);
        const isAssignee = page.assignees.includes(user.name);
        const isProofer = rec.proofer === user.name;
        const me = roster.find((r) => r.name === user.name);
        switch (b.action) {
          case "claim": {
            if (isAdv) return fail("Advisors can reset or approve, but proofing is for students.");
            if (st !== step) return fail("This page isn't in that proof step right now.");
            if (rec.proofer) return fail(`Already being proofed by ${rec.proofer}.`);
            if (isAssignee) return fail("You can't proof a page you're assigned to.");
            const earlier = STEPS.slice(0, STEPS.indexOf(step)).map((s) => page.proof[s]?.proofer);
            // Editors may proof at any step, even a page they already proofed earlier. Other students need a different person each step.
            if (!me?.editor && earlier.includes(user.name)) return fail("Choose a different proofer than the earlier steps.");
            if (step === "editor" && !me?.editor) return fail("Only editors can do the Editor Proof.");
            page.proof[step] = { proofer: user.name, notes: "", fixed: false, at: Date.now() };
            break;
          }
          case "release":
            if (!(isProofer || isAdv) || rec.fixed) return fail("You can't release this page.");
            page.proof[step] = {};
            break;
          case "notes":
            if (!(isProofer || isAdv) || rec.fixed) return fail("Only the proofer can edit notes.");
            rec.notes = String(b.notes || "").slice(0, 2000);
            break;
          case "nopass":
            if (!(isProofer || isAdv) || rec.fixed || !rec.proofer) return fail("Not allowed.");
            rec.fixed = true; rec.noEdits = true; rec.fixedAt = Date.now();
            break;
          case "fixed":
            if (!(isAssignee || isAdv)) return fail("Only the students assigned to this page can mark edits made.", 403);
            if (!rec.proofer) return fail("Nobody has claimed this proof yet.");
            rec.fixed = true; rec.fixedBy = user.name; rec.fixedAt = Date.now();
            break;
          case "reset":
            if (!isAdv) return fail("Advisor only.", 403);
            for (const s of STEPS.slice(STEPS.indexOf(step))) page.proof[s] = {};
            page.final = {};
            break;
          default: return fail("Unknown action");
        }
        // A spread is proofed as one item, so the partner page gets the same proof record.
        const saved = [page];
        if (mate) { mate.proof = JSON.parse(JSON.stringify(page.proof)); mate.final = JSON.parse(JSON.stringify(page.final || {})); saved.push(mate); }
        await write(env, pageStmts(env, saved));
        return json({ page: clean(page), pages: saved.map(clean) });
      }

      // ----- page requests: each student (and each team) gets 3 ranked choices per deadline -----
      if (path === "request") {
        if (isAdv) return fail("Page requests are for students.");
        let page = await getPage(env, b.page);
        if (!page) return fail("No such page", 404);
        page = await leadOf(env, page);   // a spread is requested as one item, on its lower page
        const asTeam = b.as === "team";
        if (asTeam && !myTeam) return fail("You aren't on a team yet.");
        const mkey = asTeam ? "t:" + myTeam.id : "s:" + user.name;
        const reqs = page.requests || [];
        const mine = reqs.find((r) => rkey(r) === mkey);
        const grp = groupOf(page);
        const holder = (all, rank) => all.find((p) => p.num !== page.num && groupOf(p) === grp && (p.requests || []).some((r) => rkey(r) === mkey && isActive(r) && r.rank === rank));
        const rank = Number(b.rank);
        if (b.action === "remove") {
          if (!mine) return fail("You haven't requested this page.");
          page.requests = reqs.filter((r) => rkey(r) !== mkey);
        } else if (b.action === "add" || b.action === "rank") {
          if (!Number.isInteger(rank) || rank < 1 || rank > CHOICES) return fail("Pick your 1st, 2nd, or 3rd choice.");
          if (b.action === "add") {
            if (settings.requestsOpen === false) return fail("Page requests are closed right now.");
            if (mine) return fail("You already requested this page.");
            const members = asTeam ? myTeam.members : [user.name];
            if (asTeam && members.length < 2) return fail("Add at least one teammate before your team requests pages.");
            if (members.some((m) => page.assignees.includes(m))) return fail(asTeam ? "Someone on your team is already assigned to this page." : "You're already assigned to this page.");
            if (page.assignees.length + members.length > MAX_TEAM) return fail(asTeam ? "This page doesn't have room for your whole team." : `This page already has ${MAX_TEAM} students.`);
            const taken = holder(await loadPages(env), rank);
            if (taken) return fail(`Your ${["", "1st", "2nd", "3rd"][rank]} choice is already page ${taken.num}. Withdraw it first or pick another choice.`);
            reqs.push({ ...(asTeam ? { team: myTeam.id } : { name: user.name }), rank, at: Date.now(), status: "pending" });
            page.requests = reqs;
          } else {
            if (!mine) return fail("You haven't requested this page.");
            if (!isActive(mine)) return fail("That request was already reviewed.");
            if (mine.rank === rank) return json({ page: clean(page) });
            const other = holder(await loadPages(env), rank);
            const changed = [page];
            if (other) {
              // Choosing a rank you already used on another page swaps the two.
              if (!mine.rank) return fail(`Your ${["", "1st", "2nd", "3rd"][rank]} choice is already page ${other.num}. Withdraw it first or pick another choice.`);
              other.requests.find((r) => rkey(r) === mkey && isActive(r) && r.rank === rank).rank = mine.rank;
              changed.push(other);
            }
            mine.rank = rank;
            await write(env, pageStmts(env, changed));
            return json({ page: clean(page), pages: changed.map(clean) });
          }
        } else return fail("Unknown action");
        await savePage(env, page);
        return json({ page: clean(page) });
      }

      if (path === "grant") {
        if (!reviewer) return fail("Only advisors and editors can assign requested pages.", 403);
        let page = await getPage(env, b.page);
        if (!page) return fail("No such page", 404);
        page = await leadOf(env, page);
        const team = b.team ? meta.teams.find((t) => t.id === b.team) : null;
        const rec = (page.requests || []).find((r) => (b.team ? r.team === b.team : !r.team && r.name === b.student));
        if (!rec) return fail("That student or team hasn't requested this page.");
        if (b.team && !team) return fail("That team no longer exists.");
        const members = team ? team.members : [b.student];
        if (!isAdv && members.includes(user.name)) return fail("Ask the advisor or another editor to review requests from you or your team.", 403);
        if (b.action === "assign") {
          const add = members.filter((m) => !page.assignees.includes(m));
          if (page.assignees.length + add.length > MAX_TEAM)
            return fail(team ? `This page only has room for ${MAX_TEAM - page.assignees.length} more student(s), and this team has ${add.length}.` : `This page already has ${MAX_TEAM} students.`);
          page.assignees.push(...add);
          if (rec.rank) (page.grants ||= []).push({ key: rkey(rec), names: add, rank: rec.rank, at: Date.now() });   // remembers which choice they got
          page.requests = page.requests.filter((r) => !(team && r.team === team.id) && !(r.name && members.includes(r.name)));
        } else if (b.action === "decline") {
          rec.status = "declined";
        } else return fail("Unknown action");
        const saved = [page], gmate = await mateOf(env, page);
        if (gmate) { gmate.assignees = [...page.assignees]; saved.push(gmate); }   // assigning a spread assigns both pages
        await write(env, pageStmts(env, saved));
        return json({ page, pages: saved });
      }

      // ----- teams: students create a team, share its code, and teammates join with it -----
      if (path === "team") {
        const teams = meta.teams;
        // Removes the requests of teams that no longer exist. Returns the pages that changed.
        const purge = async (ids) => {
          const gone = new Set(ids), changed = [];
          for (const p of await loadPages(env)) {
            const rq = (p.requests || []).filter((r) => !(r.team && gone.has(r.team)));
            if (rq.length !== (p.requests || []).length) { p.requests = rq; changed.push(p); }
          }
          return changed;
        };
        if (b.action === "disband") {
          if (!isAdv) return fail("Advisor only.", 403);
          if (!teams.some((t) => t.id === b.team)) return fail("That team no longer exists.");
          const next = teams.filter((t) => t.id !== b.team);
          await write(env, [metaStmt(env, "teams", next), ...pageStmts(env, await purge([b.team]))]);
          return json({ teams: teamsFor(next), pages: await loadPages(env) });
        }
        if (isAdv) return fail("Teams are for students.");
        if (b.action === "create") {
          if (myTeam) return fail("You're already on a team. Leave it first.");
          const t = { id: "t" + rand(8).toLowerCase(), code: rand(6), members: [user.name] };
          while (teams.some((x) => x.code === t.code)) t.code = rand(6);
          const next = [...teams, t];
          await write(env, [metaStmt(env, "teams", next)]);
          return json({ teams: teamsFor(next) });
        }
        if (b.action === "join") {
          if (myTeam) return fail("You're already on a team. Leave it first.");
          const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
          const t = teams.find((x) => x.code === code);
          if (!t) return fail("That code doesn't match a team. Check it and try again.");
          if (t.members.length >= MAX_TEAM) return fail(`That team is full (${MAX_TEAM} students).`);
          const next = teams.map((x) => (x.id === t.id ? { ...x, members: [...x.members, user.name] } : x));
          await write(env, [metaStmt(env, "teams", next)]);
          return json({ teams: teamsFor(next) });
        }
        if (b.action === "leave") {
          if (!myTeam) return fail("You aren't on a team.");
          const members = myTeam.members.filter((m) => m !== user.name);
          const empty = members.length === 0;
          const next = empty ? teams.filter((x) => x.id !== myTeam.id) : teams.map((x) => (x.id === myTeam.id ? { ...x, members } : x));
          const changed = empty ? await purge([myTeam.id]) : [];
          await write(env, [metaStmt(env, "teams", next), ...pageStmts(env, changed)]);
          return json({ teams: teamsFor(next), ...(empty ? { pages: (await loadPages(env)).map(clean) } : {}) });
        }
        return fail("Unknown action");
      }

      if (path === "final") {
        if (!isAdv) return fail("Advisor only.", 403);
        const page = await getPage(env, b.page);
        if (!page) return fail("No such page", 404);
        const fmate = await mateOf(env, page);
        if (b.approve) {
          if (stage(page, settings.templates, fmate ? [fmate] : []) !== "final") return fail("Page hasn't finished all proofs yet.");
          page.final = { approved: true, at: Date.now() };
        } else page.final = {};
        const fsaved = [page];
        if (fmate) { fmate.final = { ...page.final }; fsaved.push(fmate); }
        await write(env, pageStmts(env, fsaved));
        return json({ page, pages: fsaved });
      }

      // ----- reset: advisors and editors can clear every request and/or every assignment -----
      if (path === "reset") {
        if (!reviewer) return fail("Only advisors and editors can reset.", 403);
        const what = b.what;
        if (!["requests", "assignments", "both"].includes(what)) return fail("Choose what to reset.");
        const all = await loadPages(env), changed = [];
        for (const p of all) {
          let dirty = false;
          if (what !== "assignments" && (p.requests || []).length) { p.requests = []; dirty = true; }
          if (what !== "requests" && (p.assignees.length || (p.grants || []).length)) { p.assignees = []; p.grants = []; dirty = true; }
          if (dirty) changed.push(p);
        }
        if (changed.length) await write(env, pageStmts(env, changed));
        return json({ pages: all, changed: changed.length });
      }

      // ----- everything below is advisor only -----
      if (!isAdv) return fail("Advisor only.", 403);

      if (path === "assign") {
        const { pages, mode, students = [] } = b;
        const valid = new Set(roster.map((r) => r.name));
        if (students.some((s) => !valid.has(s))) return fail("Unknown student in list.");
        const all = await loadPages(env);
        const byNum = new Map(all.map((p) => [p.num, p]));
        const results = [], changed = [];
        // Assigning one page of a spread assigns both.
        const targets = [...new Set((pages || []).flatMap((n) => { const pg = byNum.get(Number(n)); return pg?.spread ? [Number(n), pg.spread] : [Number(n)]; }))];
        for (const n of targets) {
          const page = byNum.get(Number(n));
          if (!page) continue;
          let list = page.assignees || [];
          if (mode === "add") list = [...new Set([...list, ...students])];
          else if (mode === "remove") list = list.filter((s) => !students.includes(s));
          else if (mode === "replace") list = [...new Set(students)];
          else if (mode === "clear") list = [];
          else return fail("Unknown mode");
          if (list.length > MAX_ON_PAGE) { results.push({ page: n, error: `Max ${MAX_ON_PAGE} students per page` }); continue; }
          page.assignees = list;
          pruneGrants(page);
          page.requests = (page.requests || []).filter((r) => {
            if (!r.team) return !list.includes(r.name);
            const t = meta.teams.find((x) => x.id === r.team);
            return !!t && !t.members.every((m) => list.includes(m));
          });
          changed.push(page);
          results.push({ page: n, ok: true });
        }
        if (changed.length) await write(env, pageStmts(env, changed));
        return json({ results, pages: all });
      }

      if (path === "setdeadline") {
        const id = b.deadline === null || b.deadline === "" ? null : Number(b.deadline);
        if (id !== null && !settings.deadlineSets.some((s) => s.id === id)) return fail("Unknown deadline.");
        const all = await loadPages(env);
        const want = new Set((b.pages || []).map(Number));
        all.forEach((p) => { if (want.has(p.num) && p.spread) want.add(p.spread); });   // a spread shares one deadline
        const changed = all.filter((p) => want.has(p.num));
        changed.forEach((p) => { p.deadline = id; });
        if (changed.length) await write(env, pageStmts(env, changed));
        return json({ pages: all });
      }

      if (path === "admin") {
        switch (b.action) {
          case "saveDeadlines":
            settings.deadlineSets = (b.deadlineSets || []).slice(0, 3).map((s, i) => ({ id: i + 1, name: String(s.name || `Deadline ${i + 1}`).slice(0, 40), dates: pickDates(s.dates) }));
            await write(env, [metaStmt(env, "settings", settings)]); break;
          case "setRequestOptions":
            settings.requestsOpen = !!b.open;
            await write(env, [metaStmt(env, "settings", settings)]); break;
          case "setSpotlight":
            settings.spotlight = !!b.value;
            await write(env, [metaStmt(env, "settings", settings)]); break;
          case "saveRoster": {
            const next = (b.roster || []).map((r) => ({ name: String(r.name).trim(), editor: !!r.editor })).filter((r) => r.name);
            const keep = new Set(next.map((r) => r.name));
            const removed = roster.filter((r) => !keep.has(r.name));
            const stmts = [metaStmt(env, "roster", next)];
            if (removed.length) {
              const changed = [];
              const teams2 = meta.teams.map((t) => ({ ...t, members: t.members.filter((m) => keep.has(m)) }));
              const gone = new Set(teams2.filter((t) => !t.members.length).map((t) => t.id));
              stmts.push(metaStmt(env, "teams", teams2.filter((t) => t.members.length)));
              for (const p of await loadPages(env)) {
                const a = p.assignees.filter((s) => keep.has(s));
                const rq = (p.requests || []).filter((r) => (r.team ? !gone.has(r.team) : keep.has(r.name)));
                if (a.length !== p.assignees.length || rq.length !== (p.requests || []).length) { p.assignees = a; p.requests = rq; pruneGrants(p); changed.push(p); }
              }
              if (changed.length) stmts.push(...pageStmts(env, changed));
            }
            await write(env, stmts); break;
          }
          case "addPage": {
            const num = parseInt(b.num, 10);
            if (!num || (await getPage(env, num))) return fail("That page number already exists.");
            await savePage(env, newPage({ num, content: String(b.content || "New page"), template: b.template })); break;
          }
          case "updatePage": {
            const page = await getPage(env, b.num);
            if (!page) return fail("No such page", 404);
            if (b.content !== undefined) page.content = String(b.content);
            if (b.template && settings.templates[b.template]) page.template = b.template;
            await savePage(env, page); break;
          }
          case "deletePage": {
            const gone = await getPage(env, b.num);
            const stmts = [env.DB.prepare("DELETE FROM pages WHERE num = ?").bind(Number(b.num))];
            const left = gone?.spread ? await getPage(env, gone.spread) : null;
            if (left) { left.spread = null; stmts.push(...pageStmts(env, [left])); }
            await write(env, stmts); break;
          }
          case "makeSpread": {
            const x = await getPage(env, b.a), y = await getPage(env, b.b);
            if (!x || !y) return fail("Both page numbers must exist.");
            if (x.num === y.num) return fail("Pick two different pages.");
            if (x.spread || y.spread) return fail(`Page ${x.spread ? x.num : y.num} is already part of a spread. Unmake that spread first.`);
            const [lead, mate] = x.num < y.num ? [x, y] : [y, x];
            const started = (p) => STEPS.some((s) => Object.keys(p.proof?.[s] || {}).length) || p.final?.approved;
            if (started(lead) || started(mate)) return fail(`Page ${started(lead) ? lead.num : mate.num} already has proofing started. Reset its proofs before joining it to a spread.`);
            const crew = [...new Set([...lead.assignees, ...mate.assignees])];
            if (crew.length > MAX_ON_PAGE) return fail(`Together these pages have more than ${MAX_ON_PAGE} students. Remove some students first.`);
            const dl = lead.deadline ?? mate.deadline ?? null;
            lead.spread = mate.num; mate.spread = lead.num;
            lead.assignees = [...crew]; mate.assignees = [...crew];
            lead.deadline = dl; mate.deadline = dl;
            mate.requests = [];                                   // requests are made on the lead page only
            lead.grants = [...(lead.grants || []), ...(mate.grants || [])]; mate.grants = []; pruneGrants(lead);
            lead.requests = (lead.requests || []).filter((r) => !r.name || !crew.includes(r.name));
            await write(env, pageStmts(env, [lead, mate])); break;
          }
          case "unmakeSpread": {
            const x = await getPage(env, b.page);
            if (!x || !x.spread) return fail("That page isn't part of a spread.");
            const y = await getPage(env, x.spread);
            x.spread = null; if (y) y.spread = null;
            await write(env, pageStmts(env, y ? [x, y] : [x])); break;
          }
          case "import": {
            // Accepts the data copied from the old Netlify site (its /api/state response).
            const d = b.data || {}, st = d.settings || {};
            const roster2 = (d.roster || []).map((r) => ({ name: String(r.name).trim(), editor: !!r.editor })).filter((r) => r.name);
            const pages2 = (d.pages || []).filter((p) => p && p.num).map((p) => ({
              ...newPage({ num: Number(p.num), content: String(p.content ?? ""), template: p.template }),
              deadline: p.deadline ?? null, assignees: p.assignees || [], checks: p.checks || {}, final: p.final || {},
              proof: { first: p.proof?.first || {}, second: p.proof?.second || {}, editor: p.proof?.editor || {} },
              requests: (p.requests || []).map((r) => ({ name: r.name, at: r.at || Date.now(), status: r.status || "pending" })),
            }));
            if (!roster2.length || !pages2.length) return fail("That doesn't look like data copied from the old site.");
            const settings2 = {
              deadlineSets: st.deadlineSets || defaultSets(st.deadlines), spotlight: st.spotlight !== false,
              requestsOpen: st.requestsOpen !== false, requestLimit: st.requestLimit ?? 5, templates: st.templates || SEED.templates,
            };
            await write(env, [metaStmt(env, "settings", settings2), metaStmt(env, "roster", roster2), ...pageStmts(env, pages2)]); break;
          }
          default: return fail("Unknown action");
        }
        const fresh = await readMeta(env);
        return json({ settings: fresh.settings, roster: fresh.roster, pages: await loadPages(env) });
      }

      return fail("Not found", 404);
    } catch (err) {
      console.error(err);
      return fail("Server error: " + (err.message || err), 500);
    }
  },
};
