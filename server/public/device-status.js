const STALE_MS = 5 * 60 * 1000;
const NOT_COUNTING = {
  blocked: "access is blocked",
  no_child_session: "the child's account is not in use (check for another account)",
  locked: "the child's screen is locked",
  idle: "no input in the remote session",
};

export function deviceStatus(device, now = Date.now()) {
  const seenAt = device.last_seen ? Date.parse(device.last_seen) : NaN;
  if (!Number.isFinite(seenAt) || now - seenAt > STALE_MS)
    return { dot: "offline", label: "Offline — no check-in for over 5 minutes" };
  if (device.counting === true) return { dot: "counting", label: "Online — timer is counting" };
  if (device.counting === false) {
    const reason = Object.hasOwn(NOT_COUNTING, device.not_counting ?? "") ? NOT_COUNTING[device.not_counting] : null;
    return { dot: "paused", label: `Online — timer is not counting${reason ? `: ${reason}` : ""}` };
  }
  return { dot: "paused", label: "Online — timer status unavailable; update the client" };
}
