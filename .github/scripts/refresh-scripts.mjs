import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const git = args => execFileSync('git', args, { encoding: 'utf8' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const isScript = file => typeof file === 'string' && /\.(?:[cm]?js|ts|json)$/i.test(file) &&
  !/^(?:\.github|node_modules|tests|\/)\//.test(file) && !file.startsWith('/') && !file.split('/').includes('..') && file !== 'scripts-update.json';
export function changedScripts(event, eventName, run = git) {
  const all = () => run(['ls-files', '-z']).split('\0').filter(isScript);
  if (eventName !== 'push' || !/^[a-f\d]{40}$/i.test(event.before || '') || /^0+$/.test(event.before)) return all();
  let files;
  try {
    run(['cat-file', '-e', `${event.before}^{commit}`]);
    files = run(['diff', '--no-renames', '--name-only', '-z', event.before, 'HEAD', '--']).split('\0').filter(Boolean);
  } catch { return all(); }
  if (files.some(file => file === '.github/workflows/refresh-jsdelivr.yml' || file === '.github/scripts/refresh-scripts.mjs')) return all();
  return [...new Set(files.filter(isScript))];
}
export function makeManifest(files, revision, sequence, publishedAt, read = file => fs.readFileSync(file)) {
  const scripts = {};
  for (const file of [...files].sort()) {
    const bytes = read(file);
    scripts[file] = { ref: revision, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
      version: bytes.toString('utf8').match(/const VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1] || null };
  }
  return { schema: 1, sequence, publishedAt, scripts };
}
export function publicationChanges(previous, next, eventFiles = []) {
  const old = previous?.scripts || {}, current = next.scripts;
  return [...new Set([...eventFiles, ...Object.keys(current).filter(file => old[file]?.sha256 !== current[file].sha256),
    ...Object.keys(old).filter(file => !current[file])])].filter(isScript);
}
export async function purgePath(path, fetcher = fetch, pause = sleep) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const read = async url => {
        const response = await fetcher(url, { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      };
      let result = await read('https://purge.jsdelivr.net' + encoded);
      for (let index = 0; result.status !== 'finished' && index < 5; index++) {
        if (!/^[\w-]+$/.test(result.id || '')) throw new Error('Invalid purge response');
        await pause(3000);
        result = await read('https://purge.jsdelivr.net/status/' + result.id);
      }
      const info = result.paths?.[path] || result.paths?.[encoded];
      if (result.status !== 'finished' || !info || info.throttled) throw new Error(info?.throttled ? 'Purge throttled' : 'Purge incomplete');
      const providers = Object.values(info.providers || {});
      if (!providers.length || providers.some(value => value !== true)) throw new Error('CDN provider did not acknowledge purge');
      return result.id;
    } catch (error) {
      last = error;
      if (attempt < 2) await pause(30000);
    }
  }
  throw last;
}
export async function main(mode, env = process.env) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if (mode === 'publish') {
    const revision = git(['rev-parse', 'HEAD']).trim();
    const files = git(['ls-files', '-z']).split('\0').filter(isScript);
    const manifest = makeManifest(files, revision, Number(env.GITHUB_RUN_NUMBER) || 1, Date.now());
    let previous;
    try { previous = JSON.parse(fs.readFileSync('scripts-update.json', 'utf8')); } catch {}
    const changed = publicationChanges(previous, manifest, changedScripts(event, env.GITHUB_EVENT_NAME));
    fs.writeFileSync('.github/.refresh-plan.json', JSON.stringify(changed) + '\n');
    fs.writeFileSync('scripts-update.json', JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Published manifest for ${files.length} scripts at ${revision}`);
    return;
  }
  if (mode !== 'purge') throw new Error('Expected publish or purge');
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY || '')) throw new Error('Invalid repository');
  const plan = fs.existsSync('.github/.refresh-plan.json') ? JSON.parse(fs.readFileSync('.github/.refresh-plan.json', 'utf8'))
    : changedScripts(event, env.GITHUB_EVENT_NAME);
  if (!Array.isArray(plan)) throw new Error('Invalid cache refresh plan');
  const files = [...new Set([...plan.filter(isScript), 'scripts-update.json'])];
  const rows = [], failed = [];
  for (const file of files) {
    try {
      const id = await purgePath(`/gh/${env.GITHUB_REPOSITORY}@main/${file}`);
      console.log(`Purged ${JSON.stringify(file)} (${id})`);
      rows.push(`| ${file.replaceAll('|', '\\|').replaceAll('\n', ' ')} | Accepted |`);
    } catch (error) {
      console.error(`Failed to purge ${JSON.stringify(file)}: ${error.message}`);
      rows.push(`| ${file.replaceAll('|', '\\|').replaceAll('\n', ' ')} | Failed |`);
      failed.push(file);
    }
  }
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY,
    '## jsDelivr cache refresh\n\n| File | Result |\n| --- | --- |\n' + rows.join('\n') +
    '\n\nCDN acknowledgement does not guarantee immediate propagation to every region.\n');
  if (failed.length) throw new Error(`${failed.length} cache refresh requests failed`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
