# The Parallel

A team strategy game with a GTA 2 look and feel, set on a real map of Kelowna built from OpenStreetMap data.
Four rival companies start in the dark. Explore together, then capture each other's headquarters.

## Run it

```
npm install
npm start          # http://localhost:3000
```

Open the page, pick a company and a role, and share the room code (`?room=myteam`) with teammates.
Works on desktop (WASD / arrows, Space, 1-2-3 pings, Enter chat) and iPad (on-screen stick + FIRE/PING).

## How it plays

- **Fog of war**: the whole city is black. Your team shares one explored map. Once explored, an area stays lit for good. Enemies are only shown while someone on your team can see them.
- **Companies**: Orchard Corp (Downtown), Lakeview Capital (South Pandosy), Summit Energy (North End), Hwy 97 Logistics (Orchard Park). Up to 6 players each.
- **Roles**: Driver (armoured, ramming hits 2x), Scout (fast, huge sight radius), Hacker (captures HQs 3x faster), Medic (heals nearby teammates).
- **Striker**: a tracked heavy gun carrier is parked at every HQ. Walk or drive up to it and press E to board (teammates only, one driver at a time); E again to climb out. 450 HP, slow, crushes cars, and its cannon (SPACE) does 75 direct damage plus a 240 px splash that hurts players, police, civilians and flattens buildings in a few hits. Your own car stays parked where you left it. A destroyed Striker is replaced at its HQ after 30 s, and capturing an HQ captures its Striker. Empty enemy Strikers can be shot up.
- **Capture**: sit inside an enemy HQ ring. Capture speed is attackers' weight minus defenders' weight. Hackers count 3x.
- **Absorption**: when a company loses its last HQ, its players are absorbed into the captor and share its map.
- **Win**: own all four HQs. The round then resets and the city goes dark again.
- **Teamwork tools**: pings (1 go here / 2 attack / 3 need help, or right-click), team chat, discovery announcements for landmarks.

## Layout

- `shared/common.js` constants, deterministic Kelowna tile map, car physics (used by server and client)
- `server/index.js` rooms, vision filtering, combat, capture, WebSocket + static server
- `public/` canvas client

## Deploy

Needs a host that supports long-lived WebSockets (not static hosting).
- **Render**: New > Blueprint > pick this repo (`render.yaml` is included). Free plan sleeps when idle.
- **Anywhere else**: `Dockerfile` included; the server reads `PORT`.
Then share `https://<your-url>/?room=<team-room-name>`.

## Map data

`shared/kelowna.json` (tiles + fine collision grid) and `shared/kelowna-vec.json` (smooth roads, water and building outlines for drawing) are generated from OpenStreetMap by `tools/build-map.js` (15 m per tile, 360x360 tiles
covering the lake shore, downtown, Pandosy, North End, Knox Mountain's slopes, Mission Creek and Orchard Park).
To rebuild: `node tools/build-map.js <folder with kelowna_*.geojson>`.
Westside and the lake bridge are not in the current extract (they lie outside the city boundary), so the bridge stops at the water.

Map data (c) OpenStreetMap contributors, ODbL. https://www.openstreetmap.org/copyright

## Scale

The world is drawn at real scale, about 8 px per metre: a car is ~4.5 m (36 px), residential streets 9 m, collector roads 13 m,
arterials and Highway 97 22 m. Collision uses the real building and shoreline outlines. Vision, speeds and capture radius are in the same units.

## Business signs
`tools/build-pois.js <geojson dir>` extracts named shops/restaurants/banks etc. from the OSM POI layer into `shared/kelowna-poi.json`. The client draws a name tag and a stylized badge (brand colour/initials or a category icon; not official logos) on explored areas. (c) OpenStreetMap contributors.
