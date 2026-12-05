#!/usr/bin/env node
// Extracts named businesses (OSM POI nodes) into shared/kelowna-poi.json: [name, kind, x_px, y_px]
// Usage: node tools/build-pois.js <dir with kelowna_pois.geojson>
// Data: (c) OpenStreetMap contributors, ODbL.
'use strict';
const fs = require('fs'), path = require('path');
const C = require('../shared/common.js');
const dir = process.argv[2];
const meta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'shared', 'kelowna.json'), 'utf8'));
const { lat0, lon0, dLat, dLon } = meta.window; const N = lat0 + C.H * dLat;
const KINDS = { restaurant: 'food', fast_food: 'food', cafe: 'cafe', pub: 'bar', bar: 'bar', alcohol: 'bar', bank: 'bank', pharmacy: 'health', dentist: 'health', clinic: 'health', doctors: 'health', hospital: 'health',
  fuel: 'fuel', supermarket: 'shop', convenience: 'shop', clothes: 'shop', mobile_phone: 'shop', department_store: 'shop', electronics: 'shop', hardware: 'shop', bakery: 'food', beauty: 'beauty', hairdresser: 'beauty',
  cinema: 'fun', theatre: 'fun', hotel: 'hotel', motel: 'hotel', school: 'school', college: 'school', university: 'school', library: 'school', post_office: 'post', place_of_worship: 'church', car_rental: 'car', car_wash: 'car', car_repair: 'car', car: 'car' };
const feats = JSON.parse(fs.readFileSync(path.join(dir, 'kelowna_pois.geojson'), 'utf8')).features;
const out = [], seen = [];
for (const f of feats) {
  const p = f.properties; const name = p.brand || p.name; if (!name || !f.geometry) continue;
  const k = KINDS[p.shop] || KINDS[p.amenity] || KINDS[p.tourism]; if (!k) continue;
  const [lon, lat] = f.geometry.coordinates;
  const x = Math.round((lon - lon0) / dLon * C.TILE), y = Math.round((N - lat) / dLat * C.TILE);
  if (x < 0 || y < 0 || x >= C.W * C.TILE || y >= C.H * C.TILE) continue;
  if (seen.some((s) => s[0] === name && Math.hypot(s[1] - x, s[2] - y) < 300)) continue;
  seen.push([name, x, y]);
  out.push([name.length > 26 ? name.slice(0, 25) + '…' : name, k, x, y, p.brand ? 1 : 0]);
}
fs.writeFileSync(path.join(__dirname, '..', 'shared', 'kelowna-poi.json'), JSON.stringify(out));
console.log(out.length, 'businesses');
