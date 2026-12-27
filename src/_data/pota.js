import { readContent } from '../_lib/content.js';
// Parks on the Air figures for WA: content/pota/summary.json, written daily by scripts/fetch-pota.mjs
// (.github/workflows/pota.yml). The hourly site build only reads it; it never calls POTA. null if missing.
// latest: newest activations by the day they happened, for the home page. (recent also holds old
// activations whose logs were only just uploaded; the POTA page lists those as newly logged.)
export default () => {
  const c = readContent('pota/summary.json');
  if (!c) return null;
  const pota = JSON.parse(c.text);
  return { ...pota, latest: [...pota.recent, ...pota.month].sort((a, b) => b.date.localeCompare(a.date)) };
};
