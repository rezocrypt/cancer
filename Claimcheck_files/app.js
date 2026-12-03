// Front-end for claimcheck/web/server.py.
// Three views (form -> run -> done) plus the library list.
// While a job runs, the page polls /api/status.

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const signed = (n, d = 1) => n == null ? "–" : (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(n).toFixed(d);
const reportUrl = (topic, download) => `/report/${encodeURIComponent(topic)}${download ? "?download=1" : ""}`;

let pollTimer = null;

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function show(view) {
  for (const v of ["form", "run", "done"]) $(`view-${v}`).hidden = v !== view;
  window.scrollTo({ top: 0 });
}

const VERDICT_WORDS = { supports: "supports", contradicts: "contradicts", inconclusive: "is inconclusive on" };

function verdictHtml(s) {
  if (!s) return "";
  if (s.verdict === "insufficient")
    return `<strong>Not enough evidence.</strong> Only ${s.rated} of ${s.screened} screened papers actually studied this. ` +
           `Try more papers or edit the query.`;
  return `The evidence <strong>${VERDICT_WORDS[s.verdict]}</strong> the claim. ` +
         `${s.sides.supports} of ${s.rated} relevant papers support it, ${s.sides.contradicts} contradict it ` +
         `(${s.rejected} off-topic papers screened out).`;
}

const scoreText = s => !s ? "–" : s.verdict === "insufficient" ? "N/A" : signed(s.weighted_stance);


// ---------- 1. Form + search plan ----------
// A moment after the claim stops changing, ask the LLM for a search plan and show it.
const DIRECTION_TEXT = { increases: "increases →", decreases: "decreases →", no_effect: "no effect on →" };
let plan = null, planFor = "", planTimer = null, planRequest = 0;

function setPlanStatus(text, busy = false) {
  $("plan-status").textContent = text;
  $("plan-status").classList.toggle("busy", busy);
  $("plan-status").hidden = false;
}

function schedulePlan() {
  clearTimeout(planTimer);
  const claim = $("claim").value.trim();
  if (claim === planFor) return;
  plan = null;
  $("plan-body").hidden = true;
  if (claim.length < 5) return setPlanStatus("Type a claim. The search plan appears here.");
  setPlanStatus("Waiting for you to finish typing");
  planTimer = setTimeout(() => makePlan(claim), 1000);
}

async function makePlan(claim) {
  const id = ++planRequest;
  setPlanStatus("Working out what to search for", true);
  try {
    const r = await api("/api/plan", { claim, model: $("model").value });
    if (id !== planRequest) return;  // a newer claim was typed meanwhile
    plan = r.plan; planFor = claim;
    $("plan-exposure").textContent = plan.exposure;
    $("plan-outcome").textContent = plan.outcome;
    $("plan-direction").textContent = DIRECTION_TEXT[plan.direction] || "→";
    $("query").value = r.query;
    $("plan-status").hidden = true;
    $("plan-body").hidden = false;
  } catch (ex) {
    if (id === planRequest) setPlanStatus(`${ex.message}. The plan will be made when you launch.`);
  }
}

$("claim").addEventListener("input", schedulePlan);
$("claim").addEventListener("blur", () => {
  const claim = $("claim").value.trim();
  if (claim.length >= 5 && claim !== planFor) { clearTimeout(planTimer); makePlan(claim); }
});

async function loadModels() {
  try {
    const { default: def, models } = await api("/api/models");
    $("model").innerHTML = models.map(m => `<option ${m === def ? "selected" : ""}>${esc(m)}</option>`).join("");
  } catch { $("model").innerHTML = `<option>gemma4:e2b</option>`; }
}

$("form").addEventListener("submit", async e => {
  e.preventDefault();
  const err = $("form-error");
  err.hidden = true;
  $("launch").disabled = true;
  const usePlan = plan && planFor === $("claim").value.trim();
  try {
    const state = await api("/api/run", {
      claim: $("claim").value,
      n: $("n").value,
      model: $("model").value,
      fresh: $("fresh").checked,
      plan: usePlan ? plan : null,
      query: usePlan ? $("query").value : "",
    });
    renderRun(state);
    show("run");
    poll();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    $("launch").disabled = false;
  }
});


// ---------- 2. Running ----------
const STAGE_TEXT = {
  plan: "Planning the search",
  collect: "Finding papers and screening out off-topic ones",
  rate: "Reading what each relevant paper found",
  results: "Weighing the evidence",
  report: "Building the report",
};
const COUNT_LABEL = { collect: "relevant found", rate: "read" };

function renderRun(s) {
  $("run-claim").textContent = s.claim;
  $("run-topic").textContent = s.topic || "…";

  const idx = s.stages.indexOf(s.stage);
  document.querySelectorAll("#stages li").forEach((li, i) => {
    li.classList.toggle("done", i < idx);
    li.classList.toggle("active", i === idx);
  });

  // The bar: real progress while collecting / rating, a sweeping line otherwise.
  const bar = $("bar").parentElement;
  const known = s.stage in COUNT_LABEL && s.total > 0;
  bar.classList.toggle("indeterminate", !known);
  $("bar").style.width = known ? `${(s.done / s.total) * 100}%` : "";
  $("readout-text").textContent = STAGE_TEXT[s.stage] || "Starting";
  $("readout-count").textContent = known ? `${s.done} / ${s.total} ${COUNT_LABEL[s.stage]}` : "";

  const tele = $("telemetry");
  const atBottom = tele.scrollHeight - tele.scrollTop - tele.clientHeight < 40;
  tele.innerHTML = s.log.map(l => `<span class="${l.kind}">${esc(l.time)}  ${esc(l.text)}</span>`).join("\n");
  if (atBottom) tele.scrollTop = tele.scrollHeight;
}

function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      const s = await api("/api/status");
      if (s.status === "running") { renderRun(s); poll(); }
      else if (s.status !== "idle") { renderRun(s); renderDone(s); loadTopics(); }
    } catch { poll(); }  // server busy or restarting: keep trying
  }, 800);
}

