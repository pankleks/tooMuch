import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyBasicAuth from "@fastify/basic-auth";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  dataDir,
  distDir,
  listDevices,
  loadDevice,
  saveDevice,
  deleteDevice,
  registerDevice,
  recordHeartbeat,
  applyConfigUpdate,
  dailyBonusMin,
  resnapshotToday,
  snapshotQuota,
  dayRule,
  isDeviceId,
} from "./store.js";
import { validateDays } from "./types.js";
import { localDate, recentDates, timeZone } from "./clock.js";
import { randomUUID } from "node:crypto";
import { createWriteLock } from "./write-lock.js";

const PORT = Number(process.env.PORT ?? 3020);
const TLS_CERT_FILE = process.env.TLS_CERT_FILE?.trim();
const TLS_KEY_FILE = process.env.TLS_KEY_FILE?.trim();
function adminPassword(): string {
  return process.env.ADMIN_PASSWORD ?? "changeme";
}
function allowAutoRegister(): boolean {
  return (process.env.ALLOW_AUTO_REGISTER ?? "true") === "true";
}

function adminAuthHash(u: string, p: string): boolean {
  const ADMIN_PASSWORD = adminPassword();
  // single admin user; constant-time-ish compare for home use
  if (u !== "admin") return false;
  if (p.length !== ADMIN_PASSWORD.length) return false;
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p.charCodeAt(i) ^ ADMIN_PASSWORD.charCodeAt(i);
  return diff === 0;
}

async function deviceAuth(req: FastifyRequest, deviceId: string): Promise<ReturnType<typeof loadDevice> extends Promise<infer T> ? T : never> {
  if (!isDeviceId(deviceId)) return null;
  const device = await loadDevice(dataDir(), deviceId);
  if (!device) return null;
  const token = (req.headers["x-device-token"] as string) ?? "";
  if (token !== device.token) return null;
  return device;
}

