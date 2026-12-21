"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

// doimus-solarman — local Solarman stick-logger telemetry. It speaks the
// Solarman V5 TCP protocol (Modbus RTU inside V5 frames) to the inverter's
// WiFi logger, decodes a small set of registers for the selected inverter
// profile, and publishes a Solar intelligence card plus a hidden production
// meter for the hub's energy role.

const STATUS_ID = "doimus-solarman";
const DATA_FILE = "doimus-solarman.json";
const DEFAULT_TIMEOUT_MS = 8000;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "pv_power", label: "Solar", unit: "W" },
        { type: "value", key: "load_power", label: "House", unit: "W" },
        { type: "value", key: "grid_power", label: "Grid", unit: "W" },
        { type: "value", key: "battery_soc", label: "Battery", unit: "%" },
        { type: "value", key: "today_production_kwh", label: "Produced today", unit: "kWh" },
        { type: "value", key: "details", label: "Details", format: "long_text" },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Solarman] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function formatW(watts) {
  const n = Math.abs(Number(watts) || 0);
  return n >= 1000 ? `${round(n / 1000, 1)} kW` : `${Math.round(n)} W`;
}

// ── Solarman V5 frame + Modbus RTU helpers ────────────────────────────────

function checksum(bytes) {
  let sum = 0;
  for (const b of bytes) sum = (sum + b) & 0xff;
  return sum;
}

function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }
  return crc & 0xffff;
}

function buildModbusRead(slaveId, readCode, start, count) {
  const frame = Buffer.alloc(8);
  frame[0] = slaveId & 0xff;
  frame[1] = readCode & 0xff;
  frame.writeUInt16BE(start & 0xffff, 2);
  frame.writeUInt16BE(count & 0xffff, 4);
  const crc = crc16(frame.subarray(0, 6));
  frame.writeUInt16LE(crc, 6);
  return frame;
}

function buildV5Request(modbusFrame, serial, seq) {
  const total = 11 + 15 + modbusFrame.length + 2;
  const frame = Buffer.alloc(total);
  frame[0] = 0xa5;
  frame.writeUInt16LE(15 + modbusFrame.length, 1);
  frame[3] = 0x10;
  frame[4] = 0x45;
  frame[5] = seq & 0xff;
  frame[6] = 0;
  frame.writeUInt32LE(serial >>> 0, 7);
  frame[11] = 0x02;
  modbusFrame.copy(frame, 26);
  frame[total - 2] = checksum(frame.subarray(1, total - 2));
  frame[total - 1] = 0x15;
  return frame;
}

function decodeV5Frame(frame, seq, serial) {
  if (frame[0] !== 0xa5 || frame[frame.length - 1] !== 0x15) {
    throw new Error("Invalid Solarman frame start or end");
  }
  const length = frame.readUInt16LE(1);
  if (frame.length !== 13 + length) throw new Error("Solarman frame length mismatch");
  if (frame[frame.length - 2] !== checksum(frame.subarray(1, frame.length - 2))) {
    throw new Error("Solarman frame checksum mismatch");
  }
  if (frame[4] !== 0x15) return null; // keep-alive / protocol frame, not a response
  if (frame[5] !== (seq & 0xff)) throw new Error("Solarman sequence mismatch");
  if (frame.readUInt32LE(7) !== (serial >>> 0)) throw new Error("Solarman logger serial mismatch");
  if (frame[11] !== 0x02) throw new Error("Invalid Solarman frame type");
  return frame.subarray(25, frame.length - 2);
}

