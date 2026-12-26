// Pulls live content into content/_live/ before a build:
//   episodes (bucket episodes.json, else the podcast feed), page text from Google Docs,
//   and the broadcasts and clubs Sheets.
// Everything is read from public "anyone with the link" exports, so no credentials are needed.
// A failed fetch only warns: the build falls back to the copies in content/.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { XMLParser } from 'fast-xml-parser';

const root = new URL('../content/', import.meta.url);
const live = new URL('_live/', root);
const settings = JSON.parse(await readFile(new URL('settings.json', root), 'utf8'));
const src = settings.sources;
let failures = 0;

await mkdir(new URL('pages/', live), { recursive: true });

async function get(url) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function step(name, fn) {
  try {
    const note = await fn();
    console.log(`ok    ${name}${note ? `: ${note}` : ''}`);
  } catch (err) {
    failures++;
    console.warn(`WARN  ${name}: ${err.message} (keeping the fallback copy)`);
  }
}

// --- Episodes ---------------------------------------------------------------

function fromFeed(xml) {
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml);
  const items = [].concat(doc?.rss?.channel?.item ?? []);
  return items.map((it) => {
    const audio = it.enclosure?.url ?? '';
    const m = audio.match(/(\d{4})(\d{2})(\d{2})\.newswest\.mp3/);
    const date = m ? `${m[1]}-${m[2]}-${m[3]}` : new Date(it.pubDate).toISOString().slice(0, 10);
    const text = String(it.description ?? '');
    const lines = text.split('\n').map((l) => l.trim());
    const notes = lines.filter((l) => l.startsWith('- ')).map((l) => {
      const body = l.slice(2);
      const i = body.indexOf(': ');
      const [segment, rest] = i > 0 ? [body.slice(0, i), body.slice(i + 2)] : ['', body];
      const d = rest.indexOf(' — ');
      return d > 0 ? { segment, topic: rest.slice(0, d), notes: [rest.slice(d + 3)] } : { segment, topic: rest, notes: [] };
    });
    const producer = (text.match(/Produced by ([^\n]+?)\.?\s*$/m) || [])[1] || '';
    return {
      date,
      title: String(it.title ?? `NewsWest, ${date}`),
      audio,
      bytes: Number(it.enclosure?.length) || null,
      producer,
      items: notes,
      summary: notes.length ? '' : lines.filter(Boolean).join(' '),
      transcript: null,
    };
  });
}

// Demo source: the current audio host's Apache listings (root = current episode, archive/YYYY/MM/).
async function fromOldHost(base) {
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const links = async (url) => [...(await get(url)).matchAll(/href="([^"?\/][^"]*)"/g)].map((m) => m[1]);
  const files = (await links(base)).filter((f) => /^\d{8}\.newswest\.mp3$/i.test(f));
  for (const y of (await links(`${base}archive/`)).filter((x) => /^\d{4}\/$/.test(x))) {
    for (const m of (await links(`${base}archive/${y}`)).filter((x) => /^\d{2}\/$/.test(x))) {
      for (const f of await links(`${base}archive/${y}${m}`)) if (/^\d{8}\.newswest\.mp3$/i.test(f)) files.push(`archive/${y}${m}${f}`);
    }
  }
  return files.map((path) => {
    const [, yy, mm, dd] = path.match(/(\d{4})(\d{2})(\d{2})\.newswest\.mp3$/i);
    return { date: `${yy}-${mm}-${dd}`, title: `NewsWest, ${Number(dd)} ${MONTHS[Number(mm) - 1]} ${yy}`, audio: base + path, bytes: null, producer: '', items: [], summary: '', transcript: null };
  });
}

