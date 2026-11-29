// Offline location search quality checks.
import { setOrigin } from '../web/js/geo.js';
import { Places, tokenize } from '../server/places.js';

setOrigin(-97.7486, 30.3075);
const places = new Places(new URL('../data/graph/places.json', import.meta.url), { online: false });
console.log(`index: ${places.items.length} places, ${places.vocab.length} terms, loaded in ${places.loadMs} ms`);
let failures = 0;
const downtown = [-97.7431, 30.2672];
const CASES = [
  // [query, expect name contains, near]
  ['1000 congress', '1000 Congress Avenue', downtown],
  ['100 congress ave', '100 Congress Avenue', downtown],
  ['901 e 5th', '901 East 5th Street', downtown],
  ['1100 congress ave', '1100 Congress Avenue', downtown], // not mapped: nearest number
  ['texas state capitol', 'Texas State Capitol', downtown],
  ['capitol', 'Texas State Capitol', downtown],
  ['zilker park', 'Zilker Metropolitan Park', downtown],
  ['airport', 'Austin-Bergstrom International Airport', downtown],
  ['austin bergstrom', 'Austin-Bergstrom International Airport', downtown],
  ['the domain', 'Domain', downtown],
  ['whole foods', 'Whole Foods Market', downtown],
  ['mueller lake', 'Mueller Lake Park', downtown],
  ['guadalupe st', 'Guadalupe Street', downtown],
  ['s congress', 'South Congress', downtown],
  ['moody cen', 'Moody Center', downtown],
];
for (const [q, want, near] of CASES) {
  const t0 = performance.now();
  const r = places.searchOffline(q, near, 5);
  const ms = performance.now() - t0;
  const ok = r.length && r.slice(0, 2).some((x) => x.name.includes(want));
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${q.padEnd(22)} ${ms.toFixed(1).padStart(5)} ms → ${r.slice(0, 3).map((x) => `${x.name} (${x.detail}${x.dist != null ? `, ${(x.dist / 1609).toFixed(1)} mi` : ''})`).join(' | ')}`);
}
const gas = places.nearby('gas', downtown, 3);
console.log(`nearby gas: ${gas.map((x) => `${x.name} ${(x.dist / 1609).toFixed(1)} mi`).join(' | ')}`);
if (gas.length < 3) failures++;
if (tokenize("St. Edward's Univ").join(' ') !== 'street edwards university') failures++;
if (failures) {
  console.error(`${failures} search check(s) failed`);
  process.exit(1);
}
console.log('all search checks passed');