$("abort").addEventListener("click", async () => {
  $("abort").disabled = true;
  $("abort").textContent = "Stopping…";
  await api("/api/cancel", {}).catch(() => {});
});


// ---------- 3. Done ----------
function renderDone(s) {
  $("abort").disabled = false;
  $("abort").textContent = "Abort";
  $("done-claim").textContent = s.claim;

  const ok = s.status === "done";
  $("done-eyebrow").textContent = ok ? `Complete · ${s.topic}` : s.status === "cancelled" ? "Stopped" : "Something went wrong";
  $("done-score").textContent = ok ? scoreText(s.summary) : "—";
  $("done-score").parentElement.hidden = !ok;
  $("done-text").innerHTML = ok ? verdictHtml(s.summary)
    : s.status === "cancelled" ? "Stopped. Papers and ratings so far are saved; launch the same claim again to continue."
    : esc(s.error);

  $("open-report").hidden = $("download-report").hidden = !ok;
  if (ok) {
    $("open-report").href = reportUrl(s.topic);
    $("download-report").href = reportUrl(s.topic, true);
  }
  show("done");
}

$("again").addEventListener("click", () => { show("form"); $("claim").focus(); });


// ---------- 4. Library ----------
async function loadTopics() {
  const topics = await api("/api/topics").catch(() => []);
  $("topics-empty").hidden = topics.length > 0;
  $("topics").innerHTML = topics.map(t => {
    const s = t.summary;
    const meta = [
      t.exposure && `${t.exposure} → ${t.outcome}`,
      `${t.papers} relevant`,
      t.rejected ? `${t.rejected} screened out` : null,
      s?.verdict === "insufficient" ? "not enough evidence" : null,
      t.model,
    ].filter(Boolean).map(esc).join(" · ");
    const links = t.has_report
      ? `<a href="${reportUrl(t.name)}" target="_blank" rel="noopener">Open</a><a href="${reportUrl(t.name, true)}">Download</a>`
      : "";
    return `<li>
      <div><div class="topic-claim">${esc(t.claim)}</div><div class="topic-meta">${meta}</div></div>
      <div class="topic-score">${scoreText(s)}</div>
      <div class="topic-actions">${links}
        <button type="button" data-claim="${esc(t.claim)}">Add papers</button>
      </div>
    </li>`;
  }).join("");
}

// "Add papers" fills the form with that claim, so Launch adds more papers to it.
$("topics").addEventListener("click", e => {
  const b = e.target.closest("button[data-claim]");
  if (!b) return;
  $("claim").value = b.dataset.claim;
  $("fresh").checked = false;
  show("form");
  schedulePlan();
  $("n").focus();
});


// ---------- Starfield ----------
function drawStars() {
  const c = $("stars"), dpr = window.devicePixelRatio || 1;
  c.width = innerWidth * dpr; c.height = innerHeight * dpr;
  const ctx = c.getContext("2d");
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;  // same sky every time
  const count = Math.round((innerWidth * innerHeight) / 5000);
  for (let i = 0; i < count; i++) {
    const r = rand() < 0.92 ? 0.5 : 1.1;
    ctx.globalAlpha = 0.15 + rand() * 0.55;
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(rand() * c.width, rand() * c.height * 0.85, r * dpr, 0, Math.PI * 2);
    ctx.fill();
  }
}


// ---------- Start ----------
(async function init() {
  drawStars();
  addEventListener("resize", drawStars);
  loadModels();
  loadTopics();

  const s = await api("/api/status").catch(() => ({ status: "idle" }));
  if (s.status === "running") { renderRun(s); show("run"); poll(); }
  else show("form");
})();
