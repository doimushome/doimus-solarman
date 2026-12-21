"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");
const proto = plugin.__protocol;
const STATUS_ID = "doimus-solarman";

const dirs = [];
const servers = [];
const previousDataDir = process.env.DOIMUS_DATA;

after(() => {
  plugin.stop();
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  for (const server of servers) server.close();
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solarman-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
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

function checksum(bytes) {
  let sum = 0;
  for (const b of bytes) sum = (sum + b) & 0xff;
  return sum;
}

function modbusResponse(slave, func, regs) {
  const frame = Buffer.alloc(3 + regs.length * 2 + 2);
  frame[0] = slave;
  frame[1] = func;
  frame[2] = regs.length * 2;
  for (let i = 0; i < regs.length; i += 1) frame.writeUInt16BE(regs[i] & 0xffff, 3 + i * 2);
  frame.writeUInt16LE(crc16(frame.subarray(0, frame.length - 2)), frame.length - 2);
  return frame;
}

function v5Response(modbus, seq, serial, control = 0x15) {
  const total = 11 + 14 + modbus.length + 2;
  const frame = Buffer.alloc(total);
  frame[0] = 0xa5;
  frame.writeUInt16LE(14 + modbus.length, 1);
  frame[3] = 0x10;
  frame[4] = control;
  frame[5] = seq & 0xff;
  frame[6] = 0;
  frame.writeUInt32LE(serial >>> 0, 7);
  frame[11] = 0x02;
  frame[12] = 0x01;
  modbus.copy(frame, 25);
  frame[total - 2] = checksum(frame.subarray(1, total - 2));
  frame[total - 1] = 0x15;
  return frame;
}

function startFakeInverter(registers, options = {}) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 3) {
        const length = buffer.readUInt16LE(1);
        const total = 13 + length;
        if (buffer.length < total) return;
        const frame = buffer.subarray(0, total);
        buffer = buffer.subarray(total);
        const modbus = frame.subarray(26, frame.length - 2);
        const slave = modbus[0];
        const func = modbus[1];
        const start = modbus.readUInt16BE(2);
        const count = modbus.readUInt16BE(4);
        const regs = [];
        for (let i = 0; i < count; i += 1) regs.push(registers.get(start + i) || 0);
        const response = modbusResponse(slave, func, regs);
        const seq = frame[5];
        const serial = frame.readUInt32LE(7);
        const frames = [];
        if (options.keepalive) frames.push(v5Response(response, seq, serial, 0x47));
        frames.push(v5Response(response, seq, serial));
        socket.write(Buffer.concat(frames));
      }
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function waitFor(predicate, timeoutMs = 2500) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const step = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(step, 15);
    };
    step();
  });
}

function harness(config) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    logs: [],
    handlers: { command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) h.handlers[name] = null;
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action(...args);
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.meter = () => h.registered.find((d) => d.id.startsWith("solarman-"));
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop()?.state;
  return h;
}

function deyeRegisters() {
  const map = new Map();
  const set = (addr, value) => map.set(addr, value & 0xffff);
  set(0x00ba, 1000);
  set(0x00bb, 800);
  set(0x00bc, 400);
  set(0x00bd, 200);
  set(0x00b2, 900);
  set(0x00a9, 0x10000 - 600);
  set(0x00be, 0x10000 - 500);
  set(0x00b8, 78);
  set(0x003c, 52);
  set(0x003f, 105);
  set(0x0040, 0);
  set(0x0054, 18);
  set(0x0055, 42);
  set(0x0056, 0);
  set(0x0046, 7);
  set(0x0047, 3);
  set(0x004c, 12);
  set(0x004d, 40);
  return map;
}

