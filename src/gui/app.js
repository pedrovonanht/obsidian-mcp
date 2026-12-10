// obsidian-mcp-gui: frontend em JS puro, sem dependências.
// Regra de segurança: dados vindos do servidor (nomes de pasta, log de
// auditoria, nomes de cliente autodeclarados) entram no DOM SÓ via
// textContent / value, nunca via innerHTML.
"use strict";

(() => {
  // ---------- token ----------
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("t");
  if (fromHash) {
    sessionStorage.setItem("obsidian-mcp-token", fromHash);
    history.replaceState(null, "", location.pathname); // tira o token da barra de endereço
  }
  const TOKEN = sessionStorage.getItem("obsidian-mcp-token") || "";

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  function el(tag, props = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, "");
      else if (v !== false && v != null) e.setAttribute(k, String(v));
    }
    for (const c of children) if (c != null) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return e;
  }

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { "X-Token": TOKEN, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.details = data.details;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function banner(msg, kind = "ok") {
    const b = $("banner");
    b.textContent = msg;
    b.className = `banner ${kind === "ok" ? "" : kind}`;
    b.hidden = !msg;
  }

  function errorText(e) {
    if (e.status === 401) return "Token inválido. Abra a GUI pelo endereço que o comando obsidian-mcp-gui mostrou.";
    const lines = [e.message];
    if (Array.isArray(e.details)) for (const d of e.details) lines.push(`• ${d.path || "(raiz)"}: ${d.message}`);
    return lines.join("\n");
  }

  const MODE_LABEL = { full: "Liberada", restricted: "Restrita", blocked: "Bloqueada" };
  const DEFAULTS = {
    folders: [],
    deny: ["**/*.pdf", ".obsidian/**", ".trash/**", ".git/**"],
    maxNoteBytes: 50000,
    maxSearchResults: 20,
    frontmatterKeysExposed: ["tags", "created", "aliases"],
  };

  // ---------- estado ----------
  let saved = null; // policy salva (objeto)
  let draft = null; // rascunho em edição
  let tree = null; // resultado de /api/preview ou /api/state
  const open = new Set();
  let previewTimer = 0;
  let previewSeq = 0;

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const isDirty = () => JSON.stringify(draft) !== JSON.stringify(saved);

  function updateChrome() {
    const dirty = isDirty();
    $("dirty").hidden = !dirty;
    $("save").disabled = !dirty;
    $("discard").disabled = !dirty;
    $("exposed-total").textContent = tree && tree.ok ? `${tree.exposedTotal} notas expostas` : "—";
  }

  // ---------- tabs ----------
  for (const b of document.querySelectorAll(".tabs button")) {
    b.addEventListener("click", () => {
      for (const o of document.querySelectorAll(".tabs button")) o.setAttribute("aria-selected", String(o === b));
      for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== `tab-${b.dataset.tab}`;
      if (b.dataset.tab === "audit") loadAudit();
    });
  }

  // ---------- pastas ----------
  function ruleFor(rel) {
    return draft.folders.find((f) => f.path.normalize("NFC").toLowerCase() === rel.toLowerCase());
  }

  function setRule(rel, mode) {
    draft.folders = draft.folders.filter((f) => f.path.normalize("NFC").toLowerCase() !== rel.toLowerCase());
    if (mode) draft.folders.push({ path: rel, mode });
    draft.folders.sort((a, b) => a.path.localeCompare(b.path));
    changed();
  }

  function effectiveBadge(n) {
    if (n.denied) return el("span", { class: "badge denied", text: "Negada" });
    return el("span", { class: `badge ${n.effective}`, text: MODE_LABEL[n.effective] });
  }

  function renderTree() {
    const host = $("tree");
    host.replaceChildren();
    if (!tree) return;
    if (!tree.ok) {
      host.append(el("p", { class: "hint", text: tree.error || "Não foi possível ler o vault. Confira a pasta do vault em Configurações." }));
      return;
    }
    const filter = $("folder-filter").value.trim().toLowerCase();
    const nodes = tree.nodes;
    const hasChildren = new Set(nodes.filter((n) => n.depth > 0).map((n) => n.rel.slice(0, n.rel.lastIndexOf("/"))));
    const matches = new Set();
    if (filter) {
      for (const n of nodes) {
        if (n.name.toLowerCase().includes(filter)) {
          const segs = n.rel.split("/");
          for (let i = 1; i <= segs.length; i++) matches.add(segs.slice(0, i).join("/"));
        }
      }
    }
    const frag = document.createDocumentFragment();
    for (const n of nodes) {
      const parent = n.rel.includes("/") ? n.rel.slice(0, n.rel.lastIndexOf("/")) : null;
      if (filter) {
        if (!matches.has(n.rel)) continue;
      } else if (parent) {
        // visível só se todos os ancestrais estão abertos
        const segs = parent.split("/");
        let visible = true;
        for (let i = 1; i <= segs.length; i++) if (!open.has(segs.slice(0, i).join("/"))) visible = false;
        if (!visible) continue;
      }

      const rule = ruleFor(n.rel);
      const canExpand = hasChildren.has(n.rel);
      const isOpen = filter ? true : open.has(n.rel);
      const toggle = el("button", {
        class: `toggle ${canExpand ? "" : "leaf"}`,
        "aria-label": isOpen ? "Recolher" : "Expandir",
        text: canExpand ? (isOpen ? "▾" : "▸") : "",
        onclick: () => {
          if (open.has(n.rel)) open.delete(n.rel);
          else open.add(n.rel);
          renderTree();
        },
      });

      const select = el("select", { class: rule ? "set" : "", "aria-label": `Modo de ${n.rel}`, disabled: n.symlink });
      for (const [v, label] of [["", "herdar"], ["full", "liberada"], ["restricted", "restrita"], ["blocked", "bloqueada"]]) {
        const opt = el("option", { value: v, text: label });
        if ((rule ? rule.mode : "") === v) opt.selected = true;
        select.append(opt);
      }
      select.addEventListener("change", () => setRule(n.rel, select.value));

      const name = el(
        "div",
        { class: `name ${rule ? "explicit" : ""}` },
        toggle,
        el("span", { class: "label", title: n.rel, text: n.name }),
        n.symlink ? el("span", { class: "tag", text: "(symlink: ignorada)" }) : null,
        draft.inbox && draft.inbox.toLowerCase() === n.rel.toLowerCase() ? el("span", { class: "tag", text: "📥 inbox" }) : null,
      );
      // CSSOM (não atributo style): permitido pela CSP style-src 'self'.
      name.style.paddingLeft = `${n.depth * 18}px`;
      const count = el("div", { class: "count", title: "notas expostas / total de notas" }, el("strong", { text: String(n.exposed) }), ` / ${n.total}`);
      frag.append(el("div", { class: "node", role: "treeitem" }, name, select, effectiveBadge(n), count));
    }
    host.append(frag);
    renderOrphans();
  }

  function renderOrphans() {
    const existing = new Set(tree && tree.ok ? tree.nodes.map((n) => n.rel.toLowerCase()) : []);
    const orphans = draft.folders.filter((f) => !existing.has(f.path.normalize("NFC").toLowerCase()));
    $("orphans").hidden = orphans.length === 0 || !tree || !tree.ok;
    const ul = $("orphan-list");
    ul.replaceChildren();
    for (const f of orphans) {
      ul.append(
        el("li", {}, el("code", { text: f.path }), ` → ${MODE_LABEL[f.mode]}`, el("button", { class: "ghost", text: "remover", onclick: () => setRule(f.path, "") })),
      );
    }
  }

  $("folder-filter").addEventListener("input", renderTree);
  $("expand-all").addEventListener("click", () => {
    if (tree && tree.ok) for (const n of tree.nodes) open.add(n.rel);
    renderTree();
  });
  $("collapse-all").addEventListener("click", () => {
    open.clear();
    renderTree();
  });

  // ---------- configurações ----------
  function renderSettings() {
    $("vaultRoot").value = draft.vaultRoot || "";
    $("deny").value = (draft.deny || []).join("\n");
    $("maxNoteBytes").value = draft.maxNoteBytes;
    $("maxSearchResults").value = draft.maxSearchResults;
    $("frontmatterKeysExposed").value = (draft.frontmatterKeysExposed || []).join(", ");
    const sel = $("inbox");
    sel.replaceChildren(el("option", { value: "", text: "(nenhum: write_note desativado)" }));
    const rels = tree && tree.ok ? tree.nodes.filter((n) => !n.symlink).map((n) => n.rel) : [];
    if (draft.inbox && !rels.some((r) => r.toLowerCase() === draft.inbox.toLowerCase())) rels.unshift(draft.inbox);
    for (const r of rels) {
      const o = el("option", { value: r, text: r });
      if (draft.inbox && r.toLowerCase() === draft.inbox.toLowerCase()) o.selected = true;
      sel.append(o);
    }
    $("inbox-warn").hidden = !(draft.inbox && tree && tree.ok && !tree.inboxExists);
  }

  function readSettings() {
    const v = $("vaultRoot").value.trim();
    if (v) draft.vaultRoot = v;
    else delete draft.vaultRoot;
    const inbox = $("inbox").value;
    if (inbox) draft.inbox = inbox;
    else delete draft.inbox;
    draft.deny = $("deny").value.split("\n").map((s) => s.trim()).filter(Boolean);
    draft.maxNoteBytes = Number($("maxNoteBytes").value);
    draft.maxSearchResults = Number($("maxSearchResults").value);
    draft.frontmatterKeysExposed = $("frontmatterKeysExposed").value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  $("settings-form").addEventListener("input", () => {
    readSettings();
    changed();
  });
  $("settings-form").addEventListener("change", () => {
    readSettings();
    changed();
  });
  $("settings-form").addEventListener("submit", (e) => e.preventDefault());

  // ---------- pré-visualização / salvar ----------
  function changed() {
    updateChrome();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(preview, 250);
  }

  async function preview() {
    const seq = ++previewSeq;
    try {
      const r = await api("POST", "/api/preview", { policy: draft });
      if (seq !== previewSeq) return;
      tree = r.tree;
      banner("");
    } catch (e) {
      if (seq !== previewSeq) return;
      banner(errorText(e), "error");
    }
    renderTree();
    if (document.activeElement?.closest?.("#settings-form") == null) renderSettings();
    else $("inbox-warn").hidden = !(draft.inbox && tree && tree.ok && !tree.inboxExists);
    updateChrome();
  }

  $("save").addEventListener("click", async () => {
    $("save").disabled = true;
    try {
      const r = await api("POST", "/api/save", { policy: draft });
      saved = clone(draft);
      const parts = [`Salvo. ${r.exposedTotal} notas expostas.`];
      if (r.removed) parts.push(`${r.removed} nota(s) deixaram de ser expostas: vale já na próxima chamada.`);
      if (r.added) parts.push(`${r.added} nota(s) passaram a ser expostas: reinicie a sessão do cliente MCP para valer (as montagens do sandbox são fixadas ao iniciar).`);
      banner(parts.join("\n"), r.restartNeeded ? "warn" : "ok");
    } catch (e) {
      banner(errorText(e), "error");
    }
    updateChrome();
  });

  $("discard").addEventListener("click", () => {
    draft = clone(saved);
    banner("");
    renderSettings();
    changed();
  });

  window.addEventListener("beforeunload", (e) => {
    if (draft && isDirty()) e.preventDefault();
  });

  // ---------- auditoria ----------
  let auditLines = [];

  async function loadAudit() {
    try {
      auditLines = (await api("GET", "/api/audit?limit=5000")).lines;
      renderAudit();
    } catch (e) {
      banner(errorText(e), "error");
    }
  }

  function clientText(l) {
    const c = l.client || {};
    const who = [c.label, c.name && `${c.name}${c.version ? " " + c.version : ""}`].filter(Boolean).join(" · ");
    return who || "(desconhecido)";
  }

  function inputText(l) {
    const i = l.input || {};
    for (const k of ["path", "folder", "query", "title"]) if (typeof i[k] === "string") return `${k}: ${i[k]}`;
    return "";
  }

  function renderAudit() {
    const fc = $("f-client").value.trim().toLowerCase();
    const fn = $("f-note").value.trim().toLowerCase();
    const ft = $("f-tool").value;
    const fd = $("f-decision").value;
    const fs = $("f-since").value;
    const rows = auditLines
      .filter((l) => l && !l.invalid)
      .filter((l) => !fc || `${clientText(l)} ${l.sessionId || ""}`.toLowerCase().includes(fc))
      .filter((l) => !fn || [...(l.paths || []), inputText(l)].join(" ").toLowerCase().includes(fn))
      .filter((l) => !ft || l.tool === ft)
      .filter((l) => !fd || l.decision === fd)
      .filter((l) => !fs || (l.ts || "") >= fs)
      .reverse();

    // resumo: notas que SAÍRAM (read_note permitido) e chamadas por cliente
    const noteCount = new Map();
    const clientCount = new Map();
    for (const l of rows) {
      if (l.tool === "read_note" && l.decision === "allowed") for (const p of l.paths || []) noteCount.set(p, (noteCount.get(p) || 0) + 1);
      const c = clientText(l);
      clientCount.set(c, (clientCount.get(c) || 0) + 1);
    }
    const top = $("top-notes");
    top.replaceChildren();
    for (const [p, n] of [...noteCount].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      top.append(el("li", {}, p, " ", el("span", { class: "n", text: `(${n}×)` })));
    }
    if (!noteCount.size) top.append(el("li", { class: "n", text: "nenhuma leitura no filtro atual" }));
    const byc = $("by-client");
    byc.replaceChildren();
    for (const [c, n] of [...clientCount].sort((a, b) => b[1] - a[1])) byc.append(el("li", {}, c, " ", el("span", { class: "n", text: `(${n})` })));

    $("audit-count").textContent = `${rows.length} chamada(s) no filtro, de ${auditLines.length} carregadas.`;
    const body = $("audit-body");
    body.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const l of rows.slice(0, 1000)) {
      const when = l.ts ? new Date(l.ts).toLocaleString("pt-BR") : "";
      const paths = (l.paths || []).length ? l.paths.join("\n") : inputText(l);
      const sandbox = el("td", { class: l.sandbox === "bwrap" ? "mono" : "mono nosandbox", text: l.sandbox || "" });
      frag.append(
        el(
          "tr",
          { class: l.decision },
          el("td", { class: "mono", text: when }),
          el("td", { text: clientText(l) }),
          el("td", { class: "mono", title: l.sessionId || "", text: (l.sessionId || "").slice(0, 8) }),
          el("td", { text: l.tool || "" }),
          el("td", { class: "decision", text: l.decision === "allowed" ? "permitida" : "negada" }),
          el("td", { class: "paths", text: paths }),
          sandbox,
        ),
      );
    }
    body.append(frag);
  }
  for (const id of ["f-client", "f-note", "f-tool", "f-decision", "f-since"]) $(id).addEventListener("input", renderAudit);
  $("audit-refresh").addEventListener("click", loadAudit);

  // ---------- início ----------
  async function init() {
    if (!TOKEN) {
      banner("Sem token. Abra a GUI pelo endereço que o comando obsidian-mcp-gui mostrou no terminal.", "error");
      return;
    }
    try {
      const s = await api("GET", "/api/state");
      $("policy-path").textContent = s.policyPath;
      if (s.error) banner(`A policy atual tem problemas e foi carregada como rascunho:\n${s.error}`, "warn");
      const base = s.policy && typeof s.policy === "object" && !Array.isArray(s.policy) ? s.policy : {};
      saved = { ...clone(DEFAULTS), ...clone(base) };
      draft = clone(saved);
      if (s.error) saved = {}; // força "não salvo" até corrigir
      tree = s.tree;
      // abre o primeiro nível das pastas com regra
      for (const f of draft.folders || []) {
        const segs = f.path.split("/");
        for (let i = 1; i < segs.length; i++) open.add(segs.slice(0, i).join("/"));
      }
      renderSettings();
      renderTree();
      updateChrome();
      if (!tree) preview();
    } catch (e) {
      banner(errorText(e), "error");
    }
  }
  init();
})();
