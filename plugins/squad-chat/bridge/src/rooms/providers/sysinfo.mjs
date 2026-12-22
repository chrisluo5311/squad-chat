// This computer's CPU, memory, network, disk, battery, GPU and sensors,
// with no sudo. The commands are fixed here: a manifest can't name one.
//
//   macOS  os.cpus(), vm_stat, sysctl, netstat -ibn, df, pmset, ioreg; and
//          macmon (brew install macmon) when it's there, for temperatures,
//          power by part and fans, which macOS keeps from anyone without root.
//   Linux  os.cpus(), /proc/meminfo, /proc/net/dev, df, /sys/class/power_supply,
//          /sys/class/thermal, nvidia-smi.
//   Windows  os.cpus(), os.totalmem/freemem, statfs, netstat -e, nvidia-smi,
//          and PowerShell (CIM) every 30 s for the battery, page file and
//          which drives there are.
//
// Rates and charts need the sample before, so each room keeps its last
// sample and 60 points of history while the bridge runs. Display strings are
// made here; the layout only places them. A provider that fails for one part
// (no battery, no macmon) leaves that part out.

const HISTORY = 60;
const SPARKS = "▁▂▃▄▅▆▇█";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const samples = new Map();   // room data dir → { cpu, net, hist }

// ---------------------------------------------------------------- formats

