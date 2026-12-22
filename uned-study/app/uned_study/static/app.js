(() => {
  "use strict";

  const root = document.getElementById("app");
  const basePath = new URL(".", document.baseURI).pathname;

  const state = {
    dashboard: null,
    subjectId: null,
    sessionId: null,
    currentItem: null,
    exam: null,
    itemStarted: 0,
    examTimer: null,
    session: null,
    archived: false,
    homeGeneration: 0,
    homePoll: null,
    busy: false,
    pendingAnswer: null,
  };

  let themePoll = null;
  let schemeMedia = null;

  function parentThemeContext() {
    try {
      const frame = window.frameElement;
      if (!frame || !frame.ownerDocument) return null;
      return {
        frame,
        view: frame.ownerDocument.defaultView || window.parent,
      };
    } catch (_error) {
      return null;
    }
  }

  function isDarkColor(value) {
    const match = String(value).match(
      /rgba?\(\s*([\d.]+)[, ]+\s*([\d.]+)[, ]+\s*([\d.]+)/
    );
    if (!match) return null;
    const [, r, g, b] = match.map(Number);
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return luminance < 0.45;
  }

  function devicePrefersDark() {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches === true;
  }

  function syncHomeAssistantTheme() {
    const context = parentThemeContext();
    let background = "";
    let dark = null;

    if (context) {
      try {
        // Home Assistant resolves --primary-background-color on the iframe
        // itself. Reading that final color is more reliable than trying to
        // make CSS custom properties cross the iframe boundary.
        background = context.view
          .getComputedStyle(context.frame)
          .backgroundColor
          .trim();
        dark = isDarkColor(background);
      } catch (_error) {
        background = "";
      }
    }

    if (dark === null) {
      dark = devicePrefersDark();
    }

    const rootElement = document.documentElement;
    rootElement.dataset.theme = dark ? "dark" : "light";
    rootElement.style.colorScheme = dark ? "dark" : "light";

    if (
      background
      && background !== "transparent"
      && background !== "rgba(0, 0, 0, 0)"
    ) {
      rootElement.style.setProperty("--primary-background-color", background);
    } else {
      rootElement.style.removeProperty("--primary-background-color");
    }
    return dark;
  }

  function watchHomeAssistantTheme() {
    syncHomeAssistantTheme();
    window.addEventListener("focus", syncHomeAssistantTheme);
    window.addEventListener("pageshow", syncHomeAssistantTheme);

    schemeMedia = window.matchMedia?.("(prefers-color-scheme: dark)") || null;
    schemeMedia?.addEventListener?.("change", syncHomeAssistantTheme);

    // The host theme can change without touching the iframe document.
    themePoll = window.setInterval(syncHomeAssistantTheme, 1000);
  }

  function endpoint(path) {
    return basePath + String(path).replace(/^\/+/, "");
  }

  async function api(path, options = {}) {
    const init = {...options};
    init.headers = {...(options.headers || {})};
    if (options.body && typeof options.body !== "string") {
      init.body = JSON.stringify(options.body);
      init.headers["Content-Type"] = "application/json";
    }
    const response = await fetch(endpoint(path), init);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(text || `HTTP ${response.status}`);
    }
    return response.json();
  }

  function escapeHtml(value = "") {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function examBadge(item) {
    const history = Array.isArray(item?.exam_history)
      ? item.exam_history.filter(
          (value) => typeof value === "string" && value.trim()
        )
      : [];
    if (!history.length) return "";

    const detail = history.length === 1
      ? `Convocatoria documentada: ${history[0]}`
      : `Convocatorias documentadas: ${history.join(", ")}`;
    return `
      <div class="item-meta">
        <span class="badge exam-source" title="${escapeHtml(detail)}">
          Pregunta de examen
        </span>
        <span class="muted small">${escapeHtml(history.join(" · "))}</span>
      </div>
    `;
  }

  function assetUrl(subjectId, raw) {
    const safe = String(raw)
      .split("/")
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join("/");
    return endpoint(
      `api/assets/${encodeURIComponent(subjectId)}/${safe}`
    );
  }

  function inlineMarkdown(text, subjectId) {
    const tokens = [];
    let source = String(text || "");

    const token = (html) => {
      const key = `@@UNEDTOKEN${tokens.length}@@`;
      tokens.push(html);
      return key;
    };

    source = source.replace(
      /!\[([^\]]*)\]\(([^)]+)\)/g,
      (_match, alt, url) => {
        if (!subjectId || !String(url).startsWith("assets/")) {
          return escapeHtml(alt);
        }
        const src = assetUrl(subjectId, String(url).slice(7));
        return token(
          `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`
        );
      }
    );

    source = source.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      (_match, label, url) => token(
        `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
      )
    );

    let html = escapeHtml(source);
    html = html.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");

    tokens.forEach((value, index) => {
      html = html.replace(`@@UNEDTOKEN${index}@@`, value);
    });
    return html;
  }

  function renderMarkdown(markdown, subjectId = state.subjectId) {
    const lines = String(markdown || "").replace(/\r/g, "").split("\n");
    const html = [];
    let index = 0;

    const isSeparator = (line) =>
      /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

    while (index < lines.length) {
      const line = lines[index];

      if (!line.trim()) {
        index += 1;
        continue;
      }

      if (
        line.includes("|")
        && index + 1 < lines.length
        && isSeparator(lines[index + 1])
      ) {
        const headers = line
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => cell.trim());
        index += 2;
        const rows = [];
        while (index < lines.length && lines[index].includes("|")) {
          rows.push(
            lines[index]
              .replace(/^\||\|$/g, "")
              .split("|")
              .map((cell) => cell.trim())
          );
          index += 1;
        }
        html.push("<table><thead><tr>");
        headers.forEach((cell) => {
          html.push(`<th>${inlineMarkdown(cell, subjectId)}</th>`);
        });
        html.push("</tr></thead><tbody>");
        rows.forEach((row) => {
          html.push("<tr>");
          row.forEach((cell) => {
            html.push(`<td>${inlineMarkdown(cell, subjectId)}</td>`);
          });
          html.push("</tr>");
        });
        html.push("</tbody></table>");
        continue;
      }

      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        const level = heading[1].length;
        html.push(
          `<h${level}>${inlineMarkdown(heading[2], subjectId)}</h${level}>`
        );
        index += 1;
        continue;
      }

      if (/^>\s?/.test(line)) {
        const quote = [];
        while (index < lines.length && /^>\s?/.test(lines[index])) {
          quote.push(lines[index].replace(/^>\s?/, ""));
          index += 1;
        }
        html.push(
          `<blockquote>${quote.map((value) => inlineMarkdown(value, subjectId)).join("<br>")}</blockquote>`
        );
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*[-*]\s+/, ""));
          index += 1;
        }
        html.push(
          `<ul>${items.map((value) => `<li>${inlineMarkdown(value, subjectId)}</li>`).join("")}</ul>`
        );
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*\d+\.\s+/, ""));
          index += 1;
        }
        html.push(
          `<ol>${items.map((value) => `<li>${inlineMarkdown(value, subjectId)}</li>`).join("")}</ol>`
        );
        continue;
      }

      const paragraph = [line];
      index += 1;
      while (
        index < lines.length
        && lines[index].trim()
        && !/^(#{1,3})\s+/.test(lines[index])
        && !/^>\s?/.test(lines[index])
        && !/^\s*[-*]\s+/.test(lines[index])
        && !/^\s*\d+\.\s+/.test(lines[index])
      ) {
        paragraph.push(lines[index]);
        index += 1;
      }
      html.push(
        `<p>${paragraph.map((value) => inlineMarkdown(value, subjectId)).join("<br>")}</p>`
      );
    }

    return `<div class="markdown">${html.join("")}</div>`;
  }

  function clearExamTimer() {
    if (state.examTimer) {
      clearInterval(state.examTimer);
      state.examTimer = null;
    }
  }

  function shell(body, title = "UNED Study", back = null) {
    clearExamTimer();
    if (state.homePoll) clearTimeout(state.homePoll);
    state.homePoll = null;
    root.innerHTML = `
      <div class="shell">
        <div class="header">
          ${back ? `<button class="btn ghost" id="back" aria-label="Volver atrás">←</button>` : ""}
          <div>
            <div class="eyebrow">UNED Study</div>
            <h1>${escapeHtml(title)}</h1>
          </div>
        </div>
        ${body}
      </div>
    `;
    if (back) {
      document.getElementById("back").onclick = back;
    }
  }

  function loading(message = "Cargando…") {
    shell(`<div class="loading">${escapeHtml(message)}</div>`);
  }

  function showError(error, retry = home) {
    shell(
      `<div class="card error">
        <strong>No se ha podido completar la acción.</strong>
        <p class="muted small">${escapeHtml(error?.message || error)}</p>
        <button class="btn" id="retry">Volver</button>
      </div>`,
      "UNED Study"
    );
    document.getElementById("retry").onclick = retry;
  }

  function percent(value) {
    return value == null ? "—" : `${Math.round(value * 100)}%`;
  }


  const sortModes = [
    ["favorites", "Favoritas primero"], ["name", "Nombre A–Z"],
    ["recent", "Último estudio"], ["progress", "Progreso"],
    ["manual", "Orden manual"],
  ];

  function sortedSubjects(data) {
    const subjects = [...data.subjects];
    const byName = (a,b) => a.title.localeCompare(b.title, "es");
    const mode = data.sort_mode || "favorites";
    return subjects.sort((a,b) => {
      if (mode === "manual") return (a.display_order ?? 1e9) - (b.display_order ?? 1e9) || byName(a,b);
      if (mode === "recent") return (b.last_studied_at || "").localeCompare(a.last_studied_at || "") || byName(a,b);
      if (mode === "progress") return ((b.progress?.studied || 0) / (b.progress?.total || 1)) - ((a.progress?.studied || 0) / (a.progress?.total || 1)) || byName(a,b);
      if (mode === "favorites") return Number(!!b.favorite)-Number(!!a.favorite) || (a.favorite_order ?? 1e9)-(b.favorite_order ?? 1e9) || byName(a,b);
      return byName(a,b);
    });
  }

  function sessionLabel(session) {
    if (session.kind === "topic") return session.topic_title || "Test por tema";
    if (session.kind === "failed") return "Últimos fallos";
    if (session.kind === "exam") return "Simulacro";
    return "Estudio inteligente";
  }

  function sessionButton(session) {
    return `<button class="btn secondary resume-button" data-resume="${escapeHtml(session.session_id)}">
      <strong>Continuar · ${escapeHtml(sessionLabel(session))}</strong>
      <span class="small muted">${session.answered_count || 0}${session.question_count ? "/" + session.question_count : ""} respondidas</span>
    </button>`;
  }

  async function home({refresh = true} = {}) {
    const generation = ++state.homeGeneration;
    state.subjectId = null;
    state.sessionId = null;
    state.currentItem = null;
    state.session = null;
    state.busy = false;
    state.pendingAnswer = null;
    loading();
    try {
      const data = await api(`api/dashboard?refresh=${refresh ? "1" : "0"}`);
      if (generation !== state.homeGeneration || state.subjectId) return;
      renderHome(data, generation);
    } catch (error) {
      showError(error, home);
    }
  }

  function renderHome(data, generation) {
    state.dashboard = data;
    const subjects = sortedSubjects(data);
    const visible = subjects.filter(subject => !!subject.archived === state.archived);
    const activeCount = subjects.filter(subject => !subject.archived).length;
    const due = subjects.filter(subject => !subject.archived).reduce((sum, subject) => sum + (subject.progress?.due || 0), 0);
    const failed = subjects.filter(subject => !subject.archived).reduce((sum, subject) => sum + (subject.failed_count || 0), 0);
    const cards = visible.map((subject, index) => {
      const p = subject.progress || {};
      const coverage = p.total ? Math.round((p.studied || 0) / p.total * 100) : 0;
      const id = escapeHtml(subject.id);
      const sessions = subject.sessions || [];
      return `
        <article class="card subject-card">
          <div class="subject-title">
            <h2>${escapeHtml(subject.title)}</h2>
            <button class="btn star" data-favorite="${id}" data-value="${subject.favorite ? "0" : "1"}"
              aria-label="${subject.favorite ? "Quitar de favoritas" : "Marcar favorita"}" aria-pressed="${!!subject.favorite}">
              ${subject.favorite ? "★" : "☆"}</button>
          </div>
          <div class="muted small">${subject.type === "test" ? "Test" : "Tarjetas"}${subject.exam_question_count ? " · " + subject.exam_question_count + " de examen" : ""}</div>
          <div class="subject-coverage"><span>${p.studied || 0} de ${p.total || 0} estudiadas</span><strong>${coverage}%</strong></div>
          <progress value="${coverage}" max="100" aria-label="Cobertura del temario"></progress>
          <div class="progress-line"><span>${p.due || 0} repasos</span><span>${percent(p.accuracy)} acierto</span></div>
          ${state.archived ? "" : `
            ${sessions.length ? `<div class="resume-list">${sessionButton(sessions[0])}
              ${sessions.length > 1 ? `<details><summary>Otras sesiones (${sessions.length-1})</summary>${sessions.slice(1).map(sessionButton).join("")}</details>` : ""}
            </div>` : ""}
            <div class="actions subject-actions">
              <button class="btn hero-action" data-continue="${id}">${sessions.length ? "Nuevo estudio" : "Estudiar"}</button>
              <button class="btn secondary" data-topic="${id}">Por temas</button>
              ${subject.exam_available ? `<button class="btn secondary" data-exam="${id}">Simulacro</button>` : ""}
              ${subject.type === "test" ? `<button class="btn secondary failed-action" data-failed="${id}" ${subject.failed_count ? "" : "disabled"}>Últimos fallos (${subject.failed_count || 0})</button>` : ""}
            </div>
          `}
          <div class="subject-tools">
            ${data.sort_mode === "manual" ? `<button class="btn ghost" data-move="${id}" data-step="-1" aria-label="Subir asignatura" ${index === 0 ? "disabled" : ""}>↑</button><button class="btn ghost" data-move="${id}" data-step="1" aria-label="Bajar asignatura" ${index === visible.length-1 ? "disabled" : ""}>↓</button>` : ""}
            <button class="btn ghost small" data-archive="${id}" data-value="${state.archived ? "0" : "1"}">${state.archived ? "Restaurar asignatura" : "Archivar"}</button>
          </div>
        </article>`;
    }).join("");

    const syncText = data.content?.syncing ? "Comprobando contenido…" : data.content?.last_error
      ? "Usando copia local · error de sincronización" : "Contenido actualizado automáticamente";
    shell(`
      <div class="home-overview">
        <div><strong>${activeCount}</strong><span>Asignaturas activas</span></div>
        <div><strong>${due}</strong><span>Repasos pendientes</span></div>
        <div><strong>${failed}</strong><span>Últimos fallos</span></div>
      </div>
      <div class="home-toolbar">
        <div class="tabs" aria-label="Asignaturas">
          <button class="btn ${state.archived ? "secondary" : ""}" id="active-tab" aria-pressed="${!state.archived}">Activas (${activeCount})</button>
          <button class="btn ${state.archived ? "" : "secondary"}" id="archive-tab" aria-pressed="${state.archived}">Archivadas (${subjects.length-activeCount})</button>
        </div>
        <label class="sort-label">Ordenar <select id="sort-mode">${sortModes.map(([mode,label]) => `<option value="${mode}" ${(data.sort_mode || "favorites") === mode ? "selected" : ""}>${label}</option>`).join("")}</select></label>
      </div>
      <div class="grid">${cards || `<div class="card">${state.archived ? "No tienes asignaturas archivadas." : "No hay asignaturas activas."}</div>`}</div>
      <div class="footer">UNED Study ${escapeHtml(data.app?.version || "dev")} · ${escapeHtml(syncText)}</div>
    `, data.user?.name ? `Hola, ${data.user.name}` : "Mis asignaturas");
    document.getElementById("active-tab").onclick = () => { state.archived = false; renderHome(data, generation); };
    document.getElementById("archive-tab").onclick = () => { state.archived = true; renderHome(data, generation); };
    const persistHome = async (path, body) => {
      try { await api(path, {method: "POST", body}); await home({refresh:false}); }
      catch (error) { showError(error, () => home({refresh:false})); }
    };
    document.getElementById("sort-mode").onchange = e => persistHome("api/dashboard/order", {mode:e.target.value});
    root.querySelectorAll("[data-move]").forEach(button => button.onclick = () => {
      const pos = visible.findIndex(s => s.id === button.dataset.move);
      const other = visible[pos + Number(button.dataset.step)];
      if (!other) return;
      const ids = subjects.map(s => s.id);
      const a = ids.indexOf(button.dataset.move), b = ids.indexOf(other.id);
      [ids[a], ids[b]] = [ids[b], ids[a]];
      return persistHome("api/dashboard/order", {mode:"manual", ids});
    });
    root.querySelectorAll("[data-favorite]").forEach(button => button.onclick = () => persistHome(
      `api/subjects/${encodeURIComponent(button.dataset.favorite)}/favorite`, {favorite:button.dataset.value === "1"}));
    root.querySelectorAll("[data-archive]").forEach(button => button.onclick = () => persistHome(
      `api/subjects/${encodeURIComponent(button.dataset.archive)}/archive`, {archived:button.dataset.value === "1"}));
    root.querySelectorAll("[data-continue]").forEach(button => button.onclick = () => startStudy(button.dataset.continue, "continue", {count:20}));
    root.querySelectorAll("[data-failed]").forEach(button => button.onclick = () => startStudy(button.dataset.failed, "failed", {count:"all"}));
    root.querySelectorAll("[data-topic]").forEach(button => button.onclick = () => topicPicker(button.dataset.topic));
    root.querySelectorAll("[data-exam]").forEach(button => button.onclick = () => examIntro(button.dataset.exam));
    bindResumes();
    if (data.content?.syncing) {
      state.homePoll = window.setTimeout(async () => {
        if (state.subjectId || generation !== state.homeGeneration) return;
        try {
          const updated = await api("api/dashboard?refresh=0");
          if (!state.subjectId && generation === state.homeGeneration) renderHome(updated, generation);
        } catch (_error) { /* Cached dashboard remains available. */ }
      }, 1500);
    }
  }

  function bindResumes() {
    root.querySelectorAll("[data-resume]").forEach(button => button.onclick = () => resumeStudy(button.dataset.resume));
  }

  async function openSession(session, subjectId) {
    state.subjectId = session.subject_id || subjectId;
    state.sessionId = session.session_id;
    state.session = session;
    state.pendingAnswer = null;
    state.busy = false;
    if (session.kind === "exam") await loadExam(session.session_id);
    else await nextStudyItem();
  }

  async function startStudy(subjectId, mode, body) {
    state.subjectId = subjectId;
    loading("Preparando estudio…");
    try {
      const session = await api(`api/subjects/${encodeURIComponent(subjectId)}/${mode}`, {method:"POST", body});
      await openSession(session, subjectId);
    } catch (error) {
      showError(error, mode === "topic" ? () => topicPicker(subjectId) : home);
    }
  }

  async function resumeStudy(sessionId) {
    ++state.homeGeneration;
    loading("Recuperando sesión…");
    try {
      const session = await api(`api/sessions/${encodeURIComponent(sessionId)}/resume`, {method:"POST"});
      await openSession(session, session.subject_id);
    } catch (error) { showError(error, home); }
  }

  async function topicPicker(subjectId) {
    ++state.homeGeneration;
    state.subjectId = subjectId;
    state.sessionId = null;
    state.session = null;
    loading();
    try {
      const subject = await api(`api/subjects/${encodeURIComponent(subjectId)}`);
      const stats = new Map((subject.statistics?.topics || []).map(item => [item.id,item]));
      const topics = subject.topics.map(topic => {
        const value = stats.get(topic.id) || {};
        const count = value.total || 0;
        const pct = count ? Math.round((value.studied || 0)/count*100) : 0;
        const sessions = (subject.sessions || []).filter(s => s.kind === "topic" && s.topic_id === topic.id);
        return `<article class="card topic-card">
          <strong>${escapeHtml(topic.title)}</strong>
          <div class="subject-coverage"><span>${value.studied || 0}/${count} estudiadas · ${value.due || 0} repasos</span><span>${pct}%</span></div>
          <progress value="${pct}" max="100" aria-label="Progreso del tema"></progress>
          <div class="resume-list">${sessions.map(sessionButton).join("")}</div>
          <div class="actions">
            <label class="sort-label">Preguntas <select data-topic-count="${escapeHtml(topic.id)}">
              ${[10,20,30,50].filter(n => n < count).map(n => `<option value="${n}" ${n===20?"selected":""}>${n}</option>`).join("")}
              <option value="all" ${count<=20?"selected":""}>Todas (${count})</option>
            </select></label>
            <button class="btn" data-start-topic="${escapeHtml(topic.id)}" ${count ? "" : "disabled"}>${sessions.length ? "Nuevo test" : "Empezar"}</button>
          </div>
        </article>`;
      }).join("");
      shell(`<div class="topic-list">${topics}</div>`, subject.title + " · Por temas", home);
      root.querySelectorAll("[data-start-topic]").forEach(button => button.onclick = () => {
        const topicId = button.dataset.startTopic;
        const select = Array.from(root.querySelectorAll("[data-topic-count]")).find(el => el.dataset.topicCount === topicId);
        const count = select?.value || "20";
        return startStudy(subjectId, "topic", {topic_id:topicId,count:count==="all"?"all":Number(count)});
      });
      bindResumes();
    } catch (error) { showError(error, home); }
  }

  function returnToOrigin() {
    const subjectId = state.subjectId;
    const kind = state.session?.kind;
    return kind === "topic" && subjectId ? topicPicker(subjectId) : home();
  }

  async function pauseStudySession() {
    if (state.busy) return;
    if (!state.sessionId) return returnToOrigin();
    state.busy = true;
    try {
      await api(`api/sessions/${encodeURIComponent(state.sessionId)}/pause`, {method:"POST"});
      await returnToOrigin();
    } catch (error) { inlineError(error); }
    finally { state.busy = false; }
  }

  async function finishStudySession() {
    if (state.busy) return;
    state.busy = true;
    try {
      const result = await api(`api/sessions/${encodeURIComponent(state.sessionId)}/finish`, {method:"POST"});
      state.session = {...state.session, ...result.session};
      renderSessionComplete(state.session);
    } catch (error) { inlineError(error); }
    finally { state.busy = false; }
  }

  function inlineError(error) {
    const status = document.getElementById("study-status");
    if (status) status.textContent = error?.message || String(error);
  }

  async function nextStudyItem(advance = false) {
    if (state.busy) return;
    state.busy = true;
    try {
      const path = `api/sessions/${encodeURIComponent(state.sessionId)}/${advance ? "advance" : "next"}`;
      const data = await api(path, advance ? {method:"POST",body:{item_id:state.currentItem.id}} : {});
      state.session = {...state.session, ...data.session};
      if (data.complete) {
        renderSessionComplete(state.session);
        return;
      }
      state.currentItem = data.feedback?.item || data.item;
      state.pendingAnswer = null;
      state.itemStarted = performance.now();
      if (state.currentItem.type === "test") renderQuestion(state.currentItem, data.feedback);
      else renderCard(state.currentItem,false);
      window.scrollTo?.(0,0);
    } catch (error) {
      if (document.getElementById("study-status")) inlineError(error);
      else showError(error, () => nextStudyItem(advance));
    } finally { state.busy = false; }
  }

  function studyProgress(feedback = false) {
    const s = state.session || {};
    const answered = s.answered_count || 0;
    const total = s.question_count;
    const index = Math.max(1, feedback ? answered : answered+1);
    return `<div class="study-progress">
      <div class="study-progress-row"><strong>${total ? `Pregunta ${Math.min(index,total)} de ${total}` : `Pregunta ${index}`}</strong>
        <span class="muted small">${s.correct_count || 0} aciertos · ${s.incorrect_count || 0} fallos</span></div>
      ${total ? `<progress value="${answered}" max="${total}" aria-label="Progreso de la sesión"></progress>` : ""}
    </div>`;
  }

  function renderQuestion(item, feedback = null) {
    const selected = feedback?.answer_id;
    const correctId = feedback?.item?.correct_answer || item.correct_answer;
    const correctAnswer = feedback && item.answers.find(a => a.id === correctId);
    const final = state.session?.question_count && state.session.answered_count >= state.session.question_count;
    shell(`
      ${studyProgress(!!feedback)}
      <div class="card study-card">
        ${examBadge(item)}
        ${renderMarkdown(item.question_md)}
        <div class="answers">
          ${item.answers.map((answer,i) => {
            const correct = feedback && answer.id === correctId;
            const wrong = feedback && answer.id === selected && !correct;
            return `<button class="answer ${correct ? "answer-correct" : wrong ? "answer-wrong" : ""}" data-answer="${escapeHtml(answer.id)}" ${feedback ? "disabled" : ""}>
              <span class="answer-letter">${String.fromCharCode(65+i)}.</span>
              ${renderMarkdown(answer.text_md)}
              ${correct ? '<span class="answer-label">✓ Correcta</span>' : wrong ? '<span class="answer-label">✗ Tu respuesta</span>' : ""}
            </button>`;
          }).join("")}
        </div>
        ${feedback ? `<div class="feedback-inline ${feedback.correct ? "correct" : "incorrect"}" role="status">
          <h2>${feedback.correct ? "Correcta" : "Incorrecta"}</h2>
          ${!feedback.correct && correctAnswer ? `<strong>Respuesta correcta:</strong> ${renderMarkdown(correctAnswer.text_md)}` : ""}
          ${item.explanation_md ? `<h3>Explicación</h3>${renderMarkdown(item.explanation_md)}` : ""}
        </div>` : ""}
        <div id="study-status" class="study-status" aria-live="polite"></div>
      </div>
      <div class="study-actions">
        <button class="btn secondary" id="pause">Pausar</button>
        <button class="btn secondary" id="finish">Terminar</button>
        ${feedback ? `<button class="btn" id="next">${final ? "Ver resultados" : "Siguiente"} →</button>` : ""}
      </div>
    `, sessionLabel(state.session || {}), pauseStudySession);
    document.getElementById("pause").onclick = pauseStudySession;
    document.getElementById("finish").onclick = finishStudySession;
    if (feedback) document.getElementById("next").onclick = () => nextStudyItem(true);
    else root.querySelectorAll("[data-answer]").forEach(button => button.onclick = () => submitAnswer(button.dataset.answer));
  }

  async function submitAnswer(answerId) {
    if (state.busy) return;
    state.busy = true;
    const buttons = root.querySelectorAll("[data-answer]");
    buttons.forEach(button => button.disabled = true);
    // Keep an identical request on retry to avoid counting the same answer twice.
    if (!state.pendingAnswer) state.pendingAnswer = {
      item_id:state.currentItem.id, answer_id:answerId,
      request_id:crypto.randomUUID(), response_ms:Math.round(performance.now()-state.itemStarted),
    };
    try {
      const result = await api(`api/sessions/${encodeURIComponent(state.sessionId)}/answer`, {method:"POST",body:state.pendingAnswer});
      state.session = {...state.session, ...result.session};
      state.currentItem = result.item;
      renderQuestion(result.item, {...result, answer_id:result.answer_id || state.pendingAnswer.answer_id});
      state.pendingAnswer = null;
    } catch (error) {
      inlineError(error);
      buttons.forEach(button => button.disabled = button.dataset.answer !== state.pendingAnswer.answer_id);
    } finally { state.busy = false; }
  }

  function renderCard(item, revealed) {
    shell(
      `
        ${studyProgress()}
        <div class="card study-card">
          ${renderMarkdown(item.front_md)}
          ${revealed ? `
            <hr>
            ${renderMarkdown(item.back_md)}
            ${item.mnemonic_md ? renderMarkdown(item.mnemonic_md) : ""}
            <div class="rating">
              <button class="btn secondary" data-rating="again">Otra vez</button>
              <button class="btn secondary" data-rating="hard">Difícil</button>
              <button class="btn" data-rating="good">Bien</button>
              <button class="btn" data-rating="easy">Fácil</button>
            </div>
          ` : `
            ${item.hint_md
              ? `<div class="muted small">${renderMarkdown(item.hint_md)}</div>`
              : ""}
            <div class="actions">
              <button class="btn" id="reveal">Mostrar respuesta</button>
            </div>
          `}
          <div id="study-status" class="study-status" aria-live="polite"></div>
        </div>
        <div class="study-actions"><button class="btn secondary" id="pause">Pausar</button><button class="btn secondary" id="finish">Terminar</button></div>
      `,
      sessionLabel(state.session || {}),
      pauseStudySession
    );
    document.getElementById("pause").onclick = pauseStudySession;
    document.getElementById("finish").onclick = finishStudySession;

    if (!revealed) {
      document.getElementById("reveal").onclick = () =>
        renderCard(item, true);
    } else {
      root.querySelectorAll("[data-rating]").forEach((button) => {
        button.onclick = () => rateCard(button.dataset.rating);
      });
    }
  }

  async function rateCard(rating) {
    if (state.busy) return;
    state.busy = true;
    root.querySelectorAll("[data-rating]").forEach(button => button.disabled = true);
    if (!state.pendingAnswer) state.pendingAnswer = {
      item_id: state.currentItem.id, rating, request_id: crypto.randomUUID(),
      response_ms: Math.round(performance.now()-state.itemStarted),
    };
    try {
      await api(
        `api/sessions/${encodeURIComponent(state.sessionId)}/rate`,
        {
          method: "POST",
          body: state.pendingAnswer,
        }
      );
      state.busy = false;
      await nextStudyItem();
    } catch (error) {
      inlineError(error);
      root.querySelectorAll("[data-rating]").forEach(button => button.disabled = button.dataset.rating !== state.pendingAnswer.rating);
    } finally { state.busy = false; }
  }

  function renderSessionComplete(session) {
    const attempts =
      (session.correct_count || 0) + (session.incorrect_count || 0);
    const accuracy = attempts
      ? Math.round(100 * (session.correct_count || 0) / attempts)
      : null;

    shell(
      `
        <div class="card">
          <h2>Resultados de la sesión</h2>
          <div class="stats">
            <div class="stat"><span class="muted small">Respondidas</span><strong>${session.answered_count || 0}</strong></div>
            <div class="stat"><span class="muted small">Aciertos</span><strong>${session.correct_count || 0}</strong></div>
            <div class="stat"><span class="muted small">Fallos</span><strong>${session.incorrect_count || 0}</strong></div>
            <div class="stat"><span class="muted small">Acierto</span><strong>${accuracy == null ? "—" : accuracy + "%"}</strong></div>
          </div>
          <button class="btn" id="home">${state.session?.kind === "topic" ? "Volver a los temas" : "Volver a asignaturas"}</button>
        </div>
      `,
      "Buen trabajo",
      returnToOrigin
    );
    document.getElementById("home").onclick = returnToOrigin;
  }

  async function examIntro(subjectId) {
    ++state.homeGeneration;
    state.subjectId = subjectId;
    loading();
    try {
      const subject = await api(
        `api/subjects/${encodeURIComponent(subjectId)}`
      );
      state.subjectId = subjectId;
      const exam = subject.exam || {};
      const total = Math.min(
        Number(exam.questions || subject.statistics?.overall?.total || 0),
        Number(subject.statistics?.overall?.total || 0)
      );

      shell(
        `
          <div class="card">
            <h2>Simulacro</h2>
            <p class="muted">
              ${total} preguntas
              · ${Number(exam.duration_minutes || 60)} minutos
              · penalización por fallo: ${Number(exam.wrong_answer_penalty || 0)}
            </p>
            <p>
              La selección imita la importancia del contenido del examen y
              <strong>no utiliza tus fallos personales</strong>.
              La corrección se muestra únicamente al entregar.
            </p>
            <button class="btn" id="start-exam">Empezar simulacro</button>
          </div>
        `,
        subject.title,
        home
      );

      document.getElementById("start-exam").onclick = async () => {
        loading("Preparando simulacro…");
        try {
          const examState = await api(
            `api/subjects/${encodeURIComponent(subjectId)}/exam`,
            {method: "POST"}
          );
          state.sessionId = examState.session_id;
          renderExam(examState);
        } catch (error) {
          showError(error, () => examIntro(subjectId));
        }
      };
    } catch (error) {
      showError(error);
    }
  }

  async function loadExam(sessionId) {
    loading("Recuperando simulacro…");
    try {
      state.sessionId = sessionId;
      const examState = await api(
        `api/exams/${encodeURIComponent(sessionId)}`
      );
      state.subjectId = examState.subject_id;
      renderExam(examState);
    } catch (error) {
      showError(error);
    }
  }

  function formatTime(milliseconds) {
    const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`
      : `${minutes}:${String(rest).padStart(2, "0")}`;
  }

  function startExamTimer(expiresAt) {
    clearExamTimer();
    const tick = () => {
      const clock = document.getElementById("clock");
      if (!clock) return;
      const remaining = new Date(expiresAt).getTime() - Date.now();
      clock.textContent = formatTime(remaining);
      if (remaining <= 0) {
        clearExamTimer();
        finishExam(false);
      }
    };
    tick();
    state.examTimer = setInterval(tick, 1000);
  }

  function renderExam(examState) {
    state.exam = examState;
    state.subjectId = examState.subject_id;
    const item = examState.item;

    shell(
      `
        <div class="exam-bar">
          <strong>Pregunta ${examState.index + 1} de ${examState.question_count}</strong>
          <span class="muted small">${examState.answered_count} respondidas</span>
          <span class="clock" id="clock">--:--</span>
        </div>
        <div class="card study-card">
          ${examBadge(item)}
          ${renderMarkdown(item.question_md)}
          <div class="answers">
            ${item.answers.map((answer) => `
              <button
                class="answer ${examState.selected_answer === answer.id ? "selected" : ""}"
                data-exam-answer="${escapeHtml(answer.id)}">
                ${renderMarkdown(answer.text_md)}
              </button>
            `).join("")}
          </div>
        </div>
        <div class="actions" style="margin-top:12px">
          <button class="btn secondary" id="prev" ${examState.index === 0 ? "disabled" : ""}>← Anterior</button>
          <button class="btn secondary" id="next" ${examState.index >= examState.question_count - 1 ? "disabled" : ""}>Siguiente →</button>
          <button class="btn" id="deliver">Entregar</button>
        </div>
      `,
      "Simulacro",
      home
    );

    root.querySelectorAll("[data-exam-answer]").forEach((button) => {
      button.onclick = () => saveExamAnswer(button.dataset.examAnswer);
    });
    document.getElementById("prev").onclick = () =>
      navigateExam(examState.index - 1);
    document.getElementById("next").onclick = () =>
      navigateExam(examState.index + 1);
    document.getElementById("deliver").onclick = () =>
      finishExam(true);
    startExamTimer(examState.expires_at);
  }

  async function saveExamAnswer(answerId) {
    try {
      const result = await api(
        `api/exams/${encodeURIComponent(state.sessionId)}/answer`,
        {
          method: "POST",
          body: {
            item_id: state.exam.item.id,
            answer_id: answerId,
          },
        }
      );
      state.exam.selected_answer = answerId;
      state.exam.answered_count = result.answered_count;
      renderExam(state.exam);
    } catch (error) {
      if (String(error?.message || error).toLowerCase().includes("expired")) {
        await finishExam(false);
        return;
      }
      showError(error);
    }
  }

  async function navigateExam(index) {
    try {
      const next = await api(
        `api/exams/${encodeURIComponent(state.sessionId)}/navigate`,
        {method: "POST", body: {index}}
      );
      renderExam(next);
    } catch (error) {
      showError(error);
    }
  }

  async function finishExam(confirmFirst) {
    if (
      confirmFirst
      && !window.confirm("¿Entregar el simulacro y ver la corrección?")
    ) {
      return;
    }
    clearExamTimer();
    loading("Corrigiendo simulacro…");
    try {
      const result = await api(
        `api/exams/${encodeURIComponent(state.sessionId)}/finish`,
        {method: "POST"}
      );
      renderExamResult(result);
    } catch (error) {
      showError(error);
    }
  }

  function renderExamResult(result) {
    const score = result.score || {};
    const review = (result.review || []).map((entry, index) => {
      const item = entry.item;
      const answerRows = item.answers.map((answer) => {
        let label = "";
        if (answer.id === item.correct_answer) label = "✓ correcta";
        else if (answer.id === entry.answer_id) label = "✗ tu respuesta";
        return `
          <div class="answer">
            ${renderMarkdown(answer.text_md)}
            ${label ? `<span class="muted small">${label}</span>` : ""}
          </div>
        `;
      }).join("");
      const status = entry.correct === true
        ? "Correcta"
        : entry.correct === false
          ? "Incorrecta"
          : "En blanco";
      return `
        <details class="card review">
          <summary>Pregunta ${index + 1} · ${status}</summary>
          ${examBadge(item)}
          ${renderMarkdown(item.question_md)}
          <div class="answers">${answerRows}</div>
          ${item.explanation_md ? `<hr>${renderMarkdown(item.explanation_md)}` : ""}
        </details>
      `;
    }).join("");

    shell(
      `
        <div class="card">
          <div class="stats">
            <div class="stat"><span class="muted small">Nota /10</span><strong>${Number(score.grade_10 || 0).toFixed(2)}</strong></div>
            <div class="stat"><span class="muted small">Correctas</span><strong>${score.correct || 0}</strong></div>
            <div class="stat"><span class="muted small">Incorrectas</span><strong>${score.incorrect || 0}</strong></div>
            <div class="stat"><span class="muted small">En blanco</span><strong>${score.blank || 0}</strong></div>
          </div>
          <p class="muted small">
            Penalización por fallo: ${Number(score.wrong_answer_penalty || 0)}
          </p>
          <button class="btn" id="home">Volver a asignaturas</button>
        </div>
        ${review}
      `,
      "Resultado del simulacro"
    );
    document.getElementById("home").onclick = home;
  }

  watchHomeAssistantTheme();
  home();
})();