// The production bucket's own file list (public JSON API): root = current episode, archive/YYYY/MM/.
async function fromBucket(base) {
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const bucket = base.match(/storage\.googleapis\.com\/([^/]+)\//)[1];
  const files = [];
  let page = '';
  do {
    const r = JSON.parse(await get(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?fields=items(name,size),nextPageToken${page && `&pageToken=${page}`}`));
    for (const o of r.items || []) if (/^(archive\/\d{4}\/\d{2}\/)?\d{8}\.newswest\.mp3$/i.test(o.name)) files.push(o);
    page = r.nextPageToken || '';
  } while (page);
  return files.map((o) => {
    const [, yy, mm, dd] = o.name.match(/(\d{4})(\d{2})(\d{2})\.newswest\.mp3$/i);
    return { date: `${yy}-${mm}-${dd}`, title: `NewsWest, ${Number(dd)} ${MONTHS[Number(mm) - 1]} ${yy}`, audio: base + o.name, bytes: Number(o.size) || null, producer: '', items: [], summary: '', transcript: null };
  });
}

// This week's show notes Doc: segment headlines like "**1:08 RAOTC November bulletin, tomorrow (Clive VK6CSW)**".
// Only the headlines are used; the body text can hold people's contact details.
function notesFromDoc(md) {
  const date = (md.match(/NewsWest,\s+\w+\s+(\d{1,2})\s+(\w+)\s+(\d{4})/) || []);
  const producer = (md.match(/Produced by ([^.]+)\./) || [])[1] || '';
  const items = [...md.matchAll(/^\*\*(\d{1,2}):(\d{2})\s+(.+?)\*\*\s*$/gm)].map((m) => {
    const start = Number(m[1]) * 60 + Number(m[2]);
    const t = m[3].trim();
    const who = t.match(/^(.*?)\s*\(([^)]+)\)$/);
    return who ? { segment: who[2], topic: who[1], start, notes: [] } : { segment: '', topic: t, start, notes: [] };
  });
  return { day: date[1], month: date[2], year: date[3], producer, items };
}

await step('episodes', async () => {
  let episodes;
  if (src.bucket || src.oldHost) {
    episodes = src.bucket ? await fromBucket(src.bucket) : await fromOldHost(src.oldHost);
    // Play from the HTTPS copy in the bucket where the file is there (same paths as the old host).
    let mirrored = 0;
    if (!src.bucket && src.audioMirror) {
      const bucket = src.audioMirror.match(/storage\.googleapis\.com\/([^/]+)\//)[1];
      const names = new Set();
      let page = '';
      do {
        const r = JSON.parse(await get(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?fields=items(name),nextPageToken${page && `&pageToken=${page}`}`));
        (r.items || []).forEach((o) => names.add(o.name));
        page = r.nextPageToken || '';
      } while (page);
      for (const e of episodes) {
        const path = e.audio.slice(src.oldHost.length);
        if (names.has(path)) { e.audio = src.audioMirror + path; mirrored++; }
      }
      // A date with a copy in the bucket drops any stray old-host-only duplicate (e.g. a misfiled file).
      const inBucket = new Set(episodes.filter((e) => e.audio.startsWith(src.audioMirror)).map((e) => e.date));
      episodes = episodes.filter((e) => e.audio.startsWith(src.audioMirror) || !inBucket.has(e.date));
    }
    // Chapters (date, seconds, title, presenter), one TSV line each, from two places:
    // 1. the cloud transcription job's file in the bucket (every episode it has processed);
    // 2. the copy kept in content/ (the archive from the transcription trial, plus hand corrections),
    //    or the working copy next door if present. An episode in this file wins over the bucket's,
    //    so a hand correction always sticks.
    const parseChapters = (text) => {
      const byDate = {};
      for (const line of text.split('\n')) {
        const [d, sec, title, who] = line.split('\t');
        if (!/^\d{8}$/.test(d || '') || !title) continue;
        (byDate[`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`] ??= []).push({ segment: (who || '').trim(), topic: title.trim(), start: Number(sec) || 0, notes: [] });
      }
      return byDate;
    };
    let fromCloud = {};
    if (src.chaptersBucket) {
      try { fromCloud = parseChapters(await get(src.chaptersBucket)); }
      catch (err) { console.warn(`WARN  bucket chapters: ${err.message}`); }
    }
    const local = src.chaptersLocal && new URL(`../${src.chaptersLocal}`, root);
    const tsv = local && existsSync(local) ? local : src.chapters && new URL(src.chapters, root);
    const fromRepo = tsv && existsSync(tsv) ? parseChapters(await readFile(tsv, 'utf8')) : {};
    const chapters = { ...fromCloud, ...fromRepo };
    let cloudUsed = 0;
    for (const e of episodes) {
      if (!chapters[e.date]) continue;
      e.items = chapters[e.date].sort((a, b) => a.start - b.start);
      if (!fromRepo[e.date]) cloudUsed++;
    }
    if (cloudUsed) console.log(`      chapters from the transcription job for ${cloudUsed} episode(s)`);
    // No transcript segments? Use the show notes the producer entered on the publishing page,
    // which the publisher writes to showNotesJson for every episode (untimed, with the producer
    // credit). The podcast feed carries them too, but only for the newest 10 episodes.
    if (src.feed || src.showNotesJson) {
      try {
        const byDate = src.feed ? Object.fromEntries(fromFeed(await get(src.feed)).map((f) => [f.date, f])) : {};
        if (src.showNotesJson) {
          try {
            for (const [d, n] of Object.entries(JSON.parse(await get(src.showNotesJson)))) {
              byDate[`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`] = {
                producer: n.producer,
                items: n.items.map((i) => ({ segment: i.segment, topic: i.topic, notes: i.detail ? [i.detail] : [] })),
              };
            }
          } catch (err) { console.warn(`WARN  show notes file: ${err.message}`); }
        }
        let used = 0;
        for (const e of episodes) {
          const f = byDate[e.date];
          if (!f) continue;
          if (!e.items.length && f.items.length) { e.items = f.items; used++; }
          if (!e.producer && f.producer) e.producer = f.producer;
        }
        if (used) console.log(`      producers' show notes for ${used} episode(s)`);
      } catch (err) { console.warn(`WARN  feed notes: ${err.message}`); }
    }
    if (src.weeklyNotesDoc) try {
      const n = notesFromDoc(await get(`https://docs.google.com/document/d/${src.weeklyNotesDoc}/export?format=md`));
      const ep = episodes.find((e) => e.title === `NewsWest, ${n.day} ${n.month} ${n.year}`);
      if (ep && n.items.length) Object.assign(ep, { items: n.items, producer: n.producer });
    } catch { /* notes are optional */ }
    episodes.sort((a, b) => b.date.localeCompare(a.date));
    await writeFile(new URL('episodes.json', live), JSON.stringify(episodes, null, 1));
    if (src.bucket) return `${episodes.length} episodes from ${src.bucket}`;
    return `${episodes.length} episodes from ${src.oldHost}${src.audioMirror ? `, ${mirrored} playing from ${src.audioMirror}` : ''}`;
  }
  try {
    episodes = JSON.parse(await get(src.episodesJson));
  } catch {
    episodes = fromFeed(await get(src.feed));
  }
  episodes.sort((a, b) => b.date.localeCompare(a.date));
  await writeFile(new URL('episodes.json', live), JSON.stringify(episodes, null, 1));
  return `${episodes.length} episodes`;
});