function parseModbusRegisters(frame, slaveId, readCode) {
  if (frame.length < 5) throw new Error("Solarman response has no Modbus data");
  const expected = crc16(frame.subarray(0, frame.length - 2));
  if (frame.readUInt16LE(frame.length - 2) !== expected) {
    throw new Error("Modbus response checksum mismatch");
  }
  if (frame[0] !== (slaveId & 0xff)) throw new Error("Unexpected Modbus slave ID");
  const fn = frame[1];
  if (fn & 0x80) throw new Error(`Inverter Modbus exception ${frame[2]}`);
  if (fn !== readCode) throw new Error(`Unexpected Modbus function code ${fn}`);
  const byteCount = frame[2];
  if (byteCount % 2 !== 0 || frame.length < 3 + byteCount + 2) {
    throw new Error("Invalid Modbus register payload");
  }
  const regs = [];
  for (let i = 0; i < byteCount; i += 2) regs.push(frame.readUInt16BE(3 + i));
  return regs;
}

function readRegisters({ host, port, serial, slaveId, readCode, start, count, seq, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error(`Timed out after ${timeoutMs} ms waiting for the inverter`)),
      timeoutMs,
    );

    function finish(error, regs) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      if (error) reject(error);
      else resolve(regs);
    }

    socket.on("connect", () => {
      socket.write(buildV5Request(buildModbusRead(slaveId, readCode, start, count), serial, seq));
    });

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 3) {
        const length = buffer.readUInt16LE(1);
        const total = 13 + length;
        if (total < 15 || total > 4096) {
          finish(new Error("Invalid Solarman frame length"));
          return;
        }
        if (buffer.length < total) return;
        const frame = buffer.subarray(0, total);
        buffer = buffer.subarray(total);
        try {
          const modbus = decodeV5Frame(frame, seq, serial);
          if (modbus === null) continue;
          finish(null, parseModbusRegisters(modbus, slaveId, readCode));
          return;
        } catch (error) {
          finish(error);
          return;
        }
      }
    });

    socket.on("error", (error) => finish(error));
    socket.on("close", () => {
      if (!settled) finish(new Error("Connection closed by the inverter"));
    });
  });
}

// ── Inverter profiles ─────────────────────────────────────────────────────

function makeRegisterReader(blocks) {
  return (address) => {
    for (const block of blocks) {
      const offset = address - block.start;
      if (offset >= 0 && offset < block.regs.length) return block.regs[offset];
    }
    throw new Error(`Register ${address} was not read from the inverter`);
  };
}

function u16(reg, address) {
  return reg(address) & 0xffff;
}

function signed16(reg, address) {
  const value = u16(reg, address);
  return value & 0x8000 ? value - 0x10000 : value;
}

function u32(reg, lowAddress, highAddress) {
  return u16(reg, lowAddress) + u16(reg, highAddress) * 65536;
}

function signed32(reg, lowAddress, highAddress) {
  const value = u32(reg, lowAddress, highAddress);
  return value >= 0x80000000 ? value - 0x100000000 : value;
}

