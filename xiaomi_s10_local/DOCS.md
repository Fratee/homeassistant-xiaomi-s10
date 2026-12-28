# Xiaomi Robot Vacuum S10 Local — Home Assistant Add-on

Control your Xiaomi Robot Vacuum S10 (`ijai.vacuum.v17`) locally over LAN with an interactive floorplan web UI right inside your Home Assistant sidebar (Ingress), automatic Mosquitto MQTT Auto-Discovery, live floorplan camera entity, cleaning history, and issue alerts.

## Configuration

1. Set **`robot_ip`** to your vacuum's local IP address (recommended: assign a static DHCP lease on your router).
2. Set **`robot_token`** to your 32-character hexadecimal MiIO device token.
3. Leave **`mqtt_host`**, **`mqtt_username`**, and **`mqtt_password`** empty to auto-connect to the official Home Assistant **Mosquitto broker** add-on via Supervisor.
4. Start the add-on and open **Xiaomi S10** in your Home Assistant sidebar!
5. Click **Sync from Cloud** once (QR code scan) to cache your floorplans inside `/data/maps/` (automatically included in Home Assistant backups).

## Entities Created via MQTT Auto-Discovery

Under device **Xiaomi Robot Vacuum S10**:
- `vacuum.xiaomi_robot_vacuum_s10` — Start, pause, stop, return to dock, locate, fan speed, and `vacuum.send_command`
- `camera.xiaomi_robot_vacuum_s10_floorplan_map` — Live floorplan PNG with rooms, charger, robot marker, and color-coded cleaning/navigation path
- `binary_sensor.xiaomi_robot_vacuum_s10_needs_attention` — Turns `ON` on faults, low battery, low consumables, dust box removed, or offline
- `sensor.*` — Battery, Status, Active Task, Cleaning Area, Cleaning Time, Consumables (Main Brush, Side Brush, HEPA Filter, Mop Pad), Tank, Mop Attached, Last Alert, Total Cleanings, Total Cleaned Area
- `select.*` — Cleaning Mode, Suction Power, Water Flow, Mop Pattern
- `switch.*` — Double Clean (2x), Carpet Boost
- `button.xiaomi_robot_vacuum_s10_clean_<room>` — One-tap button per room on your map (`Clean Kitchen`, `Clean Toilet`, etc.)
- `button.xiaomi_robot_vacuum_s10_acknowledge_alerts` & `button.xiaomi_robot_vacuum_s10_sync_map_from_cloud`

## Interactive Lovelace Dashboard Card (Works over HTTPS / Nabu Casa / Mobile App)

The add-on **automatically installs and updates** `/config/www/xiaomi-s10-card.js` every time it starts!

1. Start (or restart) the add-on.
2. In Home Assistant go to **Settings → Dashboards → ⋮ (top right) → Resources → Add Resource**:
   - **URL:** `/local/xiaomi-s10-card.js`
   - **Resource type:** `JavaScript Module`
3. Hard-refresh your browser (`Ctrl+Shift+R`), click **Edit Dashboard → Add Card**, and pick **Xiaomi S10 Interactive Floorplan** (or paste YAML):
```yaml
type: custom:xiaomi-s10-card
show_legend: true   # set to false to hide the Cleaning/Navigating legend
show_controls: true # set to false to hide Start/Pause/Dock/Locate buttons
show_rooms: true    # set to false to hide the room chips row below the map
```

## Example Automations

### Mobile Notification When Robot Needs Attention
```yaml
alias: Xiaomi S10 Needs Attention
trigger:
  - platform: state
    entity_id: binary_sensor.xiaomi_robot_vacuum_s10_needs_attention
    to: "on"
action:
  - service: notify.mobile_app_your_phone
    data:
      title: "Xiaomi S10: {{ state_attr('sensor.xiaomi_robot_vacuum_s10_last_alert', 'last_title') }}"
      message: "{{ state_attr('sensor.xiaomi_robot_vacuum_s10_last_alert', 'last_message') }}"
```

### Clean Specific Rooms by Name via `vacuum.send_command`
```yaml
service: vacuum.send_command
target:
  entity_id: vacuum.xiaomi_robot_vacuum_s10
data:
  command: '{"action":"clean_rooms","rooms":["Kitchen","Toilet 2"]}'
```
