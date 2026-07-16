// Netlify function: builds the full six-category report for an address and
// emails it to the visitor via Resend, the moment they submit.
//
// Env vars: OPENAQ_KEY, HOWLOUD_KEY, NREL_KEY (already set for the preview)
//           RESEND_KEY   — from resend.com
//           REPORT_FROM  — verified sender, e.g. "reports@yourdomain.com"
//                          (in Resend test mode use "onboarding@resend.dev";
//                           it only delivers to your own account email)
//           REPORT_FROM_NAME — optional, defaults to "The Healthy Home Report"

const GPA = { A:4,"A-":3.7,"B+":3.3,B:3,"B-":2.7,"C+":2.3,C:2,"C-":1.7,D:1,F:0 };
const RADON_ZONES = { "41051":2, "36061":2, "17031":1, "06075":3 }; // starter set; expand from EPA

function band(v, t){ for (const [m,l,c,w] of t) if (v>=m) return {letter:l,css:c,width:w}; const x=t[t.length-1]; return {letter:x[1],css:x[2],width:x[3]}; }
async function getJSON(url, headers={}){ const r=await fetch(url,{headers}); if(!r.ok) throw new Error("HTTP "+r.status); return r.json(); }

async function geocode(address){
  const url = "https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress"
    + "?address="+encodeURIComponent(address)
    + "&benchmark=Public_AR_Current&vintage=Current_Current&format=json";
  const d = await getJSON(url);
  const m = d.result.addressMatches[0];
  if(!m) throw new Error("Address not found");
  const county = (m.geographies && m.geographies.Counties && m.geographies.Counties[0]) || {};
  return { matched:m.matchedAddress, lat:m.coordinates.y, lon:m.coordinates.x,
           fips:(county.STATE||"")+(county.COUNTY||""),
           zip:(m.addressComponents&&m.addressComponents.zip)||"" };
}