const PROFILES = {
  deye_hybrid: {
    readCode: 0x03,
    blocks: [
      { start: 0x009d, count: 0x23 },
      { start: 0x003c, count: 0x1b },
    ],
    decode(reg) {
      const pvPowerW = u16(reg, 0x00ba) + u16(reg, 0x00bb) + u16(reg, 0x00bc) + u16(reg, 0x00bd);
      const loadPowerW = signed16(reg, 0x00b2);
      // Deye reports grid export and battery discharge as positive raw values;
      // expose grid power as positive import and battery power as positive charge.
      const gridPowerW = -signed16(reg, 0x00a9);
      const batteryPowerW = -signed16(reg, 0x00be);
      return {
        pv_power_w: round(pvPowerW, 0),
        load_power_w: round(loadPowerW, 0),
        grid_power_w: round(gridPowerW, 0),
        grid_import_w: round(Math.max(0, gridPowerW), 0),
        grid_export_w: round(Math.max(0, -gridPowerW), 0),
        battery_power_w: round(batteryPowerW, 0),
        battery_soc: round(clamp(u16(reg, 0x00b8), 0, 100), 0),
        today_production_kwh: round(u16(reg, 0x003c) * 0.1, 2),
        total_production_kwh: round(u32(reg, 0x003f, 0x0040) * 0.1, 2),
        today_load_kwh: round(u16(reg, 0x0054) * 0.1, 2),
        today_battery_charge_kwh: round(u16(reg, 0x0046) * 0.1, 2),
        today_battery_discharge_kwh: round(u16(reg, 0x0047) * 0.1, 2),
        today_import_kwh: round(u16(reg, 0x004c) * 0.1, 2),
        today_export_kwh: round(u16(reg, 0x004d) * 0.1, 2),
      };
    },
  },
  solis_hybrid: {
    readCode: 0x04,
    blocks: [
      { start: 33029, count: 24 },
      { start: 33134, count: 46 },
      { start: 33257, count: 2 },
    ],
    decode(reg) {
      const pvPowerW =
        u16(reg, 33049) * 0.1 * (u16(reg, 33050) * 0.1) +
        u16(reg, 33051) * 0.1 * (u16(reg, 33052) * 0.1);
      const loadPowerW = u16(reg, 33147);
      const gridPowerW = signed32(reg, 33258, 33257);
      const batteryPowerW = signed32(reg, 33150, 33149);
      return {
        pv_power_w: round(pvPowerW, 0),
        load_power_w: round(loadPowerW, 0),
        grid_power_w: round(gridPowerW, 0),
        grid_import_w: round(Math.max(0, gridPowerW), 0),
        grid_export_w: round(Math.max(0, -gridPowerW), 0),
        battery_power_w: round(batteryPowerW, 0),
        battery_soc: round(clamp(u16(reg, 33139), 0, 100), 0),
        today_production_kwh: round(u16(reg, 33035) * 0.1, 2),
        total_production_kwh: round(u32(reg, 33030, 33029) * 0.1, 2),
        today_load_kwh: round(u16(reg, 33179) * 0.1, 2),
        today_battery_charge_kwh: round(u16(reg, 33163) * 0.1, 2),
        today_battery_discharge_kwh: round(u16(reg, 33167) * 0.1, 2),
        today_import_kwh: round(u16(reg, 33171) * 0.1, 2),
        today_export_kwh: round(u16(reg, 33175) * 0.1, 2),
      };
    },
  },
};

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const host = String(cfg.host || "").trim();
  const serialNumber = num(cfg.serial, 0);
  return {
    host,
    serial: serialNumber > 0 ? Math.floor(serialNumber) : 0,
    profileKey: PROFILES[cfg.profile] ? cfg.profile : "deye_hybrid",
    port: Math.round(clamp(num(cfg.port, 8899), 1, 65535)),
    slaveId: Math.round(clamp(num(cfg.slave_id, 1), 1, 247)),
    pollMs: Math.round(clamp(num(cfg.poll_seconds, 60), 10, 3600) * 1000),
  };
}

