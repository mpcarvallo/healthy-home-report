// Netlify serverless function: live "preview score" for The Healthy Home Report.
// Keys live in Netlify environment variables (Site settings -> Environment variables),
// NEVER in the front-end. The browser calls /.netlify/functions/score?address=...
//
// Env vars expected: OPENAQ_KEY, HOWLOUD_KEY, NREL_KEY
// Returns JSON: { ok, matched, overall, scores:{ air,noise,light } }

const GPA = { A:4, "A-":3.7, "B+":3.3, B:3, "B-":2.7, "C+":2.3, C:2, "C-":1.7, D:1, F:0 };

function band(value, table) {           // table best->worst: [minValue, letter, css, width]
  for (const [minv, letter, css, width] of table) if (value >= minv) return { letter, css, width };
  const l = table[table.length - 1];
  return { letter: l[1], css: l[2], width: l[3] };
}

async function getJSON(url, headers = {}) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function geocode(address) {
  const url = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
    + "?address=" + encodeURIComponent(address)
    + "&benchmark=Public_AR_Current&format=json";
  const d = await getJSON(url);
  const m = d.result.addressMatches[0];
  if (!m) throw new Error("Address not found");
  return { matched: m.matchedAddress, lat: m.coordinates.y, lon: m.coordinates.x };
}

async function getAir(lat, lon) {
  if (!process.env.OPENAQ_KEY) return { pending: true };
  const loc = await getJSON(
    `https://api.openaq.org/v3/locations?coordinates=${lat},${lon}&radius=25000&parameters_id=2&limit=1&order_by=distance`,
    { "X-API-Key": process.env.OPENAQ_KEY });
  const location = loc.results[0];
  const sensor = location.sensors.find(s => s.parameter.name === "pm25");
  const meas = await getJSON(
    `https://api.openaq.org/v3/sensors/${sensor.id}/measurements?limit=1&order_by=datetime&sort_order=desc`,
    { "X-API-Key": process.env.OPENAQ_KEY });
  const pm = Number(meas.results[0].value);
  const g = band(-pm, [[-9,"A","good",90],[-12,"A-","good",84],[-20,"B","good",72],
                       [-35,"C","watch",56],[-55,"D","fix",40],[-999,"F","fix",24]]);
  const blurb = pm < 12 ? "Clean air by any standard."
              : pm < 35 ? "Solid, with the odd smoke day worth a good filter."
                        : "Elevated — a quality filter is worth it here.";
  return { ...g, blurb, pending: false };
}

async function getNoise(lat, lon) {
  if (!process.env.HOWLOUD_KEY) return { pending: true };
  const d = await getJSON(`http://elb1.howloud.com/score?key=${process.env.HOWLOUD_KEY}&lat=${lat}&lng=${lon}`);
  const score = Number(d.result ? d.result[0].soundscore : d.soundscore);
  const g = band(score, [[85,"A","good",88],[75,"B","good",74],[65,"C+","watch",60],
                         [55,"C","watch",50],[0,"D","fix",38]]);
  const blurb = score >= 80 ? "A quiet spot overall."
              : score >= 60 ? "A steady daytime hum from nearby roads."
                            : "A loud location — worth planning bedrooms around.";
  return { ...g, blurb, pending: false };
}

async function getLight(lat, lon) {
  if (!process.env.NREL_KEY) return { pending: true };
  const d = await getJSON(
    `https://developer.nlr.gov/api/pvwatts/v8.json?api_key=${process.env.NREL_KEY}`
    + `&lat=${lat}&lon=${lon}&system_capacity=1&module_type=0&array_type=1&tilt=20&azimuth=180&losses=14`);
  const solrad = Number(d.outputs.solrad_annual);
  const g = band(solrad, [[5,"A","good",88],[4.5,"B","good",76],[4,"B-","good",68],
                          [3.5,"C","watch",56],[0,"C-","watch",48]]);
  return { ...g, blurb: "Strong daylight potential; watch west rooms for summer heat.", pending: false };
}

async function getFlood(lat, lon) {           // FEMA NFHL — keyless
  const url = "https://hazards.fema.gov/gis/nfhl/rest/services/public/NFHL/MapServer/28/query"
    + `?geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326`
    + "&spatialRel=esriSpatialRelIntersects&outFields=FLD_ZONE,ZONE_SUBTY&returnGeometry=false&f=json";
  const d = await getJSON(url);
  const feats = d.features || [];
  if (!feats.length)
    return { letter: "—", css: "watch", width: 40, blurb: "Not in FEMA's mapped flood layer.", pending: false };
  const a = feats[0].attributes || {};
  const zone = (a.FLD_ZONE || "").toUpperCase();
  const subty = (a.ZONE_SUBTY || "").toUpperCase();
  if (zone[0] === "A" || zone[0] === "V")
    return { letter: "High", css: "fix", width: 30, blurb: "FEMA high-risk flood area — insurance usually required.", pending: false };
  if (subty.includes("0.2 PCT"))
    return { letter: "Mod.", css: "watch", width: 60, blurb: "In the 0.2% (500-year) floodplain.", pending: false };
  return { letter: "Low", css: "good", width: 90, blurb: "Minimal mapped flood hazard.", pending: false };
}

function overall(scores) {
  const vals = Object.values(scores).filter(s => !s.pending && GPA[s.letter] != null).map(s => GPA[s.letter]);
  if (!vals.length) return "—";
  const g = vals.reduce((a, b) => a + b, 0) / vals.length;
  for (const [cut, lab] of [[3.85,"A"],[3.5,"A-"],[3.15,"B+"],[2.85,"B"],[2.5,"B-"],
                            [2.15,"C+"],[1.85,"C"],[1.5,"C-"],[1,"D"]]) if (g >= cut) return lab;
  return "F";
}

exports.handler = async (event) => {
  const address = (event.queryStringParameters && event.queryStringParameters.address || "").trim();
  if (!address) return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Missing address" }) };
  try {
    const geo = await geocode(address);
    const [air, noise, light, flood] = await Promise.all([
      getAir(geo.lat, geo.lon).catch(() => ({ pending: true })),
      getNoise(geo.lat, geo.lon).catch(() => ({ pending: true })),
      getLight(geo.lat, geo.lon).catch(() => ({ pending: true })),
      getFlood(geo.lat, geo.lon).catch(() => ({ pending: true })),
    ]);
    const scores = { air, noise, light, flood };
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true, matched: geo.matched, overall: overall(scores), scores }),
    };
  } catch (e) {
    return { statusCode: 200, body: JSON.stringify({ ok: false, error: String(e.message || e) }) };
  }
};
