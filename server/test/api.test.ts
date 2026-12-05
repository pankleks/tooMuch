import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/index.js";
import { localDate } from "../src/clock.js";
import { weekdayOf } from "../src/store.js";

let dir: string;
process.env.VITEST = "true";
process.env.ADMIN_PASSWORD = "test-admin";

describe("api", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "st-"));
    process.env.DATA_DIR = dir;
    process.env.DIST_DIR = join(dir, "dist");
    app?.close?.().catch(() => {});
    app = await buildApp();
  });

  it("updates and validates activity counting settings", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "idle-settings" } });
    const { device_id, token } = reg.json();
    const headers = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const url = `/api/admin/devices/${device_id}`;
    const updated = await app.inject({ method: "PUT", url, headers,
      payload: { count_only_active: false, idle_threshold_sec: 60 } });
    expect(updated.statusCode).toBe(200);
    const config = await app.inject({ method: "GET", url: `/api/config/${device_id}`, headers: { "x-device-token": token } });
    expect(config.json()).toMatchObject({ count_only_active: false, idle_threshold_sec: 60 });
    for (const payload of [{ count_only_active: "false" }, { idle_threshold_sec: "60" }, { idle_threshold_sec: 29 }]) {
      expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(400);
    }
  });

  it("does not let an unfinished body block another write", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const parsing = new Promise<void>(resolve => { started = resolve; });
    app.addHook("preParsing", async (req, _reply, payload) => {
      if (req.headers["x-test-slow-body"]) {
        started();
        await gate;
      }
      return payload;
    });
    const slow = app.inject({ method: "POST", url: "/api/register",
      headers: { "x-test-slow-body": "true" }, payload: { hostname: "slow" } });
    // Start the lazy injection before waiting for its parsing hook.
    const slowResponse = slow.then(response => response);
    await parsing;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        app.inject({ method: "POST", url: "/api/register", payload: { hostname: "fast" } }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("write blocked by unfinished body")), 1000);
        }),
      ]);
      expect(response.statusCode).toBe(200);
    } finally {
      clearTimeout(timer);
      release();
      await slowResponse;
    }
  });

  it("serves the responsive admin tabs and installable PWA shell", async () => {
    const page = await app.inject({ method: "GET", url: "/admin" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("id=\"list\"");
    expect(page.body).toContain("<h1>tooMuch</h1>");
    expect(page.body).toMatch(/class="muted app-version"[^>]*>v\d+\.\d+\.\d+</);
    expect(page.body).not.toContain("parent panel");
    expect(page.body).not.toContain("id=\"install-app\"");
    expect(page.body).toContain("manifest.webmanifest");
    expect(page.body).toContain("src=\"/admin-static/icons/icon-192.png\"");
    expect(page.body).toContain('aria-label="Refresh devices"');
    expect(page.body).toMatch(/<span id="status"[^>]*><\/span>\s*<button id="refresh"/);
    expect(page.body).toContain('.header-brand{display:flex;align-items:center;gap:12px;flex:1;min-width:0}');
    expect(page.body).toContain('.device-detail{border:0;border-radius:0;padding:0;margin:12px 0;background:transparent}');
    expect(page.body).toContain('.action-row [data-act="daily-bonus"]{width:auto;min-width:68px;flex:0 0 auto;padding-inline:16px}');
    expect(page.body).toMatch(/id="refresh"[^>]*>[\s\S]*?<\/button>\s*<button id="open-installer"/);
    expect(page.body).toContain('id="open-installer" type="button" class="icon-button" aria-label="Client Installer" title="Client Installer"');
    expect(page.body).not.toContain('<button id="open-installer">Client Installer</button>');
    expect(page.body).toContain("max-width:760px");
    expect(page.body.match(/data-act="copy-command"/g)).toHaveLength(3);
    expect(page.body).toContain('id="installer-cmd" data-copy-source');
    expect(page.body).not.toContain('aria-label="Device status legend"');
    expect(page.body).toContain(".tabs{flex-wrap:wrap;overflow:visible");
    expect(page.body).toContain('.action-row [data-act="rename"]{margin-left:auto}');
    expect(page.body).not.toContain("#list>.card{border-top:0}");
    expect(page.body).toContain(".tab.locked.active{border-color:#7db8ff;background:#482427}");

    const adminScript = await app.inject({ method: "GET", url: "/admin-static/admin.js" });
    expect(adminScript.statusCode).toBe(200);
    expect(adminScript.body).toContain("History");
    expect(adminScript.body).toContain("Config");
    expect(adminScript.body).not.toContain("beforeinstallprompt");
    expect(adminScript.body).not.toContain("formatTimeAgo");
    expect(adminScript.body).not.toContain("seen:");
    expect(adminScript.body).not.toContain("class=\"badge lock\"");
    expect(adminScript.body).toContain('aria-label="${lockLabel}"');
    expect(adminScript.body).toContain('aria-label="Send message to child"');
    expect(adminScript.body).toContain('data-act="save" aria-label="Save days" title="Save days"');
    expect(adminScript.body).not.toContain('data-act="save">Save days</button>');
    expect(adminScript.body).toContain('if (currentPanel === "config" && panel !== "config") discardConfigDraft()');
    expect(adminScript.body).toContain('if (renderedDeviceId && renderedDeviceId !== nextDeviceId) drafts.delete(renderedDeviceId)');
    expect(adminScript.body).toContain('drafts.delete(d.device_id)');
    expect(adminScript.body).toContain('class="row usage-row"');
    expect(adminScript.body).toContain('class="bar" role="img" aria-label="${remainingAriaLabel}"');
    expect(adminScript.body).toContain('class="bar-label" aria-hidden="true">${esc(remainingLabel)}');
    expect(adminScript.body).toContain('const remainingToday = remainingMinutes(todayMode, todayQuota, usedToday)');
    expect(adminScript.body).toContain('const remainingLabel = remainingToday === null ? "—" : formatMinutes(remainingToday)');
    expect(adminScript.body).not.toContain('`${formatMinutes(remainingToday)} left`');
    expect(adminScript.body).toContain('card.className = "card device-detail"');
    expect(adminScript.body).not.toContain('class="usage-label"');
    expect(adminScript.body).toContain('title="Used today: ${formatMinutes(usedToday)}"');
    expect(adminScript.body).toContain('title="${onWindowDay ? "Allowed today" : "Limit today"}: ${esc(formatQuota(todayQuota ?? "?"))}"');
    expect(adminScript.body).toContain("async function copyTextToClipboard(text)");
    expect(adminScript.body).toContain('button.setAttribute("aria-label", "Copied to clipboard")');
    expect(adminScript.body).toContain('import { messageSummary, updateLiveDetails } from "./live-details.js"');
    expect(adminScript.body).not.toContain("devices: ${devices.length}");
    expect(adminScript.body).toContain('recentMessageElement.title = recentMessages.map');
    expect(adminScript.body).toContain('Client version: ${d.client_version ? `v${d.client_version}` : "not reported"}');
    expect(adminScript.body).toContain('await refresh(true, document.activeElement === button');
    expect(adminScript.body).toContain('if (forceDetailRefresh || !document.querySelector("#list :focus"))');
    expect(adminScript.body).toContain('aria-label="Delete device"');
    expect(adminScript.body).toContain('data-act="rename" aria-label="Rename device"');
    expect(adminScript.body).toMatch(/data-act="message"[\s\S]*data-act="daily-bonus" data-minutes="15"[\s\S]*data-act="rename"/);
    expect(adminScript.body).not.toContain("[15,30,60]");
    expect(adminScript.body).not.toContain("data-minutes=\"${minutes}\"");
    expect(adminScript.body).not.toContain("Extra time today:");
    expect(adminScript.body).not.toContain("Adds to today's daily limit only");
    expect(adminScript.body).toContain('/name`, {');
    expect(adminScript.body).toContain('(d.force_lock ? " locked" : "")');
    expect(adminScript.body).toContain("currentDevice.force_lock = updated.config.force_lock");
    expect(adminScript.body).toContain('lockButton.setAttribute("aria-label", label)');
    expect(adminScript.body).toContain('data-act="daily-bonus"');

    const manifest = await app.inject({ method: "GET", url: "/admin-static/manifest.webmanifest" });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");
    expect(manifest.json().display).toBe("standalone");
    expect(manifest.json().icons.some((icon: { purpose?: string }) => icon.purpose === "maskable")).toBe(true);
    for (const iconPath of ["icon-192.png", "icon-512.png", "icon-512-maskable.png", "apple-touch-icon.png"]) {
      const icon = await app.inject({ method: "GET", url: `/admin-static/icons/${iconPath}` });
      expect(icon.statusCode).toBe(200);
    }

    const worker = await app.inject({ method: "GET", url: "/service-worker.js" });
    expect(worker.statusCode).toBe(200);
    expect(worker.headers["service-worker-allowed"]).toBe("/");
    expect(worker.body).toContain("url.pathname.startsWith(\"/api/\")");
  });

  it("register -> config 304/200 -> heartbeat -> overview", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "DESKTOP-JAS" } });
    expect(reg.statusCode).toBe(200);
    const { device_id, token } = reg.json();
    expect(device_id).toBe("desktop-jas");
    // collision creates suffixed id, does not overwrite
    const reg2 = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "DESKTOP-JAS" } });
    expect(reg2.statusCode).toBe(200);
    expect(reg2.json().device_id).not.toBe(device_id);

    const h = { "x-device-token": token };
    const c1 = await app.inject({ method: "GET", url: `/api/config/${device_id}`, headers: h });
    expect(c1.statusCode).toBe(200);
    const cfg = c1.json();
    expect(cfg.version).toBe(1);
    expect(cfg.days["1"].limit_min).toBe(1440);

    const c304 = await app.inject({ method: "GET", url: `/api/config/${device_id}?v=1&tz=Europe%2FWarsaw&date=${localDate()}`, headers: h });
    expect(c304.statusCode).toBe(304);
    const yesterday = new Date(`${localDate()}T12:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const newDay = await app.inject({ method: "GET", url: `/api/config/${device_id}?v=1&tz=Europe%2FWarsaw&date=${yesterday.toISOString().slice(0, 10)}`, headers: h });
    expect(newDay.statusCode).toBe(200);
    expect(newDay.json().daily_bonus_date).toBe(localDate());

    // heartbeat "today" must match the server clock (overview keys by current date)
    const todayStr = localDate();
    const hb = await app.inject({
      method: "POST", url: "/api/heartbeat", headers: h,
      payload: { device_id, date: todayStr, active_min: 45, locked: false, counting: true, client_version: "0.5.6" },
    });
    expect(hb.statusCode).toBe(200);

    // admin overview (BasicAuth admin/test-admin)
    const cred = Buffer.from("admin:test-admin").toString("base64");
    const ov = await app.inject({ method: "GET", url: "/api/admin/overview", headers: { authorization: `Basic ${cred}` } });
    expect(ov.statusCode).toBe(200);
    const body = ov.json();
    expect(body.devices.length).toBe(2);
    const me = body.devices.find((d: { device_id: string }) => d.device_id === device_id);
    expect(me.today.active_min).toBe(45);
    expect(me.counting).toBe(true);
    expect(me.client_version).toBe("0.5.6");
    expect(me.last7.length).toBe(7);
  });

  it("reports the latest counting state and clears it for legacy heartbeats", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "timer-status" } });
    const { device_id, token } = reg.json();
    const headers = { "x-device-token": token };
    const auth = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const send = (counting?: boolean, client_version?: string, not_counting?: string | null) => app.inject({
      method: "POST", url: "/api/heartbeat", headers,
      payload: { device_id, date: localDate(), active_min: 1, locked: false,
        ...(counting === undefined ? {} : { counting }), ...(client_version === undefined ? {} : { client_version }),
        ...(not_counting === undefined ? {} : { not_counting }) },
    });
    const overviewDevice = async () => (await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth })).json().devices[0];

    expect((await send(true, "0.5.6")).statusCode).toBe(200);
    expect((await overviewDevice()).counting).toBe(true);
    expect((await send(false)).statusCode).toBe(200);
    expect((await overviewDevice()).counting).toBe(false);
    expect((await overviewDevice()).not_counting).toBe(null);
    expect((await send(false, undefined, "locked")).statusCode).toBe(200);
    expect((await overviewDevice()).not_counting).toBe("locked");
    expect((await send(true, undefined, null)).statusCode).toBe(200);
    expect((await overviewDevice()).not_counting).toBe(null);
    expect((await send(false, undefined, "<script>")).statusCode).toBe(400);
    expect((await send(false)).statusCode).toBe(200);
    expect((await send()).statusCode).toBe(200);
    const legacyHeartbeatDevice = await overviewDevice();
    expect(legacyHeartbeatDevice.counting).toBe(null);
    expect(legacyHeartbeatDevice.client_version).toBe("0.5.6");
  });

  it("admin can set per-day limits + windows override, validation enforced", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "pc-test" } });
    const { device_id } = reg.json();
    const cred = Buffer.from("admin:test-admin").toString("base64");
    const auth = { authorization: `Basic ${cred}` };

    // set 1-5 ->120, 6-7 ->300
    const days: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) days[String(i)] = { limit_min: i <= 5 ? 120 : 300, windows: [] };
    const put = await app.inject({
      method: "PUT", url: `/api/admin/devices/${device_id}`, headers: { ...auth, "content-type": "application/json" },
      payload: { days },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().version).toBe(2);

    // overnight rejected
    const bad: Record<string, unknown> = JSON.parse(JSON.stringify(days));
    bad["3"] = { limit_min: 120, windows: [{ from: "22:00", to: "01:00" }] };
    const putBad = await app.inject({
      method: "PUT", url: `/api/admin/devices/${device_id}`, headers: { ...auth, "content-type": "application/json" },
      payload: { days: bad },
    });
    expect(putBad.statusCode).toBe(400);

    // force_lock
    const lock = await app.inject({
      method: "PUT", url: `/api/admin/devices/${device_id}`, headers: { ...auth, "content-type": "application/json" },
      payload: { force_lock: true },
    });
    expect(lock.statusCode).toBe(200);
    expect(lock.json().config.force_lock).toBe(true);
    const unlock = await app.inject({
      method: "PUT", url: `/api/admin/devices/${device_id}`, headers: { ...auth, "content-type": "application/json" },
      payload: { force_lock: false },
    });
    expect(unlock.statusCode).toBe(200);
    expect(unlock.json().config.force_lock).toBe(false);
  });

  it("admin can rename a device without changing its policy version", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "pc-rename" } });
    const { device_id } = reg.json();
    const auth = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const url = `/api/admin/devices/${device_id}/name`;

    const rename = await app.inject({ method: "PUT", url, headers: auth, payload: { name: "  Emma's PC  " } });
    expect(rename.statusCode).toBe(200);
    expect(rename.json()).toEqual({ ok: true, name: "Emma's PC" });

    const overview = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    const device = overview.json().devices[0];
    expect(device.name).toBe("Emma's PC");
    expect(device.config.version).toBe(1);

    const empty = await app.inject({ method: "PUT", url, headers: auth, payload: { name: "   " } });
    expect(empty.statusCode).toBe(400);
    const tooLong = await app.inject({ method: "PUT", url, headers: auth, payload: { name: "x".repeat(81) } });
    expect(tooLong.statusCode).toBe(400);
    const unauthenticated = await app.inject({ method: "PUT", url, payload: { name: "New name" } });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it("admin can cumulatively add daily-limit time for today without changing the recurring schedule", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "daily-bonus" } });
    const { device_id, token } = reg.json();
    const auth = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const today = localDate();
    const days = Object.fromEntries([1,2,3,4,5,6,7].map(i => [String(i), { limit_min: 120, windows: [] }]));
    const schedule = await app.inject({ method: "PUT", url: `/api/admin/devices/${device_id}`, headers: auth, payload: { days } });
    expect(schedule.statusCode).toBe(200);

    const add15 = await app.inject({ method: "POST", url: `/api/admin/devices/${device_id}/daily-bonus`, headers: auth, payload: { minutes: 15 } });
    expect(add15.statusCode).toBe(200);
    const add30 = await app.inject({ method: "POST", url: `/api/admin/devices/${device_id}/daily-bonus`, headers: auth, payload: { minutes: 30 } });
    expect(add30.json().daily_bonus_min).toBe(45);

    const policy = await app.inject({
      method: "GET", url: `/api/config/${device_id}?v=2&tz=Europe%2FWarsaw&date=${today}`,
      headers: { "x-device-token": token },
    });
    expect(policy.statusCode).toBe(200);
    expect(policy.json().daily_bonus_date).toBe(today);
    expect(policy.json().daily_bonus_min).toBe(45);
    expect(policy.json().days[weekdayOf(today)].limit_min).toBe(120);

    await app.inject({ method: "POST", url: "/api/heartbeat", headers: { "x-device-token": token },
      payload: { device_id, date: today, active_min: 25, locked: false } });
    const overview = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    const device = overview.json().devices[0];
    expect(device.today_bonus_min).toBe(45);
    expect(device.today_quota).toBe("165m");
    expect(device.today.quota).toBe("165m");
    expect(device.config.days[weekdayOf(today)].limit_min).toBe(120);
    expect(device.daily_bonus_log).toEqual([
      { created_at: expect.any(String), date: today, minutes: 15, total_min: 15, user: "admin", ip: "127.0.0.1" },
      { created_at: expect.any(String), date: today, minutes: 30, total_min: 45, user: "admin", ip: "127.0.0.1" },
    ]);
    expect(device.daily_bonus_log.every((entry: { created_at: string }) => Number.isFinite(Date.parse(entry.created_at)))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, `${device_id}.json`), "utf8")).daily_bonus_log).toEqual(device.daily_bonus_log);
    expect(policy.json()).not.toHaveProperty("daily_bonus_log");

    const url = `/api/admin/devices/${device_id}/daily-bonus`;
    expect((await app.inject({ method: "POST", url, payload: { minutes: 15 } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url, headers: auth, payload: { minutes: 10 } })).statusCode).toBe(400);
    const responses = await Promise.all([15, 60].map(minutes => app.inject({ method: "POST", url,
      headers: { ...auth, "x-forwarded-for": "fake-ip" }, remoteAddress: "192.0.2.10", payload: { minutes } })));
    expect(responses.every(response => response.statusCode === 200)).toBe(true);
    const saved = JSON.parse(readFileSync(join(dir, `${device_id}.json`), "utf8"));
    expect(saved.daily_bonus_log).toHaveLength(4);
    expect(saved.daily_bonus_log.slice(2).map((entry: { ip: string }) => entry.ip)).toEqual(["192.0.2.10", "192.0.2.10"]);
    expect(saved.daily_bonus_log.at(-1).total_min).toBe(120);
  });

  it("daily bonus is rejected for a window-mode day and never alters its windows", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "window-bonus" } });
    const { device_id } = reg.json();
    const auth = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const today = localDate();
    const days: Record<string, unknown> = Object.fromEntries([1,2,3,4,5,6,7].map(i => [String(i), { limit_min: 120, windows: [] }]));
    days[weekdayOf(today)] = { limit_min: 120, windows: [{ from: "16:00", to: "20:00" }] };
    await app.inject({ method: "PUT", url: `/api/admin/devices/${device_id}`, headers: auth, payload: { days } });

    const add = await app.inject({ method: "POST", url: `/api/admin/devices/${device_id}/daily-bonus`, headers: auth, payload: { minutes: 30 } });
    expect(add.statusCode).toBe(409);
    const overview = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    const device = overview.json().devices[0];
    expect(device.today_mode).toBe("window");
    expect(device.daily_bonus_log).toEqual([]);
    expect(device.today_bonus_min).toBe(0);
    expect(device.today_quota).toBe("16:00-20:00");
    expect(device.config.days[weekdayOf(today)].windows).toEqual([{ from: "16:00", to: "20:00" }]);

    const invalid = await app.inject({ method: "POST", url: `/api/admin/devices/${device_id}/daily-bonus`, headers: auth, payload: { minutes: 10 } });
    expect(invalid.statusCode).toBe(400);
  });

  it("parallel heartbeats cannot undo a saved limit or recreate a deleted device", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "parallel" } });
    const { device_id, token } = reg.json();
    const auth = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const days = Object.fromEntries([1,2,3,4,5,6,7].map(i => [String(i), { limit_min: 90, windows: [] }]));
    const requests = [app.inject({ method: "PUT", url: `/api/admin/devices/${device_id}`, headers: auth, payload: { days } }),
      ...Array.from({ length: 15 }, (_, i) => app.inject({
        method: "POST", url: "/api/heartbeat", headers: { "x-device-token": token },
        payload: { device_id, date: localDate(), active_min: i, locked: true },
      }))];
    const responses = await Promise.all(requests);
    expect(responses.every(r => r.statusCode === 200)).toBe(true);
    const ov = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    expect(ov.json().devices[0].config.days["1"].limit_min).toBe(90);
    expect(ov.json().devices[0].today.active_min).toBe(14);
    expect(ov.json().devices[0].locked).toBe(true);
    await Promise.all([
      app.inject({ method: "DELETE", url: `/api/admin/devices/${device_id}`, headers: auth }),
      app.inject({ method: "POST", url: "/api/heartbeat", headers: { "x-device-token": token },
        payload: { device_id, date: localDate(), active_min: 20, locked: false } }),
    ]);
    const after = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    expect(after.json().devices).toEqual([]);
  });

  it("timezone changes invalidate the client's cached configuration", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "timezone" } });
    const { device_id, token } = reg.json();
    const response = await app.inject({ method: "GET", url: `/api/config/${device_id}?v=1&tz=UTC`, headers: { "x-device-token": token } });
    expect(response.statusCode).toBe(200);
    expect(response.json().time_zone).toBe("Europe/Warsaw");
  });

  it("parent messages require auth, stay queued, expire and preserve confirmation", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "messages" } });
    const { device_id, token } = reg.json();
    const admin = { authorization: `Basic ${Buffer.from("admin:test-admin").toString("base64")}` };
    const child = { "x-device-token": token };
    const send = `/api/admin/devices/${device_id}/messages`;
    const inbox = `/api/devices/${device_id}/messages`;
    expect((await app.inject({ method: "POST", url: send, payload: { text: "Hello" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: send, headers: admin, payload: { text: " " } })).statusCode).toBe(400);
    const message = await app.inject({ method: "POST", url: send, headers: admin, payload: { text: "Dinner", ttl_min: 1 } });
    expect(message.statusCode).toBe(200);
    const id = message.json().id;
    expect((await app.inject({ method: "GET", url: inbox })).statusCode).toBe(401);
    const queue = await app.inject({ method: "GET", url: inbox, headers: child });
    expect(queue.json().messages[0].text).toBe("Dinner");
    expect(queue.json().messages[0].status).toBe("pending");
    for (const status of ["delivered", "confirmed", "delivered"]) {
      expect((await app.inject({ method: "POST", url: `${inbox}/${id}`, headers: child, payload: { status } })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: inbox, headers: child })).json().messages).toEqual([]);
    const overview = await app.inject({ method: "GET", url: "/api/admin/overview", headers: admin });
    expect(overview.json().devices[0].messages[0].status).toBe("confirmed");
    expect(overview.json().devices[0].messages[0].created_at).toBe(message.json().created_at);
    await app.inject({ method: "POST", url: send, headers: admin, payload: { text: "Expires", ttl_min: 1 } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
    try {
      expect((await app.inject({ method: "GET", url: inbox, headers: child })).json().messages).toEqual([]);
      const expired = await app.inject({ method: "GET", url: "/api/admin/overview", headers: admin });
      expect(expired.json().devices[0].messages[1].status).toBe("expired");
    } finally { clock.mockRestore(); }
  });

  it("wrong token -> 401", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "pc-x" } });
    const { device_id } = reg.json();
    const r = await app.inject({ method: "GET", url: `/api/config/${device_id}`, headers: { "x-device-token": "bad" } });
    expect(r.statusCode).toBe(401);
  });

  it("admin can delete device", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "pc-del" } });
    const { device_id } = reg.json();
    const cred = Buffer.from("admin:test-admin").toString("base64");
    const auth = { authorization: `Basic ${cred}` };

    const del = await app.inject({ method: "DELETE", url: `/api/admin/devices/${device_id}`, headers: auth });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true });

    const again = await app.inject({ method: "DELETE", url: `/api/admin/devices/${device_id}`, headers: auth });
    expect(again.statusCode).toBe(404);

    const ov = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    expect(ov.json().devices.some((d: { device_id: string }) => d.device_id === device_id)).toBe(false);

    const bad = await app.inject({ method: "DELETE", url: "/api/admin/devices/..%2Fevil", headers: auth });
    expect(bad.statusCode).toBe(400);

    const noAuth = await app.inject({ method: "DELETE", url: `/api/admin/devices/${device_id}` });
    expect(noAuth.statusCode).toBe(401);
  });

  it("rejects malformed device ids without a server error", async () => {
    const config = await app.inject({ method: "GET", url: "/api/config/BAD!", headers: { "x-device-token": "x" } });
    expect(config.statusCode).toBe(401);
    const beat = await app.inject({ method: "POST", url: "/api/heartbeat", headers: { "x-device-token": "x" },
      payload: { device_id: "../BAD", date: localDate(), active_min: 1 } });
    expect(beat.statusCode).toBe(400);
  });

  it("returns today's server usage so a client can restore lost local usage", async () => {
    const { device_id, token } = (await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "restore" } })).json();
    const headers = { "x-device-token": token };
    await app.inject({ method: "POST", url: "/api/heartbeat", headers,
      payload: { device_id, date: localDate(), active_min: 42, locked: false } });
    const config = await app.inject({ method: "GET", url: `/api/config/${device_id}`, headers });
    expect(config.json()).toMatchObject({ daily_bonus_date: localDate(), today_active_min: 42 });
  });

  it("config change re-snapshots today quota without new heartbeat", async () => {
    const reg = await app.inject({ method: "POST", url: "/api/register", payload: { hostname: "pc-quota" } });
    const { device_id, token } = reg.json();
    const cred = Buffer.from("admin:test-admin").toString("base64");
    const auth = { authorization: `Basic ${cred}` };
    const todayStr = localDate();

    await app.inject({
      method: "POST", url: "/api/heartbeat", headers: { "x-device-token": token },
      payload: { device_id, date: todayStr, active_min: 10, locked: false },
    });
    const before = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    expect(before.json().devices.find((d: { device_id: string }) => d.device_id === device_id).today.quota).toBe("1440m");

    const days: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) days[String(i)] = { limit_min: 120, windows: [] };
    const put = await app.inject({
      method: "PUT", url: `/api/admin/devices/${device_id}`, headers: { ...auth, "content-type": "application/json" },
      payload: { days },
    });
    expect(put.statusCode).toBe(200);

    const after = await app.inject({ method: "GET", url: "/api/admin/overview", headers: auth });
    const today = after.json().devices.find((d: { device_id: string }) => d.device_id === device_id).today;
    expect(today.quota).toBe("120m");
    expect(today.active_min).toBe(10);
  });
});
