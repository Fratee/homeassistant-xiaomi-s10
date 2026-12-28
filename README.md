# Xiaomi Robot Vacuum S10 (`ijai.vacuum.v17`) — Local Control & Map App

Local Node.js control server and interactive floorplan web app that talks directly to your Xiaomi S10 over LAN using the Xiaomi MiIO UDP protocol (port `54321`).

## Configuration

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