export async function buildApp(): Promise<FastifyInstance> {
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE))
    throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE, or leave both unset.");
  const https = TLS_CERT_FILE && TLS_KEY_FILE
    ? { cert: await fs.readFile(TLS_CERT_FILE), key: await fs.readFile(TLS_KEY_FILE) }
    : undefined;
  const app = Fastify({ logger: false, ...(https ? { https } : {}) });
  timeZone();
  await fs.mkdir(dataDir(), { recursive: true });
  const withWriteLock = createWriteLock();
  // Handlers run after body parsing, validation and authentication hooks.
  // Keep each device's complete read-modify-write atomic, without making
  // slow request uploads or writes to other devices wait on a global lock.
  app.addHook("onRoute", route => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.some(method => ["POST", "PUT", "DELETE"].includes(method))) return;
    const handler = route.handler;
    route.handler = async function (req, reply) {
      const params = req.params as { id?: string };
      const body = req.body as { device_id?: string } | undefined;
      // Registration needs its own queue because it allocates new identities.
      const key = route.url === "/api/register" ? "register" : `device:${params.id ?? body?.device_id ?? ""}`;
      return withWriteLock(key, async () => handler.call(this, req, reply));
    };
  });

  await app.register(fastifyBasicAuth, {
    validate: async (username: string, password: string) => {
      if (!adminAuthHash(username, password)) throw new Error("unauthorized");
    },
    authenticate: true,
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.join(here, "..", "public");
  const packageInfo = JSON.parse(await fs.readFile(path.join(here, "..", "package.json"), "utf-8")) as { version: string };
  await app.register(fastifyStatic, { root: publicDir, prefix: "/admin-static/" });

  app.get("/health", async () => ({ ok: true }));

  // ---- device: auto-register (no token, LAN) ----
  app.post(
    "/api/register",
    {
      schema: {
        body: {
          type: "object",
          required: ["hostname"],
          properties: { hostname: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (req, reply) => {
      if (!allowAutoRegister()) return reply.code(403).send({ error: "auto-register disabled" });
      const { hostname } = req.body as { hostname: string };
      const device = await registerDevice(dataDir(), hostname);
      return reply.send({ device_id: device.device_id, token: device.token });
    }
  );

  // ---- device: poll config ----
  app.get("/api/config/:id", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { v?: string; tz?: string; date?: string } }>, reply: FastifyReply) => {
    const device = await deviceAuth(req, req.params.id);
    if (!device) return reply.code(401).send({ error: "unauthorized" });
    const v = Number(req.query.v ?? -1);
    const today = localDate();
    if (v === device.config.version && req.query.tz === timeZone() && (!req.query.date || req.query.date === today))
      return reply.code(304).send();
    const { mode } = dayRule(device, today);
    return reply.send({
      device_id: device.device_id,
      time_zone: timeZone(),
      version: device.config.version,
      force_lock: device.config.force_lock,
      idle_threshold_sec: device.config.idle_threshold_sec,
      count_only_active: device.config.count_only_active,
      days: device.config.days,
      daily_bonus_date: today,
      daily_bonus_min: mode === "limit" ? dailyBonusMin(device, today) : 0,
      // Lets a client restore usage after its local file was lost.
      today_active_min: device.usage[today]?.active_min ?? 0,
    });
  });

  // ---- device: heartbeat / usage ----
  app.post(
    "/api/heartbeat",
    {
      schema: {
        body: {
          type: "object",
          required: ["device_id", "date", "active_min"],
          properties: {
            device_id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
            date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            active_min: { type: "number", minimum: 0, maximum: 100000 },
            locked: { type: "boolean" },
            counting: { type: "boolean" },
            // Why the client is not counting, e.g. "no_child_session"; null while counting.
            not_counting: { type: ["string", "null"], pattern: "^[a-z_]{1,32}$" },
            client_version: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { device_id: string; date: string; active_min: number; locked?: boolean; counting?: boolean; not_counting?: string | null; client_version?: string };
      const device = await deviceAuth(req, body.device_id);
      if (!device) return reply.code(401).send({ error: "unauthorized" });
      await recordHeartbeat(dataDir(), device, {
        date: body.date,
        active_min: body.active_min,
        locked: body.locked ?? false,
        counting: body.counting,
        not_counting: body.not_counting ?? undefined,
        client_version: body.client_version,
      });
      return reply.send({ ok: true, version: device.config.version, force_lock: device.config.force_lock });
    }
  );

  app.post<{ Params: { id: string }; Body: { text: string; ttl_min?: number } }>(
    "/api/admin/devices/:id/messages", {
      onRequest: app.basicAuth,
      schema: { body: { type: "object", required: ["text"], additionalProperties: false,
        properties: { text: { type: "string", minLength: 1, maxLength: 1000 }, ttl_min: { type: "integer", minimum: 1, maximum: 1440 } } } },
    }, async (req, reply) => {
      const device = await loadDevice(dataDir(), req.params.id);
      if (!device) return reply.code(404).send({ error: "not found" });
      if (!req.body.text.trim()) return reply.code(400).send({ error: "message is empty" });
      const now = Date.now();
      device.messages = (device.messages ?? []).filter(m => Date.parse(m.expires_at) > now || m.status === "confirmed");
      if (device.messages.filter(m => m.status !== "confirmed").length >= 20)
        return reply.code(409).send({ error: "too many pending messages" });
      const message = { id: randomUUID(), text: req.body.text.trim(), created_at: new Date(now).toISOString(),
        expires_at: new Date(now + (req.body.ttl_min ?? 15) * 60000).toISOString(), status: "pending" as const };
      device.messages = [...device.messages.slice(-99), message];
      await saveDevice(dataDir(), device);
      return message;
    });

  app.get<{ Params: { id: string } }>("/api/devices/:id/messages", async (req, reply) => {
    const device = await deviceAuth(req, req.params.id);
    if (!device) return reply.code(401).send({ error: "unauthorized" });
    return { messages: (device.messages ?? []).filter(m => m.status !== "confirmed" && Date.parse(m.expires_at) > Date.now()) };
  });

  app.post<{ Params: { id: string; messageId: string }; Body: { status: "delivered" | "confirmed" } }>(
    "/api/devices/:id/messages/:messageId", {
      schema: { body: { type: "object", required: ["status"], additionalProperties: false,
        properties: { status: { type: "string", enum: ["delivered", "confirmed"] } } } },
    }, async (req, reply) => {
      const device = await deviceAuth(req, req.params.id);
      if (!device) return reply.code(401).send({ error: "unauthorized" });
      const message = device.messages?.find(m => m.id === req.params.messageId);
      if (!message) return reply.code(404).send({ error: "not found" });
      if (message.status !== "confirmed") message.status = req.body.status;
      await saveDevice(dataDir(), device);
      return { ok: true };
    });

  // ---- public client version (for future auto-update) ----
  app.get("/api/client-version", async (_req, reply) => {
    try {
      const raw = await fs.readFile(path.join(distDir(), "version.json"), "utf-8");
      return reply.header("content-type", "application/json").send(raw);
    } catch {
      return reply.code(404).send({ error: "no client build published" });
    }
  });

  // ---- admin: overview (today + last 7d) ----
  app.get("/api/admin/overview", { onRequest: app.basicAuth }, async (_req, _reply) => {
    const devices = await listDevices(dataDir());
    const days = recentDates();
    return {
      time_zone: timeZone(),
      devices: devices.map((d) => {
        const today = days[0];
        const { day, mode } = dayRule(d, today);
        const bonusMin = mode === "limit" ? dailyBonusMin(d, today) : 0;
        return {
          device_id: d.device_id,
          name: d.name,
          last_seen: d.last_seen,
          client_version: d.client_version ?? null,
          version: d.config.version,
          force_lock: d.config.force_lock,
          locked: d.locked ?? null,
          counting: d.counting ?? null,
          not_counting: d.not_counting ?? null,
          today: d.usage[today] ?? null,
          today_mode: mode,
          today_bonus_min: bonusMin,
          daily_bonus_log: d.daily_bonus_log ?? [],
          today_quota: snapshotQuota(day, mode, bonusMin),
          last7: days.map((date) => ({ date, ...(d.usage[date] ?? { active_min: 0, mode: null, quota: null }) })),
          config: d.config,
          messages: (d.messages ?? []).map(m => ({ ...m, status: m.status !== "confirmed" && Date.parse(m.expires_at) <= Date.now() ? "expired" : m.status })),
        };
      }),
    };
  });

  // ---- admin: update device config ----
  app.put<{ Params: { id: string } }>(
    "/api/admin/devices/:id",
    { onRequest: app.basicAuth },
    async (req, reply) => {
      const device = await loadDevice(dataDir(), req.params.id);
      if (!device) return reply.code(404).send({ error: "not found" });
      const patch = (req.body ?? {}) as { days?: unknown; force_lock?: unknown; idle_threshold_sec?: unknown; count_only_active?: unknown };
      if (patch.days !== undefined) {
        const err = validateDays(patch.days);
        if (err) return reply.code(400).send({ error: err });
      }
      if (patch.force_lock !== undefined && typeof patch.force_lock !== "boolean")
        return reply.code(400).send({ error: "force_lock must be boolean" });
      if (patch.count_only_active !== undefined && typeof patch.count_only_active !== "boolean")
        return reply.code(400).send({ error: "count_only_active must be boolean" });
      if (patch.idle_threshold_sec !== undefined && typeof patch.idle_threshold_sec !== "number")
        return reply.code(400).send({ error: "idle_threshold_sec must be 30..3600" });
      const res = applyConfigUpdate(device, patch as never);
      if (res.error) return reply.code(400).send({ error: res.error });
      resnapshotToday(device);
      await saveDevice(dataDir(), device);
      return reply.send({ ok: true, version: device.config.version, config: device.config });
    }
  );

  // ---- admin: rename a device without changing its policy version ----
  app.put<{ Params: { id: string }; Body: { name: string } }>(
    "/api/admin/devices/:id/name",
    {
      onRequest: app.basicAuth,
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (req, reply) => {
      const device = await loadDevice(dataDir(), req.params.id);
      if (!device) return reply.code(404).send({ error: "not found" });
      const name = req.body.name.trim();
      if (!name) return reply.code(400).send({ error: "name must not be empty" });
      device.name = name;
      await saveDevice(dataDir(), device);
      return reply.send({ ok: true, name });
    }
  );

  // ---- admin: grant extra daily-limit time for today only ----
  app.post<{ Params: { id: string }; Body: { minutes: number } }>(
    "/api/admin/devices/:id/daily-bonus",
    {
      onRequest: app.basicAuth,
      schema: {
        body: {
          type: "object",
          required: ["minutes"],
          additionalProperties: false,
          properties: { minutes: { type: "integer", enum: [15, 30, 60] } },
        },
      },
    },
    async (req, reply) => {
      const device = await loadDevice(dataDir(), req.params.id);
      if (!device) return reply.code(404).send({ error: "not found" });
      const today = localDate();
      if (dayRule(device, today).mode === "window")
        return reply.code(409).send({ error: "Extra time applies only to daily-limit schedules, not time windows." });
      device.daily_bonuses ??= {};
      device.daily_bonuses[today] = dailyBonusMin(device, today) + req.body.minutes;
      device.daily_bonus_log ??= [];
      device.daily_bonus_log.push({ created_at: new Date().toISOString(), date: today,
        minutes: req.body.minutes, total_min: device.daily_bonuses[today], user: "admin", ip: req.ip });
      device.config.version += 1;
      resnapshotToday(device);
      await saveDevice(dataDir(), device);
      return reply.send({ ok: true, date: today, daily_bonus_min: device.daily_bonuses[today], version: device.config.version });
    }
  );

  // ---- admin: delete device ----
  app.delete<{ Params: { id: string } }>(
    "/api/admin/devices/:id",
    { onRequest: app.basicAuth },
    async (req, reply) => {
      let deleted: boolean;
      try {
        deleted = await deleteDevice(dataDir(), req.params.id);
      } catch {
        return reply.code(400).send({ error: "bad device id" });
      }
      if (!deleted) return reply.code(404).send({ error: "not found" });
      return reply.send({ ok: true });
    }
  );

  // ---- admin: download installer ----
  app.get("/api/admin/client-download", { onRequest: app.basicAuth }, async (_req, reply) => {
    const zip = path.join(distDir(), "tooMuch-win-x64.zip");
    try {
      await fs.access(zip);
    } catch {
      return reply.code(404).send({ error: "no client build published (copy zip to DIST_DIR)" });
    }
    return reply.header("content-disposition", 'attachment; filename="tooMuch-win-x64.zip"').sendFile("tooMuch-win-x64.zip", distDir());
  });

  // serve admin page at /admin
  app.get("/admin", async (_req, reply) => {
    const html = await fs.readFile(path.join(publicDir, "admin.html"), "utf-8");
    return reply.type("text/html; charset=utf-8").send(html.replace("__APP_VERSION__", packageInfo.version));
  });

  // Service workers must be same-origin and need root scope to control /admin.
  app.get("/service-worker.js", async (_req, reply) => {
    return reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", "no-cache")
      .header("service-worker-allowed", "/")
      .sendFile("service-worker.js", publicDir);
  });

  return app;
}

if (process.env.VITEST !== "true" && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const app = await buildApp();
  if (adminPassword() === "changeme") {
    console.warn("[warn] ADMIN_PASSWORD not set, using default 'changeme' – set it in .env");
  }
  await app.listen({ port: PORT, host: "0.0.0.0" });
  const protocol = TLS_CERT_FILE && TLS_KEY_FILE ? "https" : "http";
  console.log(`tooMuch-server listening on ${protocol}://0.0.0.0:${PORT}`);
}
