import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, home, readTextFile, writeTextFile, exec, checking } from "herdr";

const REFRESH_MS = 120_000;
const KEYS_ON = "dev";
const OPENCODE_AUTH = ".pi/agent/auth.json";
const CURSOR_AUTH = ".config/cursor/auth.json";
const VIBE_ENV = ".vibe/.env";
const VIBE_CONFIG = ".vibe/config.toml";
const MISTRAL_API = "https://api.mistral.ai/v1";
const DEEPSEEK_ENV = ".config/deepseek/env";
const OPENROUTER_ENV = ".config/openrouter/env";
// Matches the cursor-agent build that sends this header (2026.12.02-5c6ebdc).
const CURSOR_CLIENT = "cli-2026.12.02-5c6ebdc";
const CURSOR_SECRET = ["service", "cursor-credentials", "account", "cursor-user"];
const CURSOR_SECRET_LABEL = "Cursor CLI credentials (cursor)";

const pct = (value) => Math.max(0, Math.min(100, Number(value) || 0));

// Access token from a refresh, for this process only until it is saved.
let cursorBearer = "";

const MISTRAL_PLANS = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Student", TEAM: "Team" };

function ago(ms) {
  if (!ms) return "?";
  const minutes = Math.round((ms - Date.now()) / 60_000);
  if (minutes <= 0) return "soon";
  if (minutes < 90) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

function clock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function stamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(ms)}`;
}

function jwtExp(token) {
  try {
    const body = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = body + "=".repeat((4 - (body.length % 4)) % 4);
    return Number(JSON.parse(atob(padded))?.exp) || 0;
  } catch {
    return 0;
  }
}

function epochMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function namedPercent(obj, key) {
  if (!obj || obj[key] == null || obj[key] === "") return null;
  const n = Number(obj[key]);
  return Number.isFinite(n) ? pct(n) : null;
}

function includedPercent(used) {
  const direct = namedPercent(used, "totalPercentUsed");
  if (direct != null) return direct;
  const limit = Number(used?.limit);
  const included = Number(used?.includedSpend);
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(included)) return pct((100 * included) / limit);
  return 0;
}

function money(n, currency = "USD") {
  const v = Number(n);
  if (!Number.isFinite(v)) return "?";
  const abs = Math.abs(v);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const s = v.toFixed(digits);
  if (currency === "USD") return `$${s}`;
  if (currency === "CNY") return `¥${s}`;
  return `${s} ${currency}`;
}

function gauge(t, value, limited) {
  const color = limited ? t.blocked : value >= 90 ? t.blocked : value >= 70 ? t.working : t.accent;
  return div()
    .h(6)
    .w("100%")
    .rounded(3)
    .bg(t.raised)
    .child(div().h(6).rounded(3).bg(color).w(`${value}%`));
}

async function maybeText(path) {
  try {
    return (await readTextFile(path)) || "";
  } catch {
    return "";
  }
}

async function readAuth(root, path) {
  const text = await readTextFile(`${root}/${path}`);
  if (!text) throw new Error(`missing ~/${path}`);
  return JSON.parse(text);
}

function envValue(text, name) {
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0 || trimmed.slice(0, eq).trim() !== name) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return "";
}

async function errorDetail(res) {
  try {
    const body = await res.json();
    const msg = body?.message || body?.error?.message || (typeof body?.error === "string" ? body.error : "");
    return msg ? `: ${String(msg).replace(/\s+/g, " ").slice(0, 120)}` : "";
  } catch {
    return "";
  }
}

// secret-tool prints the secret on stdout. Callers must not put that string in the UI.
async function lookupSecret(pairs) {
  const r = await exec("secret-tool", ["lookup", ...pairs], { timeout: 15_000 });
  if (r.code !== 0) return "";
  return String(r.stdout ?? "").replace(/\r?\n$/, "");
}

async function remoteJson(script) {
  const r = await exec("sh", ["-c", script], { on: KEYS_ON, timeout: 45_000 });
  const out = String(r.stdout ?? "").trim();
  if (r.code !== 0) {
    const err = String(r.stderr ?? "").trim() || out || `exit ${r.code}`;
    throw new Error(err.split("\n").pop());
  }
  if (!out) throw new Error("empty response");
  try {
    return JSON.parse(out);
  } catch {
    throw new Error("bad json");
  }
}

async function readGo(root) {
  const auth = await readAuth(root, OPENCODE_AUTH);
  const key = auth["opencode-go"]?.key;
  if (!key) throw new Error("no opencode-go key");
  const res = await fetch("https://opencode.ai/zen/go/v1/usage", {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
  });
  // A key with no Go subscription is refused with 403. That is an empty plan, not a failed poll.
  if (res.status === 403) return { inactive: "no subscription" };
  if (!res.ok) throw new Error(`opencode.ai ${res.status}${await errorDetail(res)}`);
  const usage = (await res.json())?.usage ?? {};
  const meter = (m) => ({
    value: pct(m?.percent),
    limited: m?.status === "rate-limited",
    resetsAt: Date.parse(m?.resetsAt) || 0,
  });
  return { rolling: meter(usage.rolling), weekly: meter(usage.weekly), monthly: meter(usage.monthly) };
}

function cursorHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
    "connect-protocol-version": "1",
    "x-cursor-client-type": "cli",
    "x-cursor-client-version": CURSOR_CLIENT,
    "x-ghost-mode": "true",
  };
}

function cursorTokenFields(auth, access, refresh) {
  const next = { ...auth };
  if ("access_token" in auth && !("accessToken" in auth)) next.access_token = access;
  else next.accessToken = access;
  if ("refresh_token" in auth && !("refreshToken" in auth)) next.refresh_token = refresh;
  else next.refreshToken = refresh;
  return next;
}

// auth.json on this machine only records storedIn. The CLI item is the secret above.
async function loadCursorAuth(root) {
  const path = `${root}/${CURSOR_AUTH}`;
  const raw = await readTextFile(path);
  if (!raw) throw new Error(`missing ~/${CURSOR_AUTH}`);
  const file = JSON.parse(raw);
  const fileToken = file.accessToken || file.access_token || "";
  const fileRefresh = file.refreshToken || file.refresh_token || "";
  if (fileToken || fileRefresh) return { auth: file, raw, source: "file", path };
  if (file.storedIn === "os-secret-store") {
    const secret = await lookupSecret(CURSOR_SECRET);
    if (!secret) throw new Error("cursor login is in the secret store but could not be read");
    let auth;
    try {
      auth = JSON.parse(secret);
    } catch {
      throw new Error("cursor secret store item is not json");
    }
    if (!auth || typeof auth !== "object") throw new Error("cursor secret store item is not json");
    return { auth, raw: secret, source: "secret", path };
  }
  throw new Error("no cursor access token, run cursor-agent login");
}

async function persistCursorTokens(loaded, access, refresh) {
  const next = cursorTokenFields(loaded.auth, access, refresh);
  const text = JSON.stringify(next, null, 2) + "\n";
  if (loaded.source === "file") {
    await writeTextFile(loaded.path, text, loaded.raw);
  } else {
    const tmp = `${home()}/.config/cursor/.herdr-auth-update`;
    const existing = await readTextFile(tmp);
    await writeTextFile(tmp, text, existing);
    await exec("chmod", ["600", tmp]);
    const r = await exec("sh", [
      "-c",
      'secret-tool store --label "$1" service cursor-credentials account cursor-user < "$2"',
      "sh",
      CURSOR_SECRET_LABEL,
      tmp,
    ]);
    await exec("rm", ["-f", tmp]);
    if (r.code !== 0) throw new Error("could not save the refreshed cursor login");
  }
  loaded.auth = next;
  loaded.raw = text;
}

async function refreshCursor(loaded) {
  const auth = loaded.auth;
  const refresh = auth.refreshToken || auth.refresh_token || "";
  const exp = jwtExp(auth.accessToken || auth.access_token || "") * 1000;
  if (!refresh || refresh.startsWith("session_rt_")) {
    throw new Error(exp ? `login expired ${stamp(exp)}, run cursor-agent login` : "login expired, run cursor-agent login");
  }
  const res = await fetch("https://api2.cursor.sh/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh }),
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok || body.shouldLogout || !body.access_token) {
    throw new Error("login expired, run cursor-agent login");
  }
  cursorBearer = body.access_token;
  const nextRefresh = body.refresh_token || refresh;
  if (nextRefresh !== refresh) await persistCursorTokens(loaded, body.access_token, nextRefresh);
  return cursorBearer;
}

async function cursorAccessToken(loaded) {
  const auth = loaded.auth;
  const stored = cursorBearer || auth.accessToken || auth.access_token || "";
  if (!stored) throw new Error("no cursor access token, run cursor-agent login");
  const exp = jwtExp(stored) * 1000;
  if (!exp || exp > Date.now() + 60_000) {
    cursorBearer = stored;
    return stored;
  }
  return refreshCursor(loaded);
}

async function cursorCall(token, method) {
  const res = await fetch(`https://api2.cursor.sh/aiserver.v1.DashboardService/${method}`, {
    method: "POST",
    headers: cursorHeaders(token),
    body: "{}",
  });
  if (res.status === 401) {
    const err = new Error("login expired, run cursor-agent login");
    err.unauthorized = true;
    throw err;
  }
  if (!res.ok) throw new Error(`cursor.sh ${method} ${res.status}${await errorDetail(res)}`);
  return res.json();
}