// --- Google Docs (page text) ------------------------------------------------

const docs = Object.entries(src.pageDocs).filter(([k, id]) => !k.startsWith('_') && id);
if (src.weeklyNotesDoc) docs.push(['this-week', src.weeklyNotesDoc]);
for (const [key, id] of docs) {
  await step(`doc ${key}`, async () => {
    const md = await get(`https://docs.google.com/document/d/${id}/export?format=md`);
    await writeFile(new URL(`pages/${key}.md`, live), md);
  });
}

// --- Google Calendars (home page What's on and Nets) ---------------------------

await mkdir(new URL('calendars/', live), { recursive: true });
for (const [name, url] of Object.entries(src.calendars || {})) {
  await step(`calendar ${name}`, async () => {
    const ics = await get(url);
    if (!ics.includes('BEGIN:VCALENDAR')) throw new Error('not a calendar (is it public?)');
    await writeFile(new URL(`calendars/${name}.ics`, live), ics);
  });
}

// --- Google Sheets ----------------------------------------------------------

for (const [file, id] of [['broadcasts.csv', src.broadcastsSheet], ['clubs.csv', src.clubsSheet]]) {
  if (!id) continue;
  await step(`sheet ${file}`, async () => {
    const csv = await get(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv`);
    if (!csv.includes(',')) throw new Error('not CSV (is the Sheet shared publicly?)');
    await writeFile(new URL(file, live), csv);
  });
}

console.log(failures ? `Done with ${failures} warning(s).` : 'Done.');