async function getAir(lat,lon){
  if(!process.env.OPENAQ_KEY) return {pending:true};
  const loc=await getJSON(`https://api.openaq.org/v3/locations?coordinates=${lat},${lon}&radius=25000&parameters_id=2&limit=1&order_by=distance`,{"X-API-Key":process.env.OPENAQ_KEY});
  const s=loc.results[0].sensors.find(x=>x.parameter.name==="pm25");
  const meas=await getJSON(`https://api.openaq.org/v3/sensors/${s.id}/measurements?limit=1&order_by=datetime&sort_order=desc`,{"X-API-Key":process.env.OPENAQ_KEY});
  const pm=Number(meas.results[0].value);
  const g=band(-pm,[[-9,"A","good",90],[-12,"A-","good",84],[-20,"B","good",72],[-35,"C","watch",56],[-55,"D","fix",40],[-999,"F","fix",24]]);
  return {...g, blurb: pm<12?"Clean air by any standard.":pm<35?"Solid, with the odd smoke day worth a good filter.":"Elevated — a quality filter is worth it here.", pending:false};
}
async function getNoise(lat,lon){
  if(!process.env.HOWLOUD_KEY) return {pending:true};
  const d=await getJSON(`http://elb1.howloud.com/score?key=${process.env.HOWLOUD_KEY}&lat=${lat}&lng=${lon}`);
  const score=Number(d.result?d.result[0].soundscore:d.soundscore);
  const g=band(score,[[85,"A","good",88],[75,"B","good",74],[65,"C+","watch",60],[55,"C","watch",50],[0,"D","fix",38]]);
  return {...g, blurb: score>=80?"A quiet spot overall.":score>=60?"A steady daytime hum from nearby roads.":"A loud location — plan bedrooms toward the back.", pending:false};
}
async function getLight(lat,lon){
  if(!process.env.NREL_KEY) return {pending:true};
  const d=await getJSON(`https://developer.nlr.gov/api/pvwatts/v8.json?api_key=${process.env.NREL_KEY}&lat=${lat}&lon=${lon}&system_capacity=1&module_type=0&array_type=1&tilt=20&azimuth=180&losses=14`);
  const s=Number(d.outputs.solrad_annual);
  const g=band(s,[[5,"A","good",88],[4.5,"B","good",76],[4,"B-","good",68],[3.5,"C","watch",56],[0,"C-","watch",48]]);
  return {...g, blurb:"Strong daylight potential; watch west rooms for summer heat.", pending:false};
}
async function getFlood(lat,lon){
  const url="https://hazards.fema.gov/gis/nfhl/rest/services/public/NFHL/MapServer/28/query"
    +`?geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=FLD_ZONE,ZONE_SUBTY&returnGeometry=false&f=json`;
  const d=await getJSON(url); const f=(d.features||[]);
  if(!f.length) return {letter:"—",css:"watch",width:40,blurb:"Not in FEMA's mapped flood layer — usually low concern.",pending:false};
  const a=f[0].attributes||{}; const z=(a.FLD_ZONE||"").toUpperCase(); const sub=(a.ZONE_SUBTY||"").toUpperCase();
  if(z[0]==="A"||z[0]==="V") return {letter:"High",css:"fix",width:30,blurb:"FEMA high-risk flood area (Zone "+z+") — insurance usually required; get an elevation certificate.",pending:false};
  if(sub.includes("0.2 PCT")) return {letter:"Mod.",css:"watch",width:60,blurb:"In the 0.2% (500-year) floodplain — insurance optional but often cheap.",pending:false};
  return {letter:"Low",css:"good",width:90,blurb:"Minimal mapped flood hazard.",pending:false};
}
function getRadon(fips){
  const z=RADON_ZONES[fips];
  const base="Radon can't be read from an address — two homes on a street test differently. ";
  if(z===1) return {letter:"Test",css:"fix",width:40,blurb:base+"This is a high-radon county. Do the $15 test before any basement room.",pending:false};
  if(z===3) return {letter:"Test",css:"good",width:60,blurb:base+"Lower-radon county, but the EPA still recommends a one-time $15 test.",pending:false};
  return {letter:"Test",css:"watch",width:50,blurb:base+"Worth the $15 test, especially with a below-grade room.",pending:false};
}
function getWater(zip){
  return {letter:"Check",css:"watch",width:60,pending:false,
    source:"EPA SDWIS / EWG",
    blurb:"Most supplies are fine. Confirm this address's utility in 30 seconds: https://www.ewg.org/tapwater/search-results.php?zip5="+zip};
}

function overall(list){
  const v=list.filter(s=>!s.pending&&GPA[s.letter]!=null).map(s=>GPA[s.letter]);
  if(!v.length) return "—";
  const g=v.reduce((a,b)=>a+b,0)/v.length;
  for(const [c,l] of [[3.85,"A"],[3.5,"A-"],[3.15,"B+"],[2.85,"B"],[2.5,"B-"],[2.15,"C+"],[1.85,"C"],[1.5,"C-"],[1,"D"]]) if(g>=c) return l;
  return "F";
}

const COLOR = { good:"#46B87A", watch:"#C9901C", fix:"#F0785B" };
function row(name, s){
  const col = COLOR[s.css]||"#C9901C";
  return `<tr>
    <td style="padding:10px 0;border-bottom:1px solid #ece5d8;font:600 14px/1.4 Arial,sans-serif;color:#2B2A28;width:80px;">${name}</td>
    <td style="padding:10px 12px;border-bottom:1px solid #ece5d8;">
      <div style="background:#e8e2d5;border-radius:6px;height:8px;width:100%;">
        <div style="background:${col};border-radius:6px;height:8px;width:${s.width}%;"></div>
      </div>
      <div style="font:400 12.5px/1.5 Arial,sans-serif;color:#5f5c57;margin-top:6px;">${s.blurb}</div>
    </td>
    <td style="padding:10px 0;border-bottom:1px solid #ece5d8;font:700 16px/1 Arial,sans-serif;color:${col};text-align:right;width:52px;">${s.letter}</td>
  </tr>`;
}

