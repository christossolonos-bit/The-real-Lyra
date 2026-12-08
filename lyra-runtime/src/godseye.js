// God's Eye View (2026-12-09, Chris: "connect Lyra to the God's Eye View repo", "it's not creepy if it's just for me,
// for fun"). God's Eye View (github.com/bilawalsidhu/gods-eye-view, MIT) is a live 3D globe of public data that runs
// on his PC (Pinokio, or `npm run dev` in its folder, at http://localhost:4173). It serves its tools to AI agents over
// MCP at /mcp: plain JSON-RPC over HTTP, local requests only, so no library is needed here.
// Lyra gets one owner-only tool, gods_eye: flights, ships, satellites, earthquakes, fires, storms, launches, weather,
// public cameras (she can look at a camera's snapshot), ALPR reader locations, and a link that shows it all on the
// globe (opened in his browser when he asks). The one limit he agreed to: she never singles out and follows a
// specific person on a camera.
import { exec } from 'node:child_process';
import { activity } from './events.js';

const BASE = () => (process.env.GODSEYE_URL || 'http://localhost:4173').replace(/\/+$/, '');
const NOT_RUNNING = "God's Eye View isn't running on this PC right now. Chris starts it from Pinokio (or `npm run dev` in its folder); say so and offer to try again once it's up.";

let rpcId = 0;
async function rpc(method, params, timeoutMs = 60_000) {
  let res;
  try {
    res = await fetch(`${BASE()}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(String(err?.cause?.code || err?.message))) throw new Error(NOT_RUNNING);
    throw err;
  }
  if (!res.ok) throw new Error(`God's Eye View answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'God\'s Eye View refused the call');
  return j.result;
}

// its tool list, kept 10 minutes (names, one-line descriptions and their argument schemas)
let catalog = { at: 0, tools: [] };
async function tools() {
  if (Date.now() - catalog.at < 10 * 60_000 && catalog.tools.length) return catalog.tools;
  const r = await rpc('tools/list', {}, 20_000);
  catalog = { at: Date.now(), tools: r?.tools || [] };
  return catalog.tools;
}
const shortSchema = (s) => JSON.stringify(s?.properties ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, v.type || (v.properties ? 'object' : 'any')])) : {});

function openOnPc(url) {
  if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(url)) return false; // only the globe on this PC
  exec(process.platform === 'win32' ? `start "" "${url}"` : `xdg-open "${url}"`, { windowsHide: true }, () => {});
  return true;
}

export async function godsEyeTool({ tool = '', args = {}, open_on_pc = false } = {}, ctx = {}) {
  tool = String(tool || '').trim();
  if (!tool || tool === 'list') {
    let list;
    try { list = await tools(); } catch (err) { return `Error: ${err.message}`; }
    return `God's Eye View tools (call gods_eye with tool and args):\n${list.map((t) => `- ${t.name}: ${String(t.description || '').split(/(?<=\.)\s/)[0].slice(0, 160)} args ${shortSchema(t.inputSchema)}`).join('\n')}`;
  }
  if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { args = {}; } }
  let r;
  try {
    r = await rpc('tools/call', { name: tool, arguments: args || {} });
  } catch (err) {
    if (err.message === NOT_RUNNING) return `Error: ${NOT_RUNNING}`;
    // a wrong name or wrong arguments: give her the right shape so she can try again at once
    const t = (await tools().catch(() => [])).find((x) => x.name === tool);
    return `Error: ${err.message}${t ? `\nhint: ${tool} takes ${JSON.stringify(t.inputSchema).slice(0, 900)}` : `\nhint: call gods_eye with tool "list" to see the tool names`}`;
  }
  const parts = r?.content || [];
  let text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim();
  if (text.length > 5000) text = `${text.slice(0, 5000)}… (cut short)`;
  if (r?.isError) {
    const t = /argument|missing|unknown property|must be/i.test(text) ? (await tools().catch(() => [])).find((x) => x.name === tool) : null;
    return `Error: ${text || 'the tool failed'}${t ? `\nhint: ${tool} takes ${JSON.stringify(t.inputSchema).slice(0, 900)}` : ''}`;
  }
  const out = [text || '(no answer)'];

  // a camera snapshot: she looks at it (one picture, one look)
  const image = parts.find((p) => p.type === 'image' && p.data);
  if (image) {
    try {
      const { lookAtImage } = await import('./attachments.js');
      const seen = await lookAtImage(Buffer.from(image.data, 'base64'), image.mimeType || 'image/jpeg',
        `This is a live snapshot from a public camera (${tool}). Describe what you see in a few sentences: the place, the weather and light, traffic, how busy it is. Don't try to identify anyone.`, 300);
      out.push(`What you see in the camera snapshot: ${seen}`);
    } catch (err) { out.push(`(You couldn't look at the snapshot: ${err.message})`); }
  }

  // a link that shows the answer on the globe
  const link = r?.structuredContent?.url || r?.structuredContent?.link || text.match(/https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/[^\s)"']*/)?.[0];
  if (link) {
    if (open_on_pc && ctx.perms?.owner && openOnPc(link)) out.push(`Opened the globe on Chris's PC at that view.`);
    else out.push(`Link that shows it on the globe: ${link}`);
  }
  activity('godseye', { tool, ok: true, conversation: ctx.conversation });
  return out.join('\n\n');
}

export const GODSEYE_TOOLS = {
  gods_eye: {
    enabled: (ctx) => Boolean(ctx.perms?.owner),
    definition: {
      type: 'function',
      function: {
        name: 'gods_eye',
        description:
          "God's Eye View on Chris's PC: a live globe of the real world's public data, just for him, for fun. Use it when he asks what's flying, sailing or orbiting somewhere, about earthquakes, fires, storms, launches or the weather on the map, to see a public camera somewhere, or to show something on the globe. " +
          'Main tools: aircraft_in_area, find_aircraft, get_aircraft_info, get_aircraft_track, vessels_in_area, find_vessel, satellites_overhead, satellite_passes, next_satellite_pass, get_earthquakes, get_active_fires, get_cyclones, get_weather_map, get_recent_launches, get_recent_imagery, find_cctv_cameras, get_cctv_snapshot (you see the picture), find_alpr_cameras, find_infrastructure, get_traffic_flow, get_air_quality, situation_brief, show_in_gods_eye_view (a link to the view; open_on_pc true opens it on his screen). tool "list" gives every tool with its args. ' +
          'Places go in args.area: {"place": "Tokyo"} or {"lat": 35.7, "lon": 139.7, "radius_km": 50}; for a whole country or island use lat, lon and radius_km (names can match a street elsewhere). Satellite tools, get_gnss_integrity, get_map_features and military_awareness take args.location ({"place": ...} or lat and lon) instead of area. ' +
          'Say only what the result says. Never single out, identify or follow a specific person on a camera. If it says God\'s Eye View isn\'t running, tell him.',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'The God\'s Eye View tool name, or "list"' },
            args: { type: 'object', description: 'Its arguments, e.g. {"area": {"place": "Paris"}}' },
            open_on_pc: { type: 'boolean', description: 'true to open the globe view on his PC (for show_in_gods_eye_view or any answer with a link)' },
          },
          required: ['tool', 'args'],
        },
      },
    },
    run: godsEyeTool,
  },
};