function solisRegisters() {
  const map = new Map();
  const set = (addr, value) => map.set(addr, value & 0xffff);
  set(33049, 3000);
  set(33050, 100);
  set(33051, 0);
  set(33052, 0);
  set(33147, 850);
  set(33139, 55);
  set(33150, 400);
  set(33149, 0);
  set(33258, 150);
  set(33257, 0);
  set(33035, 60);
  set(33030, 100);
  set(33029, 0);
  set(33179, 20);
  set(33163, 8);
  set(33167, 4);
  set(33171, 15);
  set(33175, 30);
  return map;
}

describe("Solarman V5 protocol", () => {
  test("builds a Modbus read and wraps it in a valid V5 request", () => {
    const modbus = proto.buildModbusRead(1, 0x03, 0x003c, 0x001b);
    assert.strictEqual(modbus.length, 8);
    assert.strictEqual(modbus[0], 1);
    assert.strictEqual(modbus[1], 3);
    assert.strictEqual(modbus.readUInt16BE(2), 0x003c);
    assert.strictEqual(modbus.readUInt16BE(4), 0x001b);
    assert.strictEqual(modbus.readUInt16LE(6), crc16(modbus.subarray(0, 6)));

    const frame = proto.buildV5Request(modbus, 123456, 7);
    assert.strictEqual(frame[0], 0xa5);
    assert.strictEqual(frame.readUInt16LE(1), 15 + modbus.length);
    assert.strictEqual(frame[3], 0x10);
    assert.strictEqual(frame[4], 0x45);
    assert.strictEqual(frame[5], 7);
    assert.strictEqual(frame.readUInt32LE(7), 123456);
    assert.strictEqual(frame[11], 0x02);
    assert.strictEqual(frame[frame.length - 1], 0x15);
    assert.strictEqual(frame[frame.length - 2], checksum(frame.subarray(1, frame.length - 2)));
  });

  test("decodes a V5 response and its Modbus registers, skipping keep-alives", () => {
    const modbus = modbusResponse(1, 0x03, [100, 200]);
    const keepalive = v5Response(modbus, 7, 123456, 0x47);
    const response = v5Response(modbus, 7, 123456);
    assert.strictEqual(proto.decodeV5Frame(keepalive, 7, 123456), null);
    const decoded = proto.decodeV5Frame(response, 7, 123456);
    assert.deepStrictEqual(proto.parseModbusRegisters(decoded, 1, 0x03), [100, 200]);

    const corrupt = Buffer.from(response);
    corrupt[corrupt.length - 2] ^= 0xff;
    assert.throws(() => proto.decodeV5Frame(corrupt, 7, 123456), /checksum/);
    assert.throws(() => proto.decodeV5Frame(response, 8, 123456), /sequence/);
  });
});

describe("Solarman inverter profiles", () => {
  test("reads and decodes a Deye Hybrid over V5 with keep-alive frames", async () => {
    freshDataDir();
    const { port } = await startFakeInverter(deyeRegisters(), { keepalive: true });
    const reading = await proto.readProfile({
      host: "127.0.0.1",
      port,
      serial: 12345,
      slaveId: 1,
      profileKey: "deye_hybrid",
    });
    assert.strictEqual(reading.pv_power_w, 2400);
    assert.strictEqual(reading.load_power_w, 900);
    assert.strictEqual(reading.grid_power_w, 600);
    assert.strictEqual(reading.grid_import_w, 600);
    assert.strictEqual(reading.grid_export_w, 0);
    assert.strictEqual(reading.battery_power_w, 500);
    assert.strictEqual(reading.battery_soc, 78);
    assert.strictEqual(reading.today_production_kwh, 5.2);
    assert.strictEqual(reading.total_production_kwh, 10.5);
    assert.strictEqual(reading.today_load_kwh, 1.8);
    assert.strictEqual(reading.today_battery_charge_kwh, 0.7);
    assert.strictEqual(reading.today_battery_discharge_kwh, 0.3);
    assert.strictEqual(reading.today_import_kwh, 1.2);
    assert.strictEqual(reading.today_export_kwh, 4);
  });

  test("reads and decodes a Solis Hybrid over V5", async () => {
    freshDataDir();
    const { port } = await startFakeInverter(solisRegisters());
    const reading = await proto.readProfile({
      host: "127.0.0.1",
      port,
      serial: 67890,
      slaveId: 1,
      profileKey: "solis_hybrid",
    });
    assert.strictEqual(reading.pv_power_w, 3000);
    assert.strictEqual(reading.load_power_w, 850);
    assert.strictEqual(reading.grid_power_w, 150);
    assert.strictEqual(reading.battery_power_w, 400);
    assert.strictEqual(reading.battery_soc, 55);
    assert.strictEqual(reading.today_production_kwh, 6);
    assert.strictEqual(reading.total_production_kwh, 10);
    assert.strictEqual(reading.today_load_kwh, 2);
    assert.strictEqual(reading.today_battery_charge_kwh, 0.8);
    assert.strictEqual(reading.today_battery_discharge_kwh, 0.4);
    assert.strictEqual(reading.today_import_kwh, 1.5);
    assert.strictEqual(reading.today_export_kwh, 3);
  });
});