async function readProfile(cfg) {
  const profile = PROFILES[cfg.profileKey];
  const blocks = [];
  let seq = 1 + Math.floor(Math.random() * 254);
  for (const block of profile.blocks) {
    const regs = await readRegisters({
      host: cfg.host,
      port: cfg.port,
      serial: cfg.serial,
      slaveId: cfg.slaveId,
      readCode: profile.readCode,
      start: block.start,
      count: block.count,
      seq,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    blocks.push({ start: block.start, regs });
    seq = (seq % 255) + 1;
  }
  const reading = profile.decode(makeRegisterReader(blocks));
  return {
    ...reading,
    profile_key: cfg.profileKey,
    last_update: new Date().toISOString(),
  };
}

// ── Plugin state + publishing ─────────────────────────────────────────────

function batteryState(reading) {
  if (reading.battery_power_w > 50) return "charging";
  if (reading.battery_power_w < -50) return "discharging";
  return "idle";
}

function gridState(reading) {
  if (reading.grid_power_w > 50) return "importing";
  if (reading.grid_power_w < -50) return "exporting";
  return "idle";
}

function statusText(current, reading, error) {
  if (!current.configured) return "Setup required — enter the inverter IP and logger serial";
  if (!current.enabled) return "Paused — solar monitoring is off";
  if (error) return reading ? "Inverter unreachable — showing last reading" : "Inverter unreachable";
  if (!reading) return "Waiting for inverter data";
  const battery = `${Math.round(reading.battery_soc)}%`;
  if (reading.pv_power_w >= 10) return `Producing ${formatW(reading.pv_power_w)} — battery ${battery}`;
  return `Not producing — battery ${battery}`;
}

function detailsFor(reading) {
  const battery = batteryState(reading);
  const grid = gridState(reading);
  const batteryLine =
    battery === "charging"
      ? `charging ${formatW(reading.battery_power_w)}`
      : battery === "discharging"
        ? `discharging ${formatW(reading.battery_power_w)}`
        : "idle";
  const gridLine =
    grid === "importing"
      ? `${formatW(reading.grid_power_w)} import`
      : grid === "exporting"
        ? `${formatW(reading.grid_power_w)} export`
        : "idle";
  const lines = [
    `Solar ${formatW(reading.pv_power_w)} · House ${formatW(reading.load_power_w)} · Grid ${gridLine}`,
    `Battery ${Math.round(reading.battery_soc)}% — ${batteryLine}`,
    `Today: ${reading.today_production_kwh} kWh produced, ${reading.today_load_kwh} kWh used`,
    `Grid today: ${reading.today_import_kwh} kWh imported, ${reading.today_export_kwh} kWh exported`,
  ];
  if (reading.total_production_kwh !== undefined) {
    lines.push(`Total produced: ${reading.total_production_kwh} kWh`);
  }
  return lines.join("\n");
}

function cardPatch(current, reading, error) {
  let details;
  if (!current.configured) {
    details = "Set the inverter IP address and logger serial number in the plugin settings.";
  } else if (error && !reading) {
    details = `Could not read the inverter: ${error}\nCheck the inverter IP, logger serial and profile.`;
  } else if (!reading) {
    details = "Waiting for the first reading from the inverter.";
  } else {
    details = detailsFor(reading);
  }
  const patch = {
    on: current.enabled,
    status_text: statusText(current, reading, error),
    pv_power: reading ? round(reading.pv_power_w, 0) : "",
    load_power: reading ? round(reading.load_power_w, 0) : "",
    grid_power: reading ? round(reading.grid_power_w, 0) : "",
    battery_soc: reading ? round(reading.battery_soc, 0) : "",
    battery_power: reading ? round(reading.battery_power_w, 0) : "",
    today_production_kwh: reading ? round(reading.today_production_kwh, 2) : "",
    total_production_kwh: reading ? round(reading.total_production_kwh, 2) : "",
    details,
  };
  if (error && reading) {
    patch.details = `${details}\nLast error: ${error}`;
  }
  return patch;
}

function statusDevice(patch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Solar",
    type: "sensor",
    capabilities: Object.keys(patch),
    state: patch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "energy",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function meterIdFor(serial) {
  return `solarman-${serial}`;
}

function meterDevice(serial, reading) {
  const statePatch = {
    power: round(reading.pv_power_w, 0),
    energy: round(reading.total_production_kwh, 2),
    pv_power: round(reading.pv_power_w, 0),
    load_power: round(reading.load_power_w, 0),
    grid_power: round(reading.grid_power_w, 0),
    grid_import: round(reading.grid_import_w, 0),
    grid_export: round(reading.grid_export_w, 0),
    battery_power: round(reading.battery_power_w, 0),
    battery_soc: round(reading.battery_soc, 0),
    today_production_kwh: round(reading.today_production_kwh, 2),
    total_production_kwh: round(reading.total_production_kwh, 2),
    today_load_kwh: round(reading.today_load_kwh, 2),
    today_import_kwh: round(reading.today_import_kwh, 2),
    today_export_kwh: round(reading.today_export_kwh, 2),
    today_battery_charge_kwh: round(reading.today_battery_charge_kwh, 2),
    today_battery_discharge_kwh: round(reading.today_battery_discharge_kwh, 2),
    updated_at: reading.last_update,
  };
  return {
    id: meterIdFor(serial),
    name: "Solar production",
    type: "meter",
    capabilities: Object.keys(statePatch),
    state: statePatch,
    metadata: {
      virtual: true,
      hidden: true,
      icon: "energy",
      energy_role: "production",
      profile: reading.profile_key,
      source: "solarman",
    },
  };
}

function publishCard(current, reading = current.lastReading, error = current.lastError) {
  const patch = cardPatch(current, reading, error);
  const subtitle = patch.status_text;
  if (!current.cardRegistered) {
    current.api.registerDevice(statusDevice(patch, subtitle));
    current.cardRegistered = true;
  } else {
    current.api.updateDeviceState(STATUS_ID, patch);
    if (subtitle !== current.subtitle) {
      current.api.registerDevice(statusDevice(patch, subtitle));
    }
  }
  current.subtitle = subtitle;
}

function publishMeter(current, reading) {
  const device = meterDevice(current.cfg.serial, reading);
  if (!current.meterRegistered) {
    current.api.registerDevice(device);
    current.meterRegistered = true;
  } else {
    current.api.updateDeviceState(device.id, device.state);
  }
}

async function pollCurrent(current) {
  if (!current || current.stopped || current.polling) return null;
  if (!current.configured || !current.enabled) return null;
  current.polling = true;
  try {
    const reading = await readProfile(current.cfg);
    if (current.stopped) return null;
    current.lastReading = reading;
    current.lastError = null;
    publishMeter(current, reading);
    publishCard(current, reading, null);
    log(
      "debug",
      `Solar ${Math.round(reading.pv_power_w)} W, house ${Math.round(reading.load_power_w)} W, battery ${Math.round(reading.battery_soc)}%`,
    );
    return reading;
  } catch (error) {
    if (!current.stopped) {
      current.lastError = error.message || String(error);
      publishCard(current, current.lastReading, current.lastError);
      log("warn", `read failed: ${current.lastError}`);
    }
    return null;
  } finally {
    if (!current.stopped) current.polling = false;
  }
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    configured: Boolean(cfg.host) && cfg.serial > 0,
    enabled: readEnabled(),
    lastReading: null,
    lastError: null,
    cardRegistered: false,
    meterRegistered: false,
    subtitle: null,
    polling: false,
    timer: null,
    disposers: [],
    stopped: false,
  };
  const current = state;

  publishCard(current, null, null);

  current.disposers.push(
    api.onCommand((id, key, value) => {
      if (!state || state.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      publishCard(current, current.lastReading, current.lastError);
      if (current.enabled) pollCurrent(current);
      log("info", current.enabled ? "Solar monitoring enabled from the app" : "Solar monitoring paused from the app");
    }),
  );

  current.disposers.push(
    api.onAction(async (action) => {
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current.configured) {
        return { ok: false, message: "Set the inverter IP address and logger serial first." };
      }
      try {
        const reading = await readProfile(current.cfg);
        return {
          ok: true,
          message: `Connected — ${formatW(reading.pv_power_w)} solar, battery ${Math.round(reading.battery_soc)}%, house ${formatW(reading.load_power_w)}.`,
        };
      } catch (error) {
        return { ok: false, message: `Could not reach the inverter: ${error.message || error}` };
      }
    }),
  );

  current.timer = setInterval(() => pollCurrent(current), cfg.pollMs);
  current.timer.unref();
  if (current.configured && current.enabled) pollCurrent(current);
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  state = null;
}

function __poll() {
  return pollCurrent(state);
}

function __status() {
  if (!state) return null;
  return {
    configured: state.configured,
    enabled: state.enabled,
    polling: state.polling,
    hasReading: Boolean(state.lastReading),
    meterRegistered: state.meterRegistered,
    profile: state.cfg.profileKey,
  };
}

module.exports = {
  start,
  setConfig,
  stop,
  __poll,
  __status,
  __protocol: {
    buildModbusRead,
    buildV5Request,
    decodeV5Frame,
    parseModbusRegisters,
    readRegisters,
    readProfile,
    PROFILES,
  },
};
