import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDevice, recordHeartbeat, registerDevice, saveDevice } from "../src/store.js";
import { localDate } from "../src/clock.js";

const forced: Buffer[] = [];
vi.mock("node:crypto", async importOriginal => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return { ...real, randomBytes: (size: number) => (size === 4 && forced.shift()) || real.randomBytes(size) };
});

describe("store", () => {
  it("never overwrites an existing device when the collision suffix is taken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    const first = await registerDevice(dir, "pc");
    const taken = await registerDevice(dir, "pc");
    const suffix = taken.device_id.slice("pc-".length);
    // Force the next registration to draw the taken suffix once, then a fresh one.
    forced.push(Buffer.from(suffix, "hex"));
    const third = await registerDevice(dir, "pc");
    expect(forced).toHaveLength(0);
    expect(new Set([first.device_id, taken.device_id, third.device_id]).size).toBe(3);
    expect((await loadDevice(dir, taken.device_id))!.token).toBe(taken.token);
  });

  it("keeps only the last 30 days of the extra-time log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    const device = await registerDevice(dir, "log");
    device.daily_bonus_log = Array.from({ length: 40 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      return { created_at: `${date}T10:00:00Z`, date, minutes: 15, total_min: 15, user: "admin", ip: "1.2.3.4" };
    });
    await saveDevice(dir, device);
    const log = (await loadDevice(dir, "log"))!.daily_bonus_log!;
    expect(log).toHaveLength(30);
    expect(log[0].date).toBe("2026-01-11");
  });

  it("a late heartbeat for a finished day keeps that day's quota", async () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    const device = await registerDevice(dir, "late");
    device.usage["2020-01-04"] = { active_min: 30, mode: "limit", quota: "60m" };
    for (const day of Object.values(device.config.days)) day.limit_min = 120;
    const beat = { active_min: 45, locked: false, counting: false };
    await recordHeartbeat(dir, device, { date: "2020-01-04", ...beat });
    expect(device.usage["2020-01-04"]).toEqual({ active_min: 45, mode: "limit", quota: "60m" });
    // Today still follows the current schedule.
    device.usage[localDate()] = { active_min: 0, mode: "limit", quota: "60m" };
    await recordHeartbeat(dir, device, { date: localDate(), ...beat });
    expect(device.usage[localDate()].quota).toBe("120m");
  });
});
