import { writeFile } from "node:fs/promises";
// src/config/cameras.ts
/**
* Public YouTube live streams. The first video that can be embedded is used.
* Stream IDs change when a channel restarts its broadcast: if a camera goes
* offline for good, open `channel`, copy the new live video's ID and add it here.
* Names and directions live in src/copy.
*/
const CAMERAS = [
	{
		id: "oishi",
		side: "north",
		videos: ["bdUbACCWmoY", "1cnReFAU04k"],
		channel: "https://www.youtube.com/channel/UCK9eHUAiJeNA2i_1TcgZcfw"
	},
	{
		id: "yamanaka",
		side: "north",
		videos: ["F2NbYrc-gBU"],
		channel: "https://www.youtube.com/channel/UCK9eHUAiJeNA2i_1TcgZcfw"
	},
	{
		id: "fujiCity",
		side: "south",
		videos: ["ViHMZfmURiw"],
		channel: "https://www.youtube.com/channel/UCRZMs9s1P6o0b1nGibmtkJA"
	},
	{
		id: "hakone",
		side: "south",
		videos: ["maMMEh-2Bsk"],
		channel: "https://www.youtube.com/channel/UCEdkwjq31H4y3xfPST9ZFtg"
	},
	{
		id: "fumotoppara",
		side: "south",
		videos: ["cvrTVNfsgCM"],
		channel: "https://www.youtube.com/channel/UCYcexkyqYKH9oWzprRGsW0A"
	},
	{
		id: "satta",
		side: "south",
		videos: ["GsD9QQEKSzQ"],
		channel: "https://www.youtube.com/channel/UCkUdb6wh-TE9MK7Q2VTE5-A"
	}
];
// src/lib/cameras.ts
/** With a YOUTUBE_API_KEY we can ask which streams are really live (1 quota unit a call). */
async function liveIds(ids, key) {
	const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${ids.join(",")}`;
	const res = await fetch(url, {
		headers: { "X-Goog-Api-Key": key },
		signal: AbortSignal.timeout(8e3)
	});
	if (!res.ok) throw new Error(`YouTube API: HTTP ${res.status}`);
	const { items } = await res.json();
	return new Set(items.filter((v) => v.snippet.liveBroadcastContent === "live" && v.status.embeddable).map((v) => v.id));
}
/** Without a key, YouTube's public oEmbed endpoint tells us if a video still exists and embeds. */
async function canEmbed(id) {
	const video = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
	const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${video}`, { signal: AbortSignal.timeout(8e3) });
	if (res.ok) return true;
	if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
	throw new Error(`oEmbed: HTTP ${res.status}`);
}
async function getCameraStatuses() {
	const key = process.env.YOUTUBE_API_KEY;
	const live = key ? await liveIds(CAMERAS.flatMap((c) => c.videos), key).catch((error) => {
		console.error("[cameras]", error);
		return null;
	}) : null;
	const entries = await Promise.all(CAMERAS.map(async ({ id, videos }) => {
		if (live) {
			const videoId = videos.find((v) => live.has(v)) ?? null;
			return [id, {
				state: videoId ? "live" : "offline",
				videoId
			}];
		}
		const ok = await Promise.all(videos.map((v) => canEmbed(v).catch(() => true)));
		const videoId = videos.find((_, i) => ok[i]) ?? null;
		return [id, {
			state: videoId ? "available" : "offline",
			videoId
		}];
	}));
	return Object.fromEntries(entries);
}
// src/lib/sources/jma.ts
/**
* The Japan Meteorological Agency's published forecast.
* It covers a whole region, not the mountain, so it is shown as a cross-check
* and never changes the score.
*/
const OFFICES = {
	north: {
		file: "190000",
		nearArea: "190020"
	},
	south: {
		file: "220000",
		nearArea: "220030"
	}
};
/** JMA weather codes: the first digit is the main weather of the day. */
function skyFromCode(code) {
	return {
		"1": "clear",
		"2": "cloudy",
		"3": "rain",
		"4": "snow"
	}[code[0]] ?? null;
}
/** reports[0] covers 2-3 days for small areas; reports[1] covers the week for the prefecture. */
function parseOffice(reports, nearArea) {
	const days = {};
	for (const report of [reports[1], reports[0]]) {
		const series = report?.timeSeries[0];
		if (!series) continue;
		const area = series.areas.find((a) => a.area.code === nearArea) ?? series.areas[0];
		series.timeDefines.forEach((time, i) => {
			const sky = skyFromCode(area?.weatherCodes?.[i] ?? "");
			if (sky) days[time.slice(0, 10)] = sky;
		});
	}
	return days;
}
async function fetchOfficial() {
	const official = {};
	await Promise.all(Object.keys(OFFICES).map(async (side) => {
		const { file, nearArea } = OFFICES[side];
		const res = await fetch(`https://www.jma.go.jp/bosai/forecast/data/forecast/${file}.json`, { signal: AbortSignal.timeout(12e3) });
		if (!res.ok) throw new Error(`JMA ${file}: HTTP ${res.status}`);
		const days = parseOffice(await res.json(), nearArea);
		for (const [date, sky] of Object.entries(days)) (official[date] ??= {})[side] = sky;
	}));
	return official;
}
// src/lib/sources/open-meteo.ts
/** Open-Meteo model names. "seamless" joins the high-res short range to the long range. */
const MODELS = {
	jma: "jma_seamless",
	ecmwf: "ecmwf_ifs025",
	icon: "icon_seamless",
	gfs: "gfs_seamless"
};
const MODEL_IDS = Object.keys(MODELS);
/** Index 0 is the summit; 1 and 2 are where people stand. */
const POINTS = [
	{
		lat: 35.3606,
		lon: 138.7274
	},
	{
		lat: 35.517,
		lon: 138.752
	},
	{
		lat: 35.161,
		lon: 138.676
	}
];
const HOURLY = [
	"cloud_cover_low",
	"cloud_cover_mid",
	"cloud_cover_700hPa",
	"cloud_cover_600hPa",
	"relative_humidity_2m",
	"visibility",
	"precipitation"
];
/**
* Cloud at the summit (3,776 m), interpolated between the 700 hPa level
* (about 3,000 m) and the 600 hPa level (about 4,200 m).
*/
function summitCloud(at700, at600) {
	if (at700 === null || at600 === null) return at600 ?? at700;
	return at700 * .35 + at600 * .65;
}
function parseModel(model, points) {
	const [summit, north, south] = points;
	const at = (p, key, i) => p.hourly[key]?.[i] ?? null;
	const wetter = (a, b) => a === null ? b : b === null ? a : Math.max(a, b);
	const hours = {};
	summit.hourly.time.forEach((time, i) => {
		const peak = summitCloud(at(summit, "cloud_cover_700hPa", i), at(summit, "cloud_cover_600hPa", i));
		const side = (p) => ({
			summitCloud: peak,
			lowCloud: at(p, "cloud_cover_low", i),
			midCloud: at(p, "cloud_cover_mid", i),
			humidity: at(p, "relative_humidity_2m", i),
			visibility: at(p, "visibility", i),
			precipitation: wetter(at(p, "precipitation", i), at(summit, "precipitation", i))
		});
		const entry = {
			north: side(north),
			south: side(south)
		};
		if (peak !== null && entry.north.lowCloud !== null) hours[time] = entry;
	});
	if (Object.keys(hours).length === 0) throw new Error(`${model}: no usable hours`);
	return {
		model,
		hours
	};
}
async function fetchModel(model) {
	const key = process.env.OPEN_METEO_API_KEY;
	const url = new URL(key ? "https://customer-api.open-meteo.com/v1/forecast" : "https://api.open-meteo.com/v1/forecast");
	url.search = new URLSearchParams({
		latitude: POINTS.map((p) => p.lat).join(","),
		longitude: POINTS.map((p) => p.lon).join(","),
		hourly: HOURLY.join(","),
		daily: "sunrise,sunset",
		models: MODELS[model],
		forecast_days: "10",
		timezone: "Asia/Tokyo",
		...key ? { apikey: key } : {}
	}).toString();
	const res = await fetch(url, { signal: AbortSignal.timeout(12e3) });
	if (!res.ok) throw new Error(`${model}: HTTP ${res.status}`);
	const points = await res.json();
	if (!Array.isArray(points) || points.length !== POINTS.length) throw new Error(`${model}: unexpected response`);
	const { time, sunrise, sunset } = points[0].daily;
	const sun = Object.fromEntries(time.map((date, i) => [date, {
		sunrise: sunrise[i],
		sunset: sunset[i]
	}]));
	return {
		data: parseModel(model, points),
		sun
	};
}
// src/lib/snapshot.ts
/** Free weather APIs hiccup, so try a few times before dropping a source. */
async function retry(run, tries = 3) {
	try {
		return await run();
	} catch (error) {
		if (tries <= 1) throw error;
		await new Promise((resolve) => setTimeout(resolve, 5e3));
		return retry(run, tries - 1);
	}
}
/**
* Fetch every source once, for everyone.
* One failing source is dropped and reported in `health`. If every model
* fails we throw, so a refresh can't replace good data with nothing.
*/
async function getSnapshot() {
	const [models, official] = await Promise.all([Promise.allSettled(MODEL_IDS.map((id) => retry(() => fetchModel(id)))), retry(fetchOfficial).catch((error) => {
		console.error("[sources]", error);
		return null;
	})]);
	const good = models.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
	models.forEach((r) => r.status === "rejected" && console.error("[sources]", r.reason));
	if (good.length === 0) throw new Error("Every forecast source failed");
	return {
		fetchedAt: (/* @__PURE__ */ new Date()).toISOString(),
		models: good.map((g) => g.data),
		sun: good[0].sun,
		official: official ?? {},
		health: [...MODEL_IDS.map((id, i) => ({
			id,
			ok: models[i].status === "fulfilled"
		})), {
			id: "jma-official",
			ok: official !== null
		}]
	};
}
// scripts/refresh.ts
/** Writes the data file the page reads. Usage: node refresh.mjs <file> */
const [file] = process.argv.slice(2);
if (!file) throw new Error("Usage: node refresh.mjs <file>");
const [snapshot, cameras] = await Promise.all([getSnapshot(), getCameraStatuses()]);
await writeFile(file, JSON.stringify({
	snapshot,
	cameras
}));
const down = snapshot.health.filter((h) => !h.ok).map((h) => h.id);
console.log(`Wrote ${file}. Sources down: ${down.join(", ") || "none"}.`);
export {};
