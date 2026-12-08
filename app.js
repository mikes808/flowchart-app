// App shell: sign-in, list of flowcharts, sharing and autosave. The editor itself lives in editor.js.
(function () {
  const cfg = window.FLOWCHART_CONFIG || {};
  const $ = id => document.getElementById(id);
  const VIEWS = ["view-setup", "view-auth", "view-list", "view-editor"];
  function show(v) { VIEWS.forEach(x => { $(x).hidden = x !== v; }); window.scrollTo(0, 0); }
  // Build DOM safely: titles and emails come from other people, so never use innerHTML for them.
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      if (k === "class") el.className = attrs[k];
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) el.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    }
    kids.flat().forEach(c => { if (c != null && c !== false) el.append(c); });
    return el;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---------- Setup check ----------
  const lib = window.supabase;
  if (!cfg.supabaseUrl || !cfg.supabaseKey || !lib || !lib.createClient) {
    if (cfg.supabaseUrl && cfg.supabaseKey) $("setupMsg").textContent = "The sign-in library didn't load. Check that vendor/supabase.js is in the repository, then reload.";
    show("view-setup");
    return;
  }
  let sb;
  try { sb = lib.createClient(cfg.supabaseUrl.trim(), cfg.supabaseKey.trim()); }
  catch (e) {
    $("setupMsg").textContent = "The values in config.js don't look right (" + e.message + "). Check the Project URL and key.";
    show("view-setup");
    return;
  }

  let user = null;       // { id, email }
  let current = null;    // open chart: { id, version, role }
  let recovering = false;

  // ---------- Confirm dialog ----------
  let confirmResolve = null;
  function confirmBox(text, yes) {
    $("confirmText").textContent = text; $("confirmYes").textContent = yes || "OK";
    $("confirmDlg").classList.add("open"); $("confirmNo").focus();
    return new Promise(r => { confirmResolve = r; });
  }
  function closeConfirm(v) { $("confirmDlg").classList.remove("open"); if (confirmResolve) { confirmResolve(v); confirmResolve = null; } }
  $("confirmYes").addEventListener("click", () => closeConfirm(true));
  $("confirmNo").addEventListener("click", () => closeConfirm(false));
  document.addEventListener("keydown", e => { if (e.key === "Escape") { closeConfirm(false); $("shareDlg").classList.remove("open"); $("histDlg").classList.remove("open"); $("newDlg").classList.remove("open"); $("saveTplDlg").classList.remove("open"); } });

  // ---------- Sign in / sign up / reset ----------
  let authMode = "signin"; // signin | signup | forgot | newpass
  function setAuthMode(m, msg, ok) {
    authMode = m;
    $("authTitle").textContent = { signin: "Sign in", signup: "Create an account", forgot: "Reset your password", newpass: "Choose a new password" }[m];
    $("authSubmit").textContent = { signin: "Sign in", signup: "Create account", forgot: "Email me a reset link", newpass: "Save new password" }[m];
    $("emailWrap").hidden = m === "newpass";
    $("passWrap").hidden = m === "forgot";
    $("passLabel").textContent = m === "signin" ? "Password" : m === "newpass" ? "New password (at least 6 characters)" : "Password (at least 6 characters)";
    $("authPass").autocomplete = m === "signin" ? "current-password" : "new-password";
    $("authSwitch").textContent = m === "signin" ? "Create an account" : "Back to sign in";
    $("authSwitch").hidden = m === "newpass";
    $("authForgot").hidden = m !== "signin";
    authMsg(msg || "", ok);
  }
  function authMsg(t, ok) { const m = $("authMsg"); m.textContent = t; m.className = "msg " + (ok ? "ok" : "err"); }
  $("authSwitch").addEventListener("click", () => setAuthMode(authMode === "signin" ? "signup" : "signin"));
  $("authForgot").addEventListener("click", () => setAuthMode("forgot"));
  const here = () => location.origin + location.pathname;
  $("authForm").addEventListener("submit", async e => {
    e.preventDefault();
    const email = $("authEmail").value.trim(), pass = $("authPass").value;
    if (authMode !== "newpass" && !/^\S+@\S+\.\S+$/.test(email)) return authMsg("Enter your email address.");
    if (authMode !== "forgot" && pass.length < 6) return authMsg("Use a password of at least 6 characters.");
    const btn = $("authSubmit"); btn.disabled = true; authMsg("");
    try {
      if (authMode === "signin") {
        const { error } = await sb.auth.signInWithPassword({ email, password: pass });
        if (error) authMsg(/confirm/i.test(error.message) ? "Confirm your email first: open the link we emailed you, then sign in." : /invalid/i.test(error.message) ? "That email and password don't match. Try again or reset your password." : error.message);
      } else if (authMode === "signup") {
        const { data, error } = await sb.auth.signUp({ email, password: pass, options: { emailRedirectTo: here() } });
        if (error) authMsg(error.message);
        else if (!data.session) setAuthMode("signin", "Check your email for a confirmation link, then sign in here.", true);
      } else if (authMode === "forgot") {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: here() });
        if (error) authMsg(error.message); else setAuthMode("signin", "If that address has an account, a reset link is on its way.", true);
      } else {
        const { error } = await sb.auth.updateUser({ password: pass });
        if (error) authMsg(error.message);
        else { recovering = false; $("authPass").value = ""; setAuthMode("signin"); route(); }
      }
    } catch (err) { console.error(err); authMsg("Couldn't reach the server. Check your connection and try again."); }
    btn.disabled = false;
  });
  $("signOut").addEventListener("click", async () => { await sb.auth.signOut(); });

  sb.auth.onAuthStateChange((event, session) => {
    // Never call Supabase from inside this callback; defer instead.
    setTimeout(() => {
      if (event === "PASSWORD_RECOVERY") { recovering = true; setAuthMode("newpass"); show("view-auth"); return; }
      const u = session && session.user ? { id: session.user.id, email: (session.user.email || "").toLowerCase() } : null;
      const changed = (u && u.id) !== (user && user.id);
      user = u;
      if (changed || event === "INITIAL_SESSION") route();
    }, 0);
  });

  // ---------- Routing ----------
  const chartIdFromHash = () => { const m = /^#\/c\/([0-9a-fA-F-]{36})$/.exec(location.hash); return m ? m[1] : null; };
  let routing = Promise.resolve();
  function route() { routing = routing.then(doRoute, doRoute); return routing; }
  async function doRoute() {
    await leaveEditor();
    if (recovering) return;
    if (!user) { $("authPass").value = ""; if (authMode === "newpass") setAuthMode("signin"); show("view-auth"); return; }
    const id = chartIdFromHash();
    if (id) await openChart(id); else await showList();
  }
  window.addEventListener("hashchange", route);
  function go(hash) { if (location.hash === hash || (!hash && !location.hash)) route(); else location.hash = hash; }

  // ---------- List ----------
  function ago(iso) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " hr ago";
    if (s < 86400 * 14) return Math.floor(s / 86400) + " days ago";
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  function listMsg(t, err) { const m = $("listMsg"); m.textContent = t || ""; m.className = "msg " + (err ? "err" : "ok"); }

  async function showList() {
    show("view-list");
    document.title = "Flowcharts";
    $("whoEmail").textContent = user.email;
    const mine = $("myCharts"), shared = $("sharedCharts");
    if (!mine.children.length) mine.replaceChildren(h("div", { class: "empty" }, "Loading…"));
    const [cr, sr] = await Promise.all([
      sb.from("charts").select("id,title,owner,owner_email,updated_at").order("updated_at", { ascending: false }),
      sb.from("chart_shares").select("chart_id,email,role")
    ]);
    if (cr.error || sr.error) {
      const e = cr.error || sr.error;
      const missing = /does not exist|schema cache|PGRST205|42P01/i.test((e.code || "") + " " + (e.message || ""));
      mine.replaceChildren(h("div", { class: "empty" }, missing
        ? "The database tables aren't set up yet. Run supabase/schema.sql in your Supabase project's SQL Editor, then reload."
        : "Couldn't load your flowcharts (" + e.message + "). Reload to try again."));
      shared.replaceChildren(); $("sharedHead").hidden = true;
      return;
    }
    const shares = sr.data || [];
    const myRows = cr.data.filter(c => c.owner === user.id), theirRows = cr.data.filter(c => c.owner !== user.id);
    mine.replaceChildren(...(myRows.length ? myRows.map(c => {
      const n = shares.filter(s => s.chart_id === c.id).length;
      return chartRow(c, "Edited " + ago(c.updated_at) + (n ? " · Shared with " + n + (n === 1 ? " person" : " people") : ""), [
        h("button", { class: "btn small", type: "button", onclick: () => duplicate(c) }, "Duplicate"),
        h("button", { class: "btn small danger", type: "button", onclick: () => removeChart(c) }, "Delete")
      ]);
    }) : [h("div", { class: "empty" }, "You don't have any flowcharts yet. Start one with the buttons above.")]));
    $("sharedHead").hidden = !theirRows.length;
    renderTemplates();
    shared.replaceChildren(...theirRows.map(c => {
      const sh = shares.find(s => s.chart_id === c.id && s.email === user.email);
      const canEdit = sh && sh.role === "editor";
      return chartRow(c, "From " + (c.owner_email || "someone") + " · Edited " + ago(c.updated_at), [
        h("span", { class: "pill" + (canEdit ? " edit" : "") }, canEdit ? "Can edit" : "View only"),
        h("button", { class: "btn small", type: "button", onclick: () => duplicate(c) }, "Make my own copy"),
        h("button", { class: "btn small danger", type: "button", onclick: () => leaveShare(c) }, "Remove from my list")
      ]);
    }));
  }
  function chartRow(c, meta, acts) {
    return h("div", { class: "chartrow" },
      h("div", { class: "info" },
        h("a", { class: "t", href: "#/c/" + c.id }, c.title || "Untitled flowchart"),
        h("span", { class: "meta" }, meta)),
      h("div", { class: "acts" }, acts));
  }

  async function createChart(data) {
    listMsg("Creating…");
    const { data: row, error } = await sb.from("charts").insert({ title: data.title, data }).select("id").single();
    if (error) { listMsg("Couldn't create the flowchart: " + error.message, true); return; }
    listMsg("");
    go("#/c/" + row.id);
  }
  // ---------- Templates ----------
  let tplCache = [];
  const shortDate = iso => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const tplMissing = e => /does not exist|schema cache|PGRST205|42P01/i.test((e.code || "") + " " + (e.message || ""));
  async function loadTemplates() {
    const { data, error } = await sb.from("chart_templates").select("id,name,owner,owner_email,shared,updated_at,data").order("name");
    if (error) return { error };
    tplCache = data || [];
    return { data: tplCache };
  }
  async function renderTemplates() {
    const box = $("tplCharts");
    const r = await loadTemplates();
    if (r.error) {
      box.replaceChildren(h("div", { class: "empty" }, tplMissing(r.error)
        ? "Templates aren't set up in the database yet. Run the latest supabase/schema.sql in your Supabase project's SQL Editor, then reload."
        : "Couldn't load templates (" + r.error.message + ")."));
      return;
    }
    if (!tplCache.length) { box.replaceChildren(h("div", { class: "empty" }, "No templates yet.")); return; }
    box.replaceChildren(...tplCache.map(t => {
      const mine = t.owner === user.id;
      const steps = FlowEditor.countSteps((t.data || {}).items);
      const acts = [h("button", { class: "btn small", type: "button", onclick: () => openNew(t.id) }, "Use")];
      if (mine) {
        const sel = h("select", { "aria-label": "Who can use " + t.name },
          h("option", { value: "me", selected: !t.shared }, "Only me"),
          h("option", { value: "all", selected: t.shared }, "Everyone"));
        sel.addEventListener("change", async () => {
          const { error } = await sb.from("chart_templates").update({ shared: sel.value === "all" }).eq("id", t.id);
          listMsg(error ? "Couldn't change who can use it: " + error.message : sel.value === "all" ? `Everyone can now use "${t.name}".` : `Only you can use "${t.name}" now.`, !!error);
          renderTemplates();
        });
        acts.push(sel, h("button", { class: "btn small danger", type: "button", onclick: () => removeTemplate(t) }, "Delete"));
      }
      return h("div", { class: "chartrow" },
        h("div", { class: "info" },
          h("span", { class: "t plain" }, t.name),
          h("span", { class: "meta" }, steps + " steps · " + (mine ? (t.shared ? "Yours, shared with everyone" : "Yours, only you") : "From " + (t.owner_email || "someone")) + " · updated " + shortDate(t.updated_at))),
        h("div", { class: "acts" }, acts));
    }));
  }
  async function removeTemplate(t) {
    if (!await confirmBox(`Delete the template "${t.name}"?` + (t.shared ? " Nobody else will be able to use it." : "") + " Flowcharts already made from it stay as they are.", "Delete")) return;
    const { error } = await sb.from("chart_templates").delete().eq("id", t.id);
    listMsg(error ? "Couldn't delete: " + error.message : "Template deleted.", !!error);
    renderTemplates();
  }

  // New flowchart dialog
  function newMsg(t, err) { const m = $("newMsg"); m.textContent = t || ""; m.className = "msg " + (err ? "err" : "ok"); }
  function todayISO() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
  function pickRow(val, name, meta, checked) {
    return h("label", { class: "pick" },
      h("input", { type: "radio", name: "startFrom", value: val, checked: !!checked }),
      h("span", null, h("span", { class: "pn" }, name), h("span", { class: "pm" }, meta)));
  }
  async function openNew(selectId) {
    newMsg(""); $("newName").value = ""; $("newStart").value = todayISO();
    $("newDlg").classList.add("open"); $("newName").focus();
    const pick = $("newPick");
    const render = () => {
      const mine = tplCache.filter(t => t.owner === user.id), theirs = tplCache.filter(t => t.owner !== user.id);
      const kids = [pickRow("blank", "Blank flowchart", "Start, one step and Finish, ready to fill in", !selectId)];
      if (mine.length) kids.push(h("p", { class: "pickhead" }, "Your templates"), ...mine.map(t => pickRow("tpl:" + t.id, t.name, FlowEditor.countSteps((t.data || {}).items) + " steps" + (t.shared ? " · shared with everyone" : ""), t.id === selectId)));
      if (theirs.length) kids.push(h("p", { class: "pickhead" }, "Shared by other project managers"), ...theirs.map(t => pickRow("tpl:" + t.id, t.name, FlowEditor.countSteps((t.data || {}).items) + " steps · from " + (t.owner_email || "someone"), t.id === selectId)));
      kids.push(pickRow("example", "Example: New Customer Onboarding", "A sample onboarding flow with a Yes/No split", false));
      pick.replaceChildren(...kids);
    };
    render();
    if (!selectId) { const r = await loadTemplates(); if (!r.error) render(); }
  }
  $("newChart").addEventListener("click", () => openNew());
  $("newCancel").addEventListener("click", () => $("newDlg").classList.remove("open"));
  $("newCreate").addEventListener("click", async () => {
    const v = ($("newPick").querySelector("input:checked") || {}).value || "blank";
    let base, fallbackName = "";
    if (v === "example") base = FlowEditor.example();
    else if (v.indexOf("tpl:") === 0) {
      const t = tplCache.find(x => x.id === v.slice(4));
      if (!t) return newMsg("That template isn't available any more.", true);
      base = t.data; fallbackName = t.name;
    } else base = FlowEditor.blank();
    const data = FlowEditor.fromTemplate(base, $("newName").value || fallbackName, $("newStart").value);
    $("newCreate").disabled = true;
    const { data: row, error } = await sb.from("charts").insert({ title: data.title, data }).select("id").single();
    $("newCreate").disabled = false;
    if (error) return newMsg("Couldn't create the flowchart: " + error.message, true);
    $("newDlg").classList.remove("open");
    go("#/c/" + row.id);
  });

  // Save as template (from the editor)
  function saveTplMsg(t, err) { const m = $("saveTplMsg"); m.textContent = t || ""; m.className = "msg " + (err ? "err" : "ok"); }
  $("saveTplBtn").addEventListener("click", () => {
    saveTplMsg(""); $("tplName").value = (FlowEditor.getData().title || "").trim() || "Untitled template"; $("tplShared").checked = false;
    $("saveTplDlg").classList.add("open"); $("tplName").focus();
  });
  $("saveTplCancel").addEventListener("click", () => $("saveTplDlg").classList.remove("open"));
  $("saveTplGo").addEventListener("click", async () => {
    const name = $("tplName").value.trim().slice(0, 120) || "Untitled template", shared = $("tplShared").checked, data = FlowEditor.toTemplate();
    $("saveTplGo").disabled = true;
    // Saving under a name you already use updates that template.
    const ex = await sb.from("chart_templates").select("id").eq("owner", user.id).eq("name", name).maybeSingle();
    let res;
    if (ex.error && tplMissing(ex.error)) res = ex;
    else if (ex.data) res = await sb.from("chart_templates").update({ data, shared }).eq("id", ex.data.id);
    else res = await sb.from("chart_templates").insert({ name, data, shared });
    $("saveTplGo").disabled = false;
    if (res.error) return saveTplMsg(tplMissing(res.error) ? "Templates aren't set up in the database yet. Run the latest supabase/schema.sql in Supabase." : "Couldn't save the template: " + res.error.message, true);
    $("saveTplDlg").classList.remove("open");
    FlowEditor.toast((ex.data ? `Updated the template "${name}"` : `Saved the template "${name}"`) + (shared ? " for everyone." : "."));
  });

  async function duplicate(c) {
    listMsg("Copying…");
    const { data: full, error } = await sb.from("charts").select("title,data").eq("id", c.id).single();
    if (error) { listMsg("Couldn't copy: " + error.message, true); return; }
    const title = (full.title || "Untitled flowchart") + " (copy)";
    const data = Object.assign({}, full.data, { title });
    const ins = await sb.from("charts").insert({ title, data }).select("id").single();
    if (ins.error) { listMsg("Couldn't copy: " + ins.error.message, true); return; }
    listMsg("Copied."); showList();
  }
  async function removeChart(c) {
    if (!await confirmBox(`Delete "${c.title || "Untitled flowchart"}" for good? Anyone it's shared with loses it too.`, "Delete")) return;
    const { error } = await sb.from("charts").delete().eq("id", c.id);
    if (error) listMsg("Couldn't delete: " + error.message, true); else listMsg("Deleted.");
    showList();
  }
  async function leaveShare(c) {
    if (!await confirmBox(`Remove "${c.title || "Untitled flowchart"}" from your list? The owner would need to share it with you again.`, "Remove")) return;
    const { error } = await sb.from("chart_shares").delete().eq("chart_id", c.id).eq("email", user.email);
    if (error) listMsg("Couldn't remove: " + error.message, true); else listMsg("Removed.");
    showList();
  }

  // ---------- Editor: open, autosave, conflicts ----------
  let saveTimer = null, saving = false, dirty = false, conflict = false;
  function setStatus(t, err) { const s = $("saveStatus"); s.textContent = t || ""; s.classList.toggle("err", !!err); }

  async function openChart(id) {
    const [cr, sr] = await Promise.all([
      sb.from("charts").select("*").eq("id", id).maybeSingle(),
      sb.from("chart_shares").select("role").eq("chart_id", id).eq("email", user.email).maybeSingle()
    ]);
    if (cr.error || !cr.data) {
      await showList();
      listMsg(cr.error ? "Couldn't open that flowchart: " + cr.error.message : "That flowchart doesn't exist or isn't shared with " + user.email + ".", true);
      if (location.hash) history.replaceState(null, "", location.pathname + location.search);
      return;
    }
    const row = cr.data;
    const role = row.owner === user.id ? "owner" : (sr.data && sr.data.role === "editor" ? "editor" : "viewer");
    current = { id: row.id, version: row.version, role };
    dirty = false; conflict = false; $("conflict").hidden = true;
    show("view-editor");
    const data = Object.assign({}, row.data, { title: row.title });
    FlowEditor.load(data, { readOnly: role === "viewer" });
    document.title = (row.title || "Untitled flowchart") + " · Flowcharts";
    $("shareBtn").hidden = role !== "owner";
    $("historyBtn").hidden = role === "viewer";
    $("saveTplBtn").hidden = role === "viewer";
    const pill = $("rolePill");
    pill.hidden = role === "owner";
    pill.textContent = role === "editor" ? "Shared by " + row.owner_email + " · can edit" : "View only · shared by " + row.owner_email;
    pill.className = "pill" + (role === "editor" ? " edit" : "");
    setStatus(role === "viewer" ? "" : "All changes saved");
  }

  FlowEditor.onChange(() => {
    if (!current || current.role === "viewer") return;
    dirty = true;
    if (conflict) return;
    setStatus("Unsaved changes…");
    clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 900);
  });

  async function saveNow() {
    clearTimeout(saveTimer);
    if (!current || !dirty || saving || conflict) return;
    const c = current, data = FlowEditor.getData();
    const title = (data.title || "").trim() || "Untitled flowchart";
    saving = true; dirty = false; setStatus("Saving…");
    let res;
    try {
      // The version check makes sure we never silently overwrite someone else's newer save.
      res = await sb.from("charts").update({ title, data, version: c.version + 1 }).eq("id", c.id).eq("version", c.version).select("version");
    } catch (e) { res = { error: e }; }
    saving = false;
    if (res.error) {
      dirty = true;
      if (current === c) { setStatus("Couldn't save. Trying again…", true); saveTimer = setTimeout(saveNow, 5000); }
      return;
    }
    if (!res.data || !res.data.length) {
      dirty = true; conflict = true;
      if (current === c) { $("conflict").hidden = false; setStatus("Not saved", true); }
      return;
    }
    c.version = res.data[0].version;
    document.title = title + " · Flowcharts";
    if (current !== c) return;
    if (dirty) saveNow(); else setStatus("All changes saved");
  }

  $("conflictReload").addEventListener("click", async () => {
    if (!current) return;
    const id = current.id; current = null; dirty = false; conflict = false;
    await openChart(id);
  });
  $("conflictKeep").addEventListener("click", async () => {
    if (!current) return;
    const c = current;
    const { data, error } = await sb.from("charts").select("version").eq("id", c.id).maybeSingle();
    if (error || !data) { setStatus("You no longer have access to this flowchart.", true); return; }
    c.version = data.version; conflict = false; $("conflict").hidden = true;
    await saveNow();
    if (conflict) setStatus("You may no longer have permission to edit this flowchart.", true);
  });

  async function leaveEditor() {
    if (!current) return;
    clearTimeout(saveTimer);
    while (saving) await sleep(50);
    if (dirty && !conflict) await saveNow();
    current = null; dirty = false; conflict = false;
    $("shareDlg").classList.remove("open"); $("histDlg").classList.remove("open"); $("saveTplDlg").classList.remove("open");
  }
  $("backBtn").addEventListener("click", () => go(""));
  window.addEventListener("beforeunload", e => { if (current && (dirty || saving)) { e.preventDefault(); e.returnValue = ""; } });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveNow(); });

  // ---------- Version history ----------
  // The database keeps the previous version automatically (about every 10 minutes of editing);
  // this is the list, the "save now" button and restore.
  const KIND = { auto: "Saved automatically", manual: "Saved by hand", restore: "Kept before a restore" };
  const whenText = t => new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  function histMsg(t, err) { const m = $("histMsg"); m.textContent = t || ""; m.classList.toggle("err", !!err); }
  const histMissing = e => /does not exist|schema cache|PGRST205|42P01/i.test((e.code || "") + " " + (e.message || ""));
  async function flush() { while (saving) await sleep(50); if (dirty && !conflict) await saveNow(); while (saving) await sleep(50); }
  async function loadHistory() {
    const id = current && current.id; if (!id) return;
    const { data, error } = await sb.from("chart_versions").select("id,title,saved_by,kind,as_of").eq("chart_id", id).order("as_of", { ascending: false }).limit(60);
    if (!current || current.id !== id) return;
    if (error) { histMsg(histMissing(error) ? "Version history isn't set up yet. Run the latest supabase/schema.sql in your Supabase project, then reload." : "Couldn't load versions: " + error.message, true); return; }
    $("histList").replaceChildren(...(data.length ? data.map(v =>
      h("div", { class: "histrow" },
        h("div", { class: "hi" },
          h("span", { class: "hw" }, whenText(v.as_of)),
          h("span", { class: "hm" }, (KIND[v.kind] || "Saved") + (v.saved_by ? " · last edited by " + v.saved_by : "") + " · " + (v.title || "Untitled flowchart"))),
        h("button", { class: "btn small", type: "button", onclick: () => restoreVersion(v) }, "Restore"))
    ) : [h("p", { class: "histnote" }, "No earlier versions yet. They appear here as the flowchart is edited.")]));
  }
  $("historyBtn").addEventListener("click", async () => {
    histMsg(""); $("histList").replaceChildren(); $("histDlg").classList.add("open"); $("histClose").focus();
    await flush(); loadHistory();
  });
  $("histClose").addEventListener("click", () => $("histDlg").classList.remove("open"));
  async function keepCurrent(kind) {
    const data = FlowEditor.getData();
    return sb.from("chart_versions").insert({ chart_id: current.id, title: (data.title || "").trim() || "Untitled flowchart", data, kind });
  }
  $("histSave").addEventListener("click", async () => {
    if (!current) return;
    await flush();
    const { error } = await keepCurrent("manual");
    histMsg(error ? "Couldn't save a version: " + error.message : "Version saved.", !!error);
    if (!error) loadHistory();
  });
  async function restoreVersion(v) {
    if (!current) return;
    if (conflict) return histMsg("Sort out the unsaved-changes notice on the flowchart first, then restore.", true);
    await flush();
    const c = current;
    const { data: full, error } = await sb.from("chart_versions").select("title,data").eq("id", v.id).maybeSingle();
    if (error || !full) return histMsg("Couldn't open that version" + (error ? ": " + error.message : "."), true);
    const kept = await keepCurrent("restore");
    if (kept.error) return histMsg("Couldn't keep the current flowchart as a version, so nothing was restored: " + kept.error.message, true);
    if (current !== c) return;
    FlowEditor.load(Object.assign({}, full.data, { title: full.title }), { readOnly: false });
    dirty = true; await saveNow();
    $("histDlg").classList.remove("open");
    if (conflict) return;
    FlowEditor.toast("Restored the version from " + whenText(v.as_of) + ".");
  }

  // ---------- Sharing ----------
  function shareMsg(t, err) { const m = $("shareMsg"); m.textContent = t || ""; m.className = "msg " + (err ? "err" : "ok"); }
  async function loadShares() {
    const id = current && current.id; if (!id) return;
    const { data, error } = await sb.from("chart_shares").select("email,role").eq("chart_id", id).order("email");
    const list = $("shareList");
    if (error) { shareMsg("Couldn't load who has access: " + error.message, true); return; }
    list.replaceChildren(...(data.length ? data.map(s => {
      const sel = h("select", { "aria-label": "Access for " + s.email },
        h("option", { value: "viewer", selected: s.role === "viewer" }, "Can view"),
        h("option", { value: "editor", selected: s.role === "editor" }, "Can edit"));
      sel.addEventListener("change", async () => {
        const r = await sb.from("chart_shares").update({ role: sel.value }).eq("chart_id", id).eq("email", s.email);
        shareMsg(r.error ? "Couldn't change access: " + r.error.message : "Updated " + s.email + ".", !!r.error);
      });
      return h("div", { class: "sharerow" }, h("span", { class: "em" }, s.email), sel,
        h("button", { class: "btn small danger", type: "button", onclick: async () => {
          const r = await sb.from("chart_shares").delete().eq("chart_id", id).eq("email", s.email);
          shareMsg(r.error ? "Couldn't remove: " + r.error.message : "Removed " + s.email + ".", !!r.error);
          loadShares();
        } }, "Remove"));
    }) : [h("p", { class: "note" }, "Only you can see this flowchart.")]));
  }
  $("shareBtn").addEventListener("click", () => { shareMsg(""); $("shareList").replaceChildren(); $("shareDlg").classList.add("open"); $("shareEmail").focus(); loadShares(); });
  $("shareClose").addEventListener("click", () => $("shareDlg").classList.remove("open"));
  $("shareForm").addEventListener("submit", async e => {
    e.preventDefault();
    if (!current) return;
    const email = $("shareEmail").value.trim().toLowerCase(), role = $("shareRole").value;
    if (!/^\S+@\S+\.\S+$/.test(email)) return shareMsg("Enter a full email address.", true);
    if (email === user.email) return shareMsg("That's your own address. You already own this flowchart.", true);
    const { error } = await sb.from("chart_shares").upsert({ chart_id: current.id, email, role }, { onConflict: "chart_id,email" });
    if (error) return shareMsg("Couldn't share: " + error.message, true);
    $("shareEmail").value = ""; shareMsg("Shared with " + email + ".");
    loadShares();
  });

  setAuthMode("signin");
})();