const GB = 1024 ** 3;
export function bytes(n, digits = 1) {
  if (!Number.isFinite(n)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i === 0 ? Math.round(n) : n.toFixed(n >= 100 ? 0 : digits)} ${units[i]}`;
}
const rate = (n) => `${bytes(n)}/s`;
const pctOf = (part, whole) => (whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : null);
const watts = (w) => (Number.isFinite(w) ? `${w.toFixed(w >= 10 ? 0 : 1)} W` : "");
const celsius = (c) => (Number.isFinite(c) ? `${Math.round(c)}°C` : "");

function spark(values, max = Math.max(...values, 0)) {
  return values.map((v) => (max > 0 && v > 0 ? SPARKS[Math.min(7, Math.max(0, Math.round((v / max) * 7)))] : SPARKS[0])).join("");
}

// A figure's color on the band: its own until `warn`, amber, then red.
function tone(v, warn, alarm, calm = "teal") {
  return v >= alarm ? "red" : v >= warn ? "amber" : calm;
}

function push(list, v) {
  list.push(Number.isFinite(v) ? v : 0);
  if (list.length > HISTORY) list.shift();
}

// ---------------------------------------------------------------- CPU (both)

function cpuTimes(list) {
  let idle = 0;
  let total = 0;
  for (const c of list ?? []) {
    const t = c.times ?? {};
    idle += t.idle ?? 0;
    total += (t.user ?? 0) + (t.nice ?? 0) + (t.sys ?? 0) + (t.idle ?? 0) + (t.irq ?? 0);
  }
  return { idle, total, cores: list?.length ?? 0 };
}

// ---------------------------------------------------------------- macOS parsers

export function parseVmStat(text) {
  if (!text) return null;
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]) || 4096;
  const get = (name) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(text)?.[1]) || 0;
  return { used: (get("Pages active") + get("Pages wired down") + get("Pages occupied by compressor")) * page };
}

export function parseSysctl(text) {
  if (!text) return null;
  const [total, swap, level] = text.trim().split("\n");
  const mb = (k) => Number(new RegExp(`${k} = ([\\d.]+)M`).exec(swap ?? "")?.[1]) * 1024 * 1024;
  return { total: Number(total), swapTotal: mb("total"), swapUsed: mb("used"), free: Number(level) };
}

// Bytes in and out across the real interfaces (Ethernet, Wi-Fi, cellular),
// not loopback or tunnels, which would count the same traffic twice.
export function parseNetstat(text) {
  if (!text) return null;
  let rx = 0;
  let tx = 0;
  for (const line of text.split("\n")) {
    if (!/<Link#\d+>/.test(line)) continue;
    const f = line.trim().split(/\s+/);
    if (!/^(en|pdp_ip)\d+$/.test(f[0])) continue;
    rx += Number(f.at(-5)) || 0;
    tx += Number(f.at(-2)) || 0;
  }
  return { rx, tx };
}

export function parseDf(text) {
  const f = text?.trim().split("\n")[1]?.trim().split(/\s+/);
  if (!f || f.length < 4) return null;
  const total = Number(f[1]) * 1024;
  const free = Number(f[3]) * 1024;
  return Number.isFinite(total) && total > 0 ? { total, free, used: total - free } : null;
}

export function parsePmset(text) {
  const line = text?.split("\n").find((l) => /InternalBattery/.test(l));
  if (!line) return null;
  const pct = Number(/(\d+)%/.exec(line)?.[1]);
  const words = line.split(";").map((x) => x.trim().toLowerCase());
  const state = words.includes("charging") ? "charging" : words.includes("charged") ? "charged" : words.includes("discharging") ? "on battery" : "plugged in";
  const left = /(\d+:\d+) remaining/.exec(line)?.[1];
  return { pct, state, timeText: left && left !== "0:00" ? `${left} left` : "" };
}

const signed64 = (s) => { try { const n = BigInt(s); return Number(n >= 2n ** 63n ? n - 2n ** 64n : n); } catch { return NaN; } };

// Watts coming in from the charger, or going out of the battery.
export function parseBatteryPower(text) {
  if (!text) return null;
  const get = (name) => new RegExp(`"${name}" ?= ?(\\d+|Yes|No)`).exec(text)?.[1];
  if (get("ExternalConnected") === "Yes") {
    const mw = Number(get("SystemPowerIn"));
    return Number.isFinite(mw) && mw > 0 ? `${watts(mw / 1000)} in` : "";
  }
  const amps = signed64(get("InstantAmperage"));
  const volts = Number(get("Voltage"));
  return Number.isFinite(amps) && Number.isFinite(volts) && amps < 0 ? `${watts((-amps * volts) / 1e6)} out` : "";
}

export function parseGpuUse(text) {
  const n = Number(/"Device Utilization %"=(\d+)/.exec(text ?? "")?.[1]);
  return Number.isFinite(n) ? n : null;
}

export function parseMacmon(text) {
  const line = text?.trim().split("\n").at(-1);
  if (!line) return null;
  try {
    const m = JSON.parse(line);
    return {
      cpuTemp: m.temp?.cpu_temp_avg,
      gpuTemp: m.temp?.gpu_temp_avg,
      cpuPower: m.cpu_power,
      gpuPower: m.gpu_power,
      allPower: m.all_power,
      sysPower: m.sys_power,
      gpuUse: Number.isFinite(m.gpu_usage?.[1]) ? Math.round(m.gpu_usage[1] * 100) : null,
      ram: m.memory ? { used: m.memory.ram_usage, total: m.memory.ram_total, swapUsed: m.memory.swap_usage, swapTotal: m.memory.swap_total } : null,
      fans: (m.fans ?? []).map((f) => f.rpm),
    };
  } catch { return null; }
}

async function macos(ctx) {
  const macmon = (argv) => ctx.run(argv, { timeoutMs: 2_500 });
  const [vm, sysctl, net, df, batt, ioBatt, ioGpu, sensors] = await Promise.all([
    ctx.run(["vm_stat"]),
    ctx.run(["sysctl", "-n", "hw.memsize", "vm.swapusage", "kern.memorystatus_level"]),
    ctx.run(["netstat", "-ibn"]),
    ctx.run(["df", "-k", "/System/Volumes/Data"]).then((t) => t ?? ctx.run(["df", "-k", "/"])),
    ctx.run(["pmset", "-g", "batt"]),
    ctx.run(["ioreg", "-rn", "AppleSmartBattery"]),
    ctx.run(["ioreg", "-rc", "IOAccelerator", "-d", "1"]),
    macmon(["macmon", "pipe", "-s", "1", "-i", "250"]).then((t) => t ?? macmon(["/opt/homebrew/bin/macmon", "pipe", "-s", "1", "-i", "250"])),
  ]);
  const s = parseSysctl(sysctl);
  const mm = parseMacmon(sensors);
  const vmUsed = parseVmStat(vm)?.used;
  return {
    mem: mm?.ram ?? (s ? { used: vmUsed, total: s.total, swapUsed: s.swapUsed, swapTotal: s.swapTotal } : null),
    pressure: s && Number.isFinite(s.free) ? 100 - s.free : null,
    net: parseNetstat(net),
    disk: parseDf(df),
    battery: parsePmset(batt) ? { ...parsePmset(batt), power: parseBatteryPower(ioBatt) } : null,
    gpuUse: mm?.gpuUse ?? parseGpuUse(ioGpu),
    sensors: mm,
    sensorHint: mm ? "" : "brew install macmon for temperatures, power and fans",
  };
}

// ---------------------------------------------------------------- Linux

export function parseMeminfo(text) {
  if (!text) return null;
  const kb = (k) => (Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1]) || 0) * 1024;
  return { used: kb("MemTotal") - kb("MemAvailable"), total: kb("MemTotal"), swapUsed: kb("SwapTotal") - kb("SwapFree"), swapTotal: kb("SwapTotal") };
}

export function parseNetDev(text) {
  if (!text) return null;
  let rx = 0;
  let tx = 0;
  for (const line of text.split("\n").slice(2)) {
    const [name, rest] = line.split(":");
    if (!rest || /^\s*(lo|docker|veth|br-|virbr|tun|tap)/.test(name)) continue;
    const f = rest.trim().split(/\s+/).map(Number);
    rx += f[0] || 0;
    tx += f[8] || 0;
  }
  return { rx, tx };
}

async function linux(ctx) {
  const zones = await Promise.all(Array.from({ length: 10 }, (_, i) => Promise.all([
    ctx.read(`/sys/class/thermal/thermal_zone${i}/type`), ctx.read(`/sys/class/thermal/thermal_zone${i}/temp`),
  ])));
  const temps = zones.filter(([, t]) => t).map(([type, t]) => ({ type: String(type ?? "").trim(), c: Number(t) / 1000 }));
  const cpuZone = temps.find((z) => /x86_pkg|cpu|soc|k10temp|coretemp/i.test(z.type)) ?? temps[0];
  const [mem, net, df, cap, status, power, gpu] = await Promise.all([
    ctx.read("/proc/meminfo"), ctx.read("/proc/net/dev"), ctx.run(["df", "-k", "/"]),
    ctx.read("/sys/class/power_supply/BAT0/capacity"), ctx.read("/sys/class/power_supply/BAT0/status"), ctx.read("/sys/class/power_supply/BAT0/power_now"),
    ctx.run(["nvidia-smi", "--query-gpu=utilization.gpu,temperature.gpu,power.draw", "--format=csv,noheader,nounits"]),
  ]);
  const [gUse, gTemp, gPower] = (gpu?.trim().split("\n")[0] ?? "").split(",").map((x) => Number(x.trim()));
  const st = String(status ?? "").trim().toLowerCase();
  return {
    mem: parseMeminfo(mem),
    pressure: null,
    net: parseNetDev(net),
    disk: parseDf(df),
    battery: cap ? { pct: Number(cap), state: st === "charging" ? "charging" : st === "full" ? "charged" : st === "discharging" ? "on battery" : "plugged in", timeText: "", power: power ? `${watts(Number(power) / 1e6)} ${st === "discharging" ? "out" : "in"}` : "" } : null,
    gpuUse: Number.isFinite(gUse) ? gUse : null,
    sensors: cpuZone || Number.isFinite(gTemp) ? { cpuTemp: cpuZone?.c, gpuTemp: Number.isFinite(gTemp) ? gTemp : undefined, gpuPower: Number.isFinite(gPower) ? gPower : undefined, fans: [] } : null,
    sensorHint: "",
  };
}

// ---------------------------------------------------------------- Windows

// `netstat -e`: its first row of two counts is bytes received and sent,
// whatever language it labels them in.
export function parseNetstatE(text) {
  for (const line of String(text ?? "").split("\n")) {
    const m = /\s(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) return { rx: Number(m[1]), tx: Number(m[2]) };
  }
  return null;
}

// Win32_Battery's BatteryStatus, as the room's words.
const WIN_BATTERY = { 1: "on battery", 3: "charged", 4: "on battery", 5: "on battery", 6: "charging", 7: "charging", 8: "charging", 9: "charging" };

// The battery, the page file (swap) and the local drives' letters: one
// PowerShell query, as JSON.
export function parseWinSlow(text) {
  let d;
  try { d = JSON.parse(String(text ?? "").trim()); } catch { return null; }
  const b = (d?.battery ?? [])[0];
  const pages = d?.page ?? [];
  const mb = (k) => pages.reduce((a, p) => a + (Number(p?.[k]) || 0), 0) * 1024 * 1024;
  const state = b ? WIN_BATTERY[b.status] ?? "plugged in" : null;
  // EstimatedRunTime is minutes, or 71582788 when there's nothing to estimate.
  const left = b && state === "on battery" && b.minutes > 0 && b.minutes < 71582788 ? `${Math.floor(b.minutes / 60)}:${String(b.minutes % 60).padStart(2, "0")} left` : "";
  return {
    // A battery with no charge to report (pct null) isn't one at 0%.
    battery: b && b.pct != null && Number.isFinite(Number(b.pct)) ?{ pct: Number(b.pct), state, timeText: left, power: "" } : null,
    swapTotal: mb("total"),
    swapUsed: mb("used"),
    drives: [d?.drives ?? []].flat().filter((x) => /^[A-Z]:$/.test(x)),
  };
}

const WIN_SLOW_MS = 30_000;   // PowerShell takes about half a second to start
const WIN_QUERY = "$b=@(Get-CimInstance Win32_Battery|%{@{pct=$_.EstimatedChargeRemaining;status=$_.BatteryStatus;minutes=$_.EstimatedRunTime}});"
  + "$p=@(Get-CimInstance Win32_PageFileUsage|%{@{total=$_.AllocatedBaseSize;used=$_.CurrentUsage}});"
  + "$d=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3'|%{$_.DeviceID});"   // 3: a local disk, not a network drive or a disc
  + "@{battery=$b;page=$p;drives=$d}|ConvertTo-Json -Compress -Depth 4";

// Memory and disks from Node, network from netstat, the battery, page file
// and drive letters from PowerShell now and then. Temperatures need an administrator on
// Windows, so there are none; nvidia-smi gives an NVIDIA GPU's.
async function windows(ctx, s) {
  // The PowerShell query is asked for once at a time, and only the first
  // sample waits for it: later ones show the last answer while it runs.
  let query = null;
  if (s.winSlowAt == null || ctx.now() - s.winSlowAt >= WIN_SLOW_MS) {
    s.winSlowAt = ctx.now();
    query = ctx.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", WIN_QUERY], { timeoutMs: 10_000 })
      .then((out) => { s.winSlow = parseWinSlow(out); }, () => {});
  }
  const [net, gpu] = await Promise.all([
    ctx.run(["netstat", "-e"]),
    ctx.run(["nvidia-smi", "--query-gpu=utilization.gpu,temperature.gpu,power.draw", "--format=csv,noheader,nounits"]),
    s.winSlow === undefined ? query : null,
  ]);
  const slow = s.winSlow;
  const total = ctx.totalmem?.();
  // The system drive first, and alone when PowerShell gave no letters. One
  // that can't be read (locked by BitLocker) is left out.
  const system = (process.env.SystemDrive || "C:").toUpperCase();
  const letters = [system, ...(slow?.drives ?? []).filter((x) => x !== system).sort()];
  const disks = (await Promise.all(letters.map(async (name) => {
    const st = await ctx.fs?.statfs?.(`${name}\\`);
    const size = st ? st.blocks * st.bsize : 0;
    const free = st ? st.bavail * st.bsize : 0;
    return size > 0 ? { name, total: size, free, used: size - free } : null;
  }))).filter(Boolean);
  // No nvidia-smi is no GPU figures (Number("") would be a 0%).
  const [gUse, gTemp, gPower] = gpu?.trim() ? gpu.trim().split("\n")[0].split(",").map((x) => Number(x.trim())) : [];
  return {
    mem: total ? { used: total - ctx.freemem(), total, swapUsed: slow?.swapUsed ?? 0, swapTotal: slow?.swapTotal ?? 0 } : null,
    pressure: null,
    net: parseNetstatE(net),
    disk: disks[0] ?? null,
    disks,
    battery: slow?.battery ?? null,
    gpuUse: Number.isFinite(gUse) ? gUse : null,
    sensors: Number.isFinite(gTemp) ? { gpuTemp: gTemp, gpuPower: Number.isFinite(gPower) ? gPower : undefined, fans: [] } : null,
    sensorHint: "",
  };
}

// "172/199 GB": a drive's figures, short enough for a meter's last column.
function usedOfTotal(d) {
  const used = bytes(d.used, 0);
  const total = bytes(d.total, 0);
  return used.split(" ")[1] === total.split(" ")[1] ? `${used.split(" ")[0]}/${total}` : `${used}/${total}`;
}

// ---------------------------------------------------------------- the sample

export default {
  type: "sysinfo",
  hosts: [],
  async fetch(params, ctx) {
    const s = samples.get(ctx.dataDir) ?? { cpu: null, net: null, hist: { cpu: [], mem: [], rx: [], tx: [] } };
    samples.set(ctx.dataDir, s);

    // CPU use is the share of time not idle since the last sample: the very
    // first one waits a moment for a second reading.
    let t = cpuTimes(ctx.cpus());
    if (!s.cpu) { s.cpu = t; await sleep(250); t = cpuTimes(ctx.cpus()); }
    const dTotal = t.total - s.cpu.total;
    const cpuPct = dTotal > 0 ? Math.round((1 - (t.idle - s.cpu.idle) / dTotal) * 100) : 0;
    s.cpu = t;

    const os = ctx.platform === "darwin" ? await macos(ctx) : ctx.platform === "win32" ? await windows(ctx, s) : await linux(ctx);
    const now = ctx.now();
    let rx = null;
    let tx = null;
    if (os.net) {
      if (s.net && now > s.net.at) {
        const dt = (now - s.net.at) / 1000;
        rx = Math.max(0, (os.net.rx - s.net.rx) / dt);
        tx = Math.max(0, (os.net.tx - s.net.tx) / dt);
      }
      s.net = { ...os.net, at: now };
    }

    const m = os.mem;
    const memPct = m ? pctOf(m.used, m.total) : null;
    push(s.hist.cpu, cpuPct);
    push(s.hist.mem, memPct);
    push(s.hist.rx, rx);
    push(s.hist.tx, tx);
    const net = { rxText: rx == null ? "–" : rate(rx), txText: tx == null ? "–" : rate(tx) };
    const netMax = Math.max(...s.hist.rx, ...s.hist.tx, 1);

    const sen = os.sensors;
    // Windows has no load average: Node gives it as zeros there.
    const load = ctx.platform === "win32" ? [] : ctx.loadavg?.() ?? [];
    const gpu = os.gpuUse != null || Number.isFinite(sen?.gpuTemp)
      ? { pct: os.gpuUse, tempText: celsius(sen?.gpuTemp), power: watts(sen?.gpuPower) }
      : null;
    const d = os.disk;
    const drives = os.disks ?? [];   // Windows: one for each letter
    const b = os.battery;

    const alerts = [];
    if (params.alerts !== false) {
      if (Number.isFinite(sen?.cpuTemp) && sen.cpuTemp >= (params.cpu_temp ?? 90)) alerts.push({ id: "cpu-temp", text: `▦ CPU at ${celsius(sen.cpuTemp)}` });
      if (memPct != null && memPct >= (params.memory ?? 90)) alerts.push({ id: "memory", text: `▦ Memory ${memPct}% used` });
      for (const x of drives) if (pctOf(x.used, x.total) >= 95) alerts.push({ id: `disk-${x.name[0].toLowerCase()}`, text: `▦ Disk ${x.name} ${pctOf(x.used, x.total)}% full` });
      if (!drives.length && d && pctOf(d.used, d.total) >= 95) alerts.push({ id: "disk", text: `▦ Disk ${pctOf(d.used, d.total)}% full` });
      if (b && b.state === "on battery" && b.pct <= 10) alerts.push({ id: "battery", text: `▦ Battery at ${b.pct}%` });
    }

    return {
      cpu: {
        pct: cpuPct,
        hist: [...s.hist.cpu],
        tone: tone(cpuPct, 70, 90),
        temp: Number.isFinite(sen?.cpuTemp) ? Math.round(sen.cpuTemp) : null,
        tempTone: Number.isFinite(sen?.cpuTemp) ? tone(sen.cpuTemp, 80, 90) : null,
        cores: t.cores,
        load: load.length ? `load ${load[0].toFixed(2)}` : "",
        spark: spark(s.hist.cpu, 100),
        tempText: celsius(sen?.cpuTemp),
        power: watts(sen?.cpuPower),
        meta: [`${t.cores} cores`, celsius(sen?.cpuTemp), watts(sen?.cpuPower)].filter(Boolean).join(" · "),
      },
      mem: m ? {
        pct: memPct,
        tone: tone(memPct, 80, 90),
        usedText: `${bytes(m.used)} / ${bytes(m.total, 0)}`,
        swapPct: m.swapTotal > 0 ? pctOf(m.swapUsed, m.swapTotal) : 0,
        swapText: m.swapTotal > 0 ? `${bytes(m.swapUsed)} / ${bytes(m.swapTotal, 0)}` : "no swap",
        pressure: os.pressure,
        spark: spark(s.hist.mem, 100),
        usedOf: `${bytes(m.used)} of ${bytes(m.total, 0)}`,
        freeText: `${bytes(Math.max(0, m.total - m.used))} free`,
        pressureTone: tone(os.pressure ?? 0, 60, 85, "leaf"),
        swapTone: tone(m.swapTotal > 0 ? pctOf(m.swapUsed, m.swapTotal) : 0, 60, 85, "leaf"),
      } : null,
      gpu: gpu ? { ...gpu, tone: tone(gpu.pct ?? 0, 60, 85, "leaf") } : null,
      powerParts: sen && Number.isFinite(sen.allPower) ? { cpu: watts(sen.cpuPower), gpu: watts(sen.gpuPower), all: watts(sen.allPower) } : null,
      fansText: (sen?.fans ?? []).length ? `fans ${sen.fans.map((r) => Math.round(r)).join(" · ")} rpm` : "",
      power: sen && Number.isFinite(sen.allPower) ? `CPU ${watts(sen.cpuPower)} · GPU ${watts(sen.gpuPower)} · all ${watts(sen.allPower)}` : "",
      fans: (sen?.fans ?? []).length ? sen.fans.map((r, i) => `fan ${i + 1} ${Math.round(r)} rpm`).join(" · ") : "",
      net: { ...net, rxSpark: spark(s.hist.rx, netMax), txSpark: spark(s.hist.tx, netMax), rxHist: [...s.hist.rx], txHist: [...s.hist.tx] },
      disk: d ? { pct: pctOf(d.used, d.total), usedText: `${bytes(d.used, 0)} / ${bytes(d.total, 0)}`, freeText: drives.length === 2 ? `${drives.map((x) => `${x.name} ${bytes(x.free, 0)}`).join(" · ")} free` : `${bytes(drives.length ? drives.reduce((a, x) => a + x.free, 0) : d.free, 0)} free` } : null,
      // A meter for each: the drives on Windows, elsewhere the one disk.
      disks: drives.length
        ? drives.map((x) => ({ name: x.name, pct: pctOf(x.used, x.total), usedText: usedOfTotal(x) }))
        : d ? [{ name: "Disk", pct: pctOf(d.used, d.total), usedText: `${bytes(d.used, 0)} / ${bytes(d.total, 0)}` }] : [],
      battery: b ? { pct: b.pct, state: b.state, charging: b.state !== "on battery", tone: b.state === "on battery" ? tone(100 - b.pct, 80, 90, "leaf") : "leaf", detail: [b.state, b.timeText, b.power].filter(Boolean).join(" · ") } : null,
      sensorHint: os.sensorHint,
      // 🌡 and ⚡ carry the emoji selector (U+FE0F): without it the terminal
      // gives 🌡 one cell, draws it in two, and it covers the space after it.
      band: [`CPU ${cpuPct}%`, memPct != null ? `mem ${memPct}%` : null, rx != null ? `🛜 ↓${net.rxText} ↑${net.txText}` : null, Number.isFinite(sen?.cpuTemp) ? `🌡\uFE0F ${celsius(sen.cpuTemp)}` : null, b ? `${b.state === "on battery" ? "▯" : "⚡\uFE0F"} ${b.pct}%` : null].filter(Boolean).join(" · "),
      // The room's share: a card, a label and its figures on each line.
      share: [
        `Monitor · ${t.cores} cores`,
        `CPU      ${cpuPct}%${load.length ? ` · load ${load[0].toFixed(2)}` : ""}${Number.isFinite(sen?.cpuTemp) ? ` · ${celsius(sen.cpuTemp)}` : ""}`,
        m ? `Memory   ${memPct}% · ${bytes(m.used)} / ${bytes(m.total, 0)}` : null,
        gpu?.pct != null ? `GPU      ${gpu.pct}%` : null,
        ...drives.map((x) => `Disk ${x.name}  ${pctOf(x.used, x.total)}% · ${bytes(x.free, 0)} free`),
        d && !drives.length ? `Disk     ${pctOf(d.used, d.total)}% · ${bytes(d.free, 0)} free` : null,
        rx != null ? `Network  ↓ ${net.rxText}  ↑ ${net.txText}` : null,
        b ? `Battery  ${b.pct}% · ${b.state}` : null,
      ].filter(Boolean).join("\n"),
      alerts,
    };
  },
};

// For tests: forget every room's last sample.
export function resetSamples() {
  samples.clear();
}

export { GB };
