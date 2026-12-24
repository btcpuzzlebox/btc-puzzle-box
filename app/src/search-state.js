// What the Search tab says the search is doing: searching, paused (every device in it is held by the power guard,
// electron/power-guard.js) or stopped. Pure: main.js puts it on the page.

// The words for one held device, as its badge in the Devices card shows them (gpu-panel.js); null when it is not held.
export const holdText = (gpu) => {
  const temp = gpu.sensors && gpu.sensors.tempC != null ? `: ${gpu.sensors.tempC} °C` : "";
  return { battery: "Paused: on battery", hours: "Waiting: outside search hours", active: "Waiting: computer in use", heat: `Cooling down${temp}` }[gpu.hold] || null;
};

// on: a search was started and has not ended; ran: one has ended since the page loaded; gpus: the last device list
// (none in a browser). Only devices that take part count: enabled, ready, not sitting out. One still searching is
// no pause.
export const searchState = ({ on = false, ran = false, gpus = null } = {}) => {
  if (!on) return ran ? { state: "stopped", text: "Stopped" } : { state: "idle", text: "" };
  const taking = (gpus || []).filter((g) => g.enabled && g.state === "ready" && !g.sitsOut);
  if (!taking.length || !taking.every((g) => holdText(g))) return { state: "searching", text: "" };
  const why = ["battery", "hours", "active", "heat"].find((h) => taking.some((g) => g.hold === h));
  // no temperature here: the line is read out when it changes, and a reading changes all the time
  return { state: "paused", text: `${holdText({ hold: why })}. It carries on by itself.` };
};