describe("Solarman plugin", () => {
  test("publishes the Solar card and production meter, toggles and reports errors", async () => {
    freshDataDir();
    const { server, port } = await startFakeInverter(deyeRegisters());
    const config = {
      host: "127.0.0.1",
      port,
      serial: 12345,
      profile: "deye_hybrid",
      slave_id: 1,
      poll_seconds: 60,
    };
    const h = harness(config);
    plugin.start(config, h.api);

    await waitFor(() => h.status() && h.status().pv_power === 2400);
    const card = h.card();
    assert.strictEqual(card.name, "Solar");
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "energy");
    assert.strictEqual(card.metadata.ui.sections[0].rows.length, 7);
    assert.strictEqual(card.state.status_text, "Producing 2.4 kW — battery 78%");
    assert.strictEqual(card.state.today_production_kwh, 5.2);
    assert.match(card.state.details, /Solar 2\.4 kW · House 900 W · Grid 600 W import/);
    assert.match(card.state.details, /Battery 78% — charging 500 W/);
    assert.match(card.state.details, /Today: 5\.2 kWh produced, 1\.8 kWh used/);

    const meter = h.meter();
    assert.strictEqual(meter.id, "solarman-12345");
    assert.strictEqual(meter.type, "meter");
    assert.strictEqual(meter.metadata.virtual, true);
    assert.strictEqual(meter.metadata.hidden, true);
    assert.strictEqual(meter.metadata.icon, "energy");
    assert.strictEqual(meter.metadata.energy_role, "production");
    assert.strictEqual(meter.state.power, 2400);
    assert.strictEqual(meter.state.energy, 10.5);
    assert.strictEqual(meter.state.battery_soc, 78);

    const testResult = await h.action("testConfig");
    assert.strictEqual(testResult.ok, true);
    assert.match(testResult.message, /Connected — 2\.4 kW solar/);

    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().status_text, "Paused — solar monitoring is off");
    assert.strictEqual(await plugin.__poll(), null);

    h.command(STATUS_ID, "on", true);
    await waitFor(() => h.status() && h.status().on === true);
    await waitFor(() => h.status() && h.status().pv_power === 2400);

    server.close();
    servers.pop();
    await plugin.__poll();
    await waitFor(() => h.status() && /unreachable/i.test(h.status().status_text));
    assert.match(h.status().details, /Could not read the inverter|Last error/);
    plugin.stop();
  });

  test("shows setup guidance when host or serial is missing", () => {
    freshDataDir();
    const config = { host: "", serial: "", profile: "deye_hybrid" };
    const h = harness(config);
    plugin.start(config, h.api);
    const card = h.card();
    assert.match(card.state.status_text, /Setup required/);
    assert.match(card.state.details, /inverter IP address and logger serial/);
    assert.strictEqual(plugin.__status().configured, false);
    plugin.stop();
  });
});
