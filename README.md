# doimus-solarman

Local Doimus solar telemetry for inverters with a **Solarman WiFi stick
logger**. It talks to the logger over your LAN (Solarman V5, port 8899), reads
production, battery, grid and house load, and adds a **Solar** intelligence
card plus a virtual production meter for the hub.

It adds no cloud account and no vendor app.

## What it does

- Connects to the Solarman stick logger by IP and serial number (no cloud).
- Reads the inverter registers for the selected profile:
  - **Deye Hybrid**
  - **Solis Hybrid**
- Publishes a visible **Solar** card in Intelligence with:
  - plain-language status (producing / battery level / unreachable),
  - live solar, house and grid power,
  - battery state of charge,
  - today's production,
  - an expandable details block (grid direction, battery charging or
    discharging, today's energy totals).
- Publishes a hidden virtual **Solar production** meter (`solarman-<serial>`)
  with `metadata.energy_role = "production"` for the hub's energy role.
- State keys for automations: `on`, `status_text`, `pv_power`, `load_power`,
  `grid_power`, `battery_soc`, `battery_power`, `today_production_kwh`,
  `total_production_kwh`, `details`.
- The master switch state is stored in `$DOIMUS_DATA/doimus-solarman.json`.

## Setup

1. Find the IP address and serial number of the Solarman stick logger (printed
   on the stick; also visible in your router's device list or the vendor app).
2. Install the plugin and enter **Inverter IP address**, **Logger serial
   number**, and the matching **Inverter profile**.
3. Tap **Test connection** to check the logger answers.
4. Open **Intelligence → Solar** and switch it on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Inverter IP address | — | LAN address of the Solarman WiFi stick logger. |
| Logger serial number | — | Serial number printed on the stick. |
| Inverter profile | Deye Hybrid | Register map used to read the inverter. |
| Poll interval (s) | 60 | How often the inverter is read. |
| Modbus slave ID | 1 | Usually 1; change only if your logger uses another ID. |
| Logger port | 8899 | Solarman V5 TCP port. |

## Data conventions

- `grid_power` / `grid_power_w`: positive means importing from the grid,
  negative means exporting.
- `battery_power` / `battery_power_w`: positive means charging the battery,
  negative means discharging.
- Energy values are in kWh; today values reset at midnight on the inverter.
- Solis Hybrid grid sign follows the inverter's meter active power register
  and may need reversing on some firmware; the Solar card shows whether it is
  importing or exporting.

## Limits

- Only the **Deye Hybrid** and **Solis Hybrid** profiles are included. Other
  Solarman-supported inverters can be added as profiles.
- Only telemetry is read; no inverter settings are written.
- The Solarman stick usually accepts one TCP connection at a time, so close
  Solarman cloud/other polling clients if the stick refuses connections.

## Development

```bash
npm test
node --check index.js
```

## Credits

Solarman referred to [pysolarmanv5](https://github.com/jmccrohan/pysolarmanv5)
and [ha-solarman](https://github.com/davidrapan/ha-solarman) (both MIT) as
starting references and was extended for Doimus with a standalone V5 client,
Deye/Solis hybrid profiles, a production-role meter and a plain-language Solar
intelligence card. The implementation was written independently for the Doimus
plugin SDK: no upstream source code or assets were copied. See
[NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
