# Xiaomi Robot Vacuum S10 (`ijai.vacuum.v17`) — Local Control, Map & Home Assistant Add-on

Local Node.js control server, interactive floorplan web app, cleaning history, attention alerts, and **Home Assistant Add-on (Ingress + MQTT Auto-Discovery + Live Map Camera)** that talks directly to your Xiaomi S10 over LAN using the Xiaomi MiIO UDP protocol (port `54321`).

## Install as a Home Assistant Add-on (HAOS / Supervised)

### Option A: Via GitHub Add-on Repository URL
1. Push this repository to GitHub (make sure `npm run sync-addon` has been run so `xiaomi_s10_local/app/` is up to date).
2. In Home Assistant go to **Settings → Add-ons → Add-on Store → ⋮ → Repositories** and paste your GitHub repository URL.
3. Install **Xiaomi Robot Vacuum S10 Local**, set `robot_ip` and `robot_token` in the Configuration tab (leave MQTT fields blank to auto-connect to HA's **Mosquitto broker**), and start it.
4. Click **Xiaomi S10** in your Home Assistant sidebar!

### Option B: Local Add-on Copy
Copy the `xiaomi_s10_local/` folder directly into `/addons/xiaomi_s10_local/` on your Home Assistant host (e.g. via Samba/SSH), reload the Add-on Store, and install **Xiaomi Robot Vacuum S10 Local**.

### Entities Auto-Discovered in Home Assistant
- `vacuum.xiaomi_robot_vacuum_s10` (controls + fan speed + `vacuum.send_command`)
- `camera.xiaomi_robot_vacuum_s10_floorplan_map` (live rendered floorplan PNG with rooms, charger, robot marker & color-coded cleaning/navigation trail)
- `binary_sensor.xiaomi_robot_vacuum_s10_needs_attention` (`ON` on faults, low battery, low consumables, removed tank, or offline)
- `sensor.*` (battery, status, active task, area, time, consumables, last alert, lifetime runs & area)
- `select.*` (mode, suction, water flow, mop pattern) & `switch.*` (double clean, carpet boost)
- `button.xiaomi_robot_vacuum_s10_clean_<room>` (one button per room on your active map!)

### Interactive Lovelace Dashboard Card (Works over HTTPS / Nabu Casa / Mobile App)
1. Download `xiaomi-s10-card.js` from the add-on's **Settings** tab (or copy [lovelace/xiaomi-s10-card.js](lovelace/xiaomi-s10-card.js)) to `/config/www/xiaomi-s10-card.js` in Home Assistant.
2. Go to **Settings → Dashboards → ⋮ → Resources → Add Resource**:
   - URL: `/local/xiaomi-s10-card.js`
   - Type: **JavaScript Module**
3. Refresh your browser and add the **Xiaomi S10 Interactive Floorplan** card (minimal YAML: `type: custom:xiaomi-s10-card`).

## Standalone PC Usage

Reads `robot.md` (or `.env` / environment variables):

```text
model: ijai.vacuum.v17
ip: 192.168.1.102
token: <32-char-hex-token>
```

Optional environment variables:
- `PORT` (default `3000`)
- `HOST` (default `0.0.0.0`)
- `POLL_INTERVAL_MS` (default `4000`)

## Usage

```bash
# 1. Test read-only LAN connection to the robot
npm run probe

# 2. (Optional) One-time sync of saved floorplans from Xiaomi Cloud -> data/maps/
npm run sync-map

# 3. Start the local web app & REST API
npm start

# Run unit tests
npm test
```

Open **http://localhost:3000** (or `http://<PC-LAN-IP>:3000` from your phone).

## Map Support ("Sync Once → Run Locally")

Stock `ijai.vacuum.v17` firmware encrypts and uploads floorplan occupancy grids to Xiaomi FDS storage, while exposing real-time cleaning paths (`A10.12`) and room/zone/go-to commands (`A7.3`, `A9.8`, `A9.9`) locally over LAN:

- **One-time CLI sync:** Run `npm run sync-map` to download, decrypt (AES-128-ECB + zlib + `RobotMap.proto`), and cache `Map1`–`Map3` in `data/maps/`.
- **Web UI sync (optional):** Click **Sync from Cloud** on the Floorplan Map card. Leave "Save session" unchecked for a one-time sync, or check it for one-click re-syncs anytime (click **Forget Cloud Session** in Settings to remove it).
- **Raw `.bin` import:** Drag and drop a raw map `.bin` file onto the map canvas (or click **Import .bin**) to decrypt & parse locally using keys read directly from your robot (`P7.45` + `miIO.info`).
- **Interactive Canvas controls:**
  - **Tap Rooms:** Tap rooms directly on the floorplan to toggle selection and clean (`A7.3`).
  - **Drag Zone:** Draw one or more rectangles on the map and start zone cleaning (`A9.8` + `A9.3`).
  - **Click Go-To:** Click any spot on the map to drop a pin and send the robot there (`A9.9`).
  - **Live LAN Trail:** During active cleaning, live `(x, y, phi)` robot pose & path stream over SSE from `A10.12` (`get-cur-path`) — no cloud required.