function cursorView(period, info) {
  if (period?.enabled === false) return { inactive: period.displayMessage || "usage unavailable" };
  const used = period?.planUsage ?? {};
  const value = includedPercent(used);
  const api = namedPercent(used, "apiPercentUsed");
  const auto = namedPercent(used, "autoPercentUsed");
  const plan = info?.planInfo ?? {};
  return {
    plan: plan.planName || "Cursor",
    price: plan.price || "",
    value,
    api,
    // A unified allowance repeats the total as the auto pool and omits the API pool.
    auto: auto != null && (api != null || auto !== value) ? auto : null,
    resetsAt: epochMs(period?.billingCycleEnd || plan.billingCycleEnd),
  };
}

async function readCursor(root) {
  const loaded = await loadCursorAuth(root);
  let token = await cursorAccessToken(loaded);
  const load = async () => {
    const period = await cursorCall(token, "GetCurrentPeriodUsage");
    let info = null;
    try {
      info = await cursorCall(token, "GetPlanInfo");
    } catch (err) {
      if (err?.unauthorized) throw err;
    }
    return cursorView(period, info);
  };
  try {
    return await load();
  } catch (err) {
    if (!err?.unauthorized) throw err;
    cursorBearer = "";
    token = await refreshCursor(loaded);
    return load();
  }
}