function emailHtml(geo, cats){
  const ov = overall(cats.map(c=>c[1]));
  const rows = cats.map(c=>row(c[0], c[1])).join("");
  return `<div style="background:#FBF7F0;padding:24px 0;font-family:Arial,sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #ece5d8;">
    <div style="background:#2E7D46;padding:28px 32px;color:#fff;">
      <div style="letter-spacing:2px;text-transform:uppercase;font-size:11px;opacity:.85;">The Healthy Home Report</div>
      <div style="font-size:20px;font-weight:bold;margin-top:10px;">${geo.matched}</div>
    </div>
    <div style="padding:24px 32px;display:block;">
      <table role="presentation" width="100%" style="border-collapse:collapse;"><tr>
        <td style="width:74px;vertical-align:top;">
          <div style="width:64px;height:64px;border-radius:50%;background:#2E7D46;color:#fff;text-align:center;line-height:64px;font-size:24px;font-weight:bold;">${ov}</div>
        </td>
        <td style="vertical-align:middle;font:400 14px/1.5 Arial,sans-serif;color:#5f5c57;padding-left:8px;">
          Here's how this address scores across the six things a listing never tells you.
        </td>
      </tr></table>
      <table role="presentation" width="100%" style="border-collapse:collapse;margin-top:16px;">${rows}</table>
      <div style="margin-top:22px;font:400 11.5px/1.6 Arial,sans-serif;color:#8a8780;border-top:1px solid #ece5d8;padding-top:16px;">
        A screening built from public environmental data for this address and its area. Not a home inspection, lab test, or medical advice. Radon, water, and indoor air can only be confirmed by testing the actual home.
      </div>
    </div>
  </div>
</div>`;
}

exports.handler = async (event) => {
  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch (e) {}
  const address = (body.address || "").trim();
  const email = (body.email || "").trim();
  if (!address || !email) return { statusCode: 400, body: JSON.stringify({ ok:false, error:"Missing address or email" }) };
  if (!process.env.RESEND_KEY) return { statusCode: 200, body: JSON.stringify({ ok:false, error:"RESEND_KEY not set" }) };

  try {
    const geo = await geocode(address);
    const [air,noise,light,flood] = await Promise.all([
      getAir(geo.lat,geo.lon).catch(()=>({pending:true,letter:"…",css:"watch",width:40,blurb:"Air data unavailable right now."})),
      getNoise(geo.lat,geo.lon).catch(()=>({pending:true,letter:"…",css:"watch",width:40,blurb:"Noise data unavailable right now."})),
      getLight(geo.lat,geo.lon).catch(()=>({pending:true,letter:"…",css:"watch",width:40,blurb:"Light data unavailable right now."})),
      getFlood(geo.lat,geo.lon).catch(()=>({pending:true,letter:"…",css:"watch",width:40,blurb:"Flood data unavailable right now."})),
    ]);
    const cats = [
      ["Air",air],["Light",light],["Noise",noise],
      ["Water",getWater(geo.zip)],["Radon",getRadon(geo.fips)],["Flood",flood],
    ];
    const html = emailHtml(geo, cats);

    const from = process.env.REPORT_FROM || "onboarding@resend.dev";
    const fromName = process.env.REPORT_FROM_NAME || "The Healthy Home Report";
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": "Bearer " + process.env.RESEND_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${fromName} <${from}>`,
        to: [email],
        subject: "Your Healthy Home Report — " + geo.matched,
        html
      })
    });
    if (!r.ok) return { statusCode: 200, body: JSON.stringify({ ok:false, error:"Resend HTTP " + r.status + " " + await r.text() }) };
    return { statusCode: 200, body: JSON.stringify({ ok:true }) };
  } catch (e) {
    return { statusCode: 200, body: JSON.stringify({ ok:false, error:String(e.message||e) }) };
  }
};