function mistralBase(configText) {
  const bases = [...String(configText).matchAll(/api_base\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  const picked = bases.find((base) => /mistral\.ai/i.test(base)) || MISTRAL_API;
  return picked.replace(/\/$/, "");
}

function mistralPlan(name) {
  const key = String(name || "").trim().toUpperCase();
  return MISTRAL_PLANS[key] || String(name || "").trim();
}

function budgetMeter(budget) {
  if (!budget || !(Number(budget.initial_budget) > 0)) return null;
  const value = pct(budget.usage_percentage);
  return {
    value,
    limited: value >= 100 && budget.payg_enabled !== true,
    resetsAt: Date.parse(budget.reset_at) || 0,
  };
}

async function mistralKey(root) {
  const fromEnv = envValue(await maybeText(`${root}/${VIBE_ENV}`), "MISTRAL_API_KEY");
  if (fromEnv && fromEnv !== "vibe-cli-oidc") return fromEnv;
  const fromRing = await lookupSecret(["service", "ai.mistral.vibe", "username", "MISTRAL_API_KEY"]);
  if (fromRing && fromRing !== "vibe-cli-oidc") return fromRing;
  const legacy = await lookupSecret(["service", "vibe", "username", "MISTRAL_API_KEY"]);
  if (legacy && legacy !== "vibe-cli-oidc") return legacy;
  try {
    const auth = await readAuth(root, OPENCODE_AUTH);
    const row = auth.mistral;
    const key = row?.key || row?.apiKey || "";
    if (key && key !== "vibe-cli-oidc") return key;
  } catch {
    // pi auth is optional. Vibe's env, then its keyring, is the usual source.
  }
  if (fromEnv === "vibe-cli-oidc") return { oidc: true };
  return "";
}

async function readMistral(root) {
  const key = await mistralKey(root);
  if (key?.oidc) return { inactive: "browser sign-in" };
  if (!key) return { inactive: "no API key" };
  const base = mistralBase(await maybeText(`${root}/${VIBE_CONFIG}`));
  const headers = {
    "x-api-key": key,
    authorization: `Bearer ${key}`,
    accept: "application/json",
  };
  const [budgetRes, subRes] = await Promise.all([
    fetch(`${base}/billing/budget`, { headers }),
    fetch(`${base}/billing/subscription`, { headers }),
  ]);
  if (budgetRes.status === 403) return { inactive: "no usage access" };
  if (budgetRes.status === 401) throw new Error("unauthorized");
  if (!budgetRes.ok) throw new Error(`api.mistral.ai ${budgetRes.status}${await errorDetail(budgetRes)}`);
  const budget = await budgetRes.json();
  let plan = "";
  if (subRes.ok) {
    try {
      plan = mistralPlan((await subRes.json())?.plan_name);
    } catch {
      plan = "";
    }
  }
  const vibe = budgetMeter(budget?.vibe_budget);
  const api = budgetMeter(budget?.api_budget);
  if (!vibe && !api) return { inactive: plan ? `${plan}, no allowance` : "no allowance" };
  return { plan, vibe, api };
}

async function readDeepseek() {
  const data = await remoteJson(`
set -e
f="$HOME/${DEEPSEEK_ENV}"
test -f "$f" || { echo "missing ~/${DEEPSEEK_ENV}" >&2; exit 2; }
set -a; . "$f"; set +a
test -n "$DEEPSEEK_API_KEY" || { echo "no DEEPSEEK_API_KEY" >&2; exit 2; }
curl -sS --max-time 30 -H "Authorization: Bearer $DEEPSEEK_API_KEY" -H "Accept: application/json" \
  "https://api.deepseek.com/user/balance"
`);
  const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
  const pick = infos.find((b) => b?.currency === "USD") || infos[0];
  if (!pick) throw new Error("no balance");
  return {
    available: Boolean(data?.is_available),
    currency: String(pick.currency || "USD"),
    total: Number(pick.total_balance),
    granted: Number(pick.granted_balance),
    topped: Number(pick.topped_up_balance),
  };
}

async function readOpenrouter() {
  const data = await remoteJson(`
set -e
f="$HOME/${OPENROUTER_ENV}"
test -f "$f" || { echo "missing ~/${OPENROUTER_ENV} (OPENROUTER_API_KEY=…)" >&2; exit 2; }
set -a; . "$f"; set +a
test -n "$OPENROUTER_API_KEY" || { echo "no OPENROUTER_API_KEY" >&2; exit 2; }
export OPENROUTER_MANAGEMENT_API_KEY="\${OPENROUTER_MANAGEMENT_API_KEY:-\$OPENROUTER_API_KEY}"
python3 <<'PY'
import json, os, urllib.error, urllib.request

def get(url, key):
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(body)
        except Exception:
            payload = {"error": {"message": body[:200]}}
        return e.code, payload

key = os.environ["OPENROUTER_API_KEY"]
mgmt = os.environ.get("OPENROUTER_MANAGEMENT_API_KEY") or key
key_status, key_body = get("https://openrouter.ai/api/v1/key", key)
credits_status, credits_body = get("https://openrouter.ai/api/v1/credits", mgmt)
print(json.dumps({
    "key_status": key_status,
    "key": key_body,
    "credits_status": credits_status,
    "credits": credits_body,
}))
PY
`);
  if (data.key_status !== 200) {
    const msg = data?.key?.error?.message || `key ${data.key_status}`;
    throw new Error(msg);
  }
  const keyData = data?.key?.data ?? data?.key ?? {};
  const limit = keyData.limit == null ? null : Number(keyData.limit);
  const remaining = keyData.limit_remaining == null ? null : Number(keyData.limit_remaining);
  const budget = keyData.effective_budget || null;
  let credits = null;
  if (data.credits_status === 200) {
    const c = data?.credits?.data ?? {};
    const total = Number(c.total_credits);
    const used = Number(c.total_usage);
    if (Number.isFinite(total) && Number.isFinite(used)) {
      credits = { total, used, left: total - used };
    }
  }
  let cap = null;
  if (limit != null && Number.isFinite(limit) && limit > 0 && remaining != null && Number.isFinite(remaining)) {
    const used = Math.max(0, limit - remaining);
    cap = {
      limit,
      remaining,
      value: pct((used / limit) * 100),
      limited: remaining <= 0,
      resetsAt: budget?.resets_at ? Date.parse(budget.resets_at) || 0 : 0,
    };
  }
  return {
    credits,
    creditsError: data.credits_status === 200 ? null : data?.credits?.error?.message || `credits ${data.credits_status}`,
    cap,
    budget: budget
      ? {
          spend: Number(budget.spend_usd),
          limit: Number(budget.limit_usd),
          remaining: Number(budget.remaining_usd),
          resetsAt: budget.resets_at ? Date.parse(budget.resets_at) || 0 : 0,
          interval: String(budget.reset_interval || ""),
        }
      : null,
  };
}

export default class UsagePanel extends View {
  init(_props, cx) {
    this.go = null;
    this.cursor = null;
    this.mistral = null;
    this.deepseek = null;
    this.openrouter = null;
    this.problems = [];
    this.loaded = 0;
    this.loading = false;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const root = home();
        const [go, cursor, mistral, deepseek, openrouter] = await Promise.allSettled([
          readGo(root),
          readCursor(root),
          readMistral(root),
          readDeepseek(),
          readOpenrouter(),
        ]);
        const problems = [];
        if (go.status === "fulfilled") this.go = go.value;
        else problems.push(`OpenCode Go: ${go.reason?.message ?? go.reason}`);
        if (cursor.status === "fulfilled") this.cursor = cursor.value;
        else problems.push(`Cursor: ${cursor.reason?.message ?? cursor.reason}`);
        if (mistral.status === "fulfilled") this.mistral = mistral.value;
        else problems.push(`Mistral: ${mistral.reason?.message ?? mistral.reason}`);
        if (deepseek.status === "fulfilled") this.deepseek = deepseek.value;
        else problems.push(`DeepSeek: ${deepseek.reason?.message ?? deepseek.reason}`);
        if (openrouter.status === "fulfilled") this.openrouter = openrouter.value;
        else problems.push(`OpenRouter: ${openrouter.reason?.message ?? openrouter.reason}`);
        this.problems = problems;
        this.loaded = Date.now();
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  meter(t, label, meter) {
    return v_flex()
      .gap(2)
      .child(
        h_flex()
          .justify_between()
          .w("100%")
          .child(div().text_color(t.muted).child(label))
          .child(
            div()
              .text_color(meter.limited ? t.blocked : t.foreground)
              .font_semibold()
              .child(meter.limited ? "limited" : `${Math.round(meter.value)}%`),
          ),
      )
      .child(gauge(t, meter.value, meter.limited))
      .child(div().text_size(10).text_color(t.dim).child(`resets ${ago(meter.resetsAt)}`));
  }

  card(t, title, subtitle, children) {
    return v_flex()
      .gap(6)
      .p(9)
      .rounded(8)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .child(
        h_flex()
          .justify_between()
          .w("100%")
          .gap(8)
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(title))
          .when(Boolean(subtitle), (el) =>
            el.child(div().text_size(11).text_color(t.dim).child(subtitle)),
          ),
      )
      .children(children);
  }

  render(_cx) {
    const t = theme();
    const go = this.go;
    const cursor = this.cursor;
    const mistral = this.mistral;
    const deepseek = this.deepseek;
    const openrouter = this.openrouter;
    const stale = (label) => div().text_size(10.5).text_color(t.blocked).child(label);
    const pools = [];
    if (cursor && !cursor.inactive) {
      if (cursor.api != null) pools.push(`API ${Math.round(cursor.api)}%`);
      if (cursor.auto != null) pools.push(`Auto ${Math.round(cursor.auto)}%`);
    }

    return v_flex()
      .size_full()
      .bg(t.chrome)
      .p(10)
      .gap(8)
      .text_size(11.8)
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .justify_between()
          .w("100%")
          .child(div().text_size(12).font_semibold().text_color(t.muted).child("Usage"))
          .child(
            div()
              .id("refresh")
              .text_size(10.5)
              .text_color(t.dim)
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => this.refresh(cx))
              .child(this.loaded ? `refreshed ${clock(this.loaded)}` : "loading"),
          ),
      )
      .when(Boolean(go?.inactive), (el) => el.child(this.card(t, "OpenCode Go", go.inactive, [])))
      .when(Boolean(go && !go.inactive), (el) =>
        el.child(
          this.card(t, "OpenCode Go", "monthly plan", [
            this.meter(t, "5 hours", go.rolling),
            this.meter(t, "week", go.weekly),
            this.meter(t, "month", go.monthly),
          ]),
        ),
      )
      .when(Boolean(cursor?.inactive), (el) => el.child(this.card(t, "Cursor", cursor.inactive, [])))
      .when(Boolean(cursor && !cursor.inactive), (el) =>
        el.child(
          this.card(
            t,
            `Cursor ${cursor.plan}`,
            cursor.price,
            [
              this.meter(t, "included usage", {
                value: cursor.value,
                limited: cursor.value >= 100,
                resetsAt: cursor.resetsAt,
              }),
              pools.length
                ? h_flex()
                    .gap(12)
                    .children(pools.map((label) => div().text_size(10.5).text_color(t.dim).child(label)))
                : null,
            ].filter(Boolean),
          ),
        ),
      )
      .when(Boolean(mistral?.inactive), (el) => el.child(this.card(t, "Mistral", mistral.inactive, [])))
      .when(Boolean(mistral && !mistral.inactive), (el) =>
        el.child(
          this.card(
            t,
            "Mistral",
            mistral.plan,
            [mistral.vibe ? this.meter(t, "Vibe", mistral.vibe) : null, mistral.api ? this.meter(t, "API", mistral.api) : null].filter(
              Boolean,
            ),
          ),
        ),
      )
      .when(Boolean(deepseek), (el) =>
        el.child(
          this.card(t, "DeepSeek", deepseek.available ? "platform" : "unavailable", [
            h_flex()
              .justify_between()
              .w("100%")
              .child(div().text_color(t.muted).child("balance"))
              .child(
                div()
                  .font_semibold()
                  .text_color(deepseek.available ? t.foreground : t.blocked)
                  .child(money(deepseek.total, deepseek.currency)),
              ),
            h_flex()
              .gap(12)
              .child(
                div()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(`topped ${money(deepseek.topped, deepseek.currency)}`),
              )
              .child(
                div()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(`granted ${money(deepseek.granted, deepseek.currency)}`),
              ),
            div().text_size(10).text_color(t.dim).child(`keys on ${KEYS_ON}`),
          ]),
        ),
      )
      .when(Boolean(openrouter), (el) => {
        const or = openrouter;
        const kids = [];
        if (or.credits) {
          kids.push(
            h_flex()
              .justify_between()
              .w("100%")
              .child(div().text_color(t.muted).child("credits left"))
              .child(div().font_semibold().text_color(t.foreground).child(money(or.credits.left))),
          );
          kids.push(
            h_flex()
              .gap(12)
              .child(div().text_size(10.5).text_color(t.dim).child(`used ${money(or.credits.used)}`))
              .child(div().text_size(10.5).text_color(t.dim).child(`bought ${money(or.credits.total)}`)),
          );
        } else if (or.creditsError) {
          kids.push(div().text_size(10.5).text_color(t.dim).child(`credits: ${or.creditsError}`));
        }
        if (or.cap) {
          kids.push(
            this.meter(t, "key spend cap", {
              value: or.cap.value,
              limited: or.cap.limited,
              resetsAt: or.cap.resetsAt,
            }),
          );
          kids.push(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(`${money(or.cap.remaining)} of ${money(or.cap.limit)} left`),
          );
        }
        if (or.budget && Number.isFinite(or.budget.limit) && or.budget.limit > 0) {
          const usedPct = pct((or.budget.spend / or.budget.limit) * 100);
          kids.push(
            this.meter(t, or.budget.interval ? `${or.budget.interval} budget` : "budget", {
              value: usedPct,
              limited: or.budget.remaining <= 0,
              resetsAt: or.budget.resetsAt,
            }),
          );
        }
        kids.push(div().text_size(10).text_color(t.dim).child(`keys on ${KEYS_ON}`));
        const subtitle = or.credits ? money(or.credits.left) : "pay as you go";
        return el.child(this.card(t, "OpenRouter", subtitle, kids));
      })
      .when(this.problems.length > 0, (el) =>
        el.child(v_flex().gap(2).children(this.problems.map(stale))),
      );
  }
}
