import { DOMParser } from "jsr:@b-fuze/deno-dom";
import { unzipSync, gunzipSync } from "npm:fflate@0.8.2";

async function main() {
  var sourceText = await fetch("https://keepass.info/plugins.html").then(i => i.text());
  var doc = new DOMParser().parseFromString(sourceText, "text/html");
  var plugins = extractPlugins(doc);
  plugins = await enrichPluginData(plugins);
  if (!plugins.length)
    throw new Error("No plugins found.");
  await Deno.writeTextFile("plugins.json", JSON.stringify(plugins, null, 2));
}

function extractPlugins(doc) {
  return [...doc.querySelectorAll(".tablebox")].filter(i => i.querySelector('img[alt="2.x"]') && i.getAttribute("id") != "testplugin" && !i.getAttribute("id").startsWith("convertto")).flatMap(i => {
    var id = i.getAttribute("id");
    var extMeta = i.querySelector(".extmeta");
    var description = i.querySelector("td").innerText.replace(extMeta?.innerText,"").replace(/\n\n+/g,"\n\n").trim();
    var idx = description.split("\n").findIndex(str => str.includes('['));
    if (idx != -1)
      description = description.split("\n").slice(0, idx - 1).join("\n");
    description = description?.replace(/(?<!\n)\n(?!\n)/g, " ").replace(/\n\n/g, "\n").trim();
    var el;
    var group = (el = doc.querySelector(`[href="#${id}"]`)) && (() => { while (el && !el.classList.contains('extindexgroup')) el = el.previousElementSibling; return el; })().innerText;
    if (i.querySelector("ul.withspc"))
      return getPluginLists(i, id, description, group);
    var title = i.querySelector("th").innerText.trim();
    var shortdescNode = doc.querySelector(`[href="#${id}"]~br`);
    var shortdesc = "";
    while((shortdescNode = shortdescNode?.nextSibling) && shortdescNode.nodeName != "BR") {shortdesc += shortdescNode.textContent.trim() + (shortdescNode.nodeType == 3 ?  " " : "")};
    shortdesc = shortdesc.trim();
    var authors = extMeta?.innerText.match(/Authors?:(.*?)\. Language/s)?.[1]?.replace("\n"," ").trim();
    authors = (authors?.match(/\([^,]*\)/) ? authors.match(/\(and /) ? authors.split(/ \(and |\)/) : authors.split(/, /) : authors?.split(/ \(|\)|, /))?.filter(i => i);
    var language = (extMeta ? [...extMeta?.innerHTML.matchAll(/<img[^>]+alt="([^"]+)"/g)] : [])?.map(match => match?.[1]);
    var similar = [...i.querySelectorAll("td")].find(i => i.innerHTML.includes("<em>Similar plugin") || i.innerHTML.includes("<em>See also"));
    similar = similar ? [...similar.querySelectorAll("a")].map(i => i.getAttribute("href").split("#").pop()) : [];
    var note = [...i.querySelectorAll("td")].find(i => i.innerHTML.includes("<em>Note") || i.innerHTML.includes(`<em><span style="color: #BB0000;">Warning:`))?.innerText.replace("Note:", "").replace(" Warning: ", "").trim();
    var { sourceCode, download, website, hints } = classifyLinks(i.querySelector("td"));
    var forks = getForks(i, id, title, language, description, note, similar, group, sourceCode, download);
    return [{id, title, shortdesc, authors, language, description, note, similar, group, sourceCode, download, website, hints}, ...forks]}).filter(i => i.authors);
}

const formatUrl = (url) => url && !url.startsWith("http") ? "https://keepass.info/" + url : url;

/**
 * Collects the links of a plugin cell in document order (up to a "Fork"
 * label), each with the text label in front of it, e.g.
 * "Download 2.x plugin: <a>[v1.2 for KeePass 2.62 and higher]</a>".
 * URLs in HTML comments are returned as hints (often the source repository).
 */
function getCellLinks(cell) {
  var links = [], comments = [], label = "";
  var walk = (node) => {
    for (var c of node.childNodes) {
      if (c.nodeType == 8) {
        var u = c.textContent.trim();
        if (/^https?:\/\/\S+$/.test(u))
          comments.push(u);
        continue;
      }
      if (c.nodeType == 3) {
        if (c.textContent.trim())
          label = c.textContent.replace(/\s+/g, " ").trim();
        continue;
      }
      if (c.nodeType != 1)
        continue;
      if (c.tagName == "B" && /Fork/.test(c.textContent))
        return true;
      if (c.getAttribute("class") == "extmeta")
        continue;
      if (c.tagName == "A") {
        var href = c.getAttribute("href");
        if (href && !href.startsWith("#"))
          links.push({ href: formatUrl(href), text: c.textContent.replace(/\s+/g, " ").trim(), label });
        label = "";
        continue;
      }
      if (walk(c))
        return true;
    }
    return false;
  };
  walk(cell);
  return { links, comments };
}

const isPluginFileUrl = (u) => /\.(zip|plgx|dll)([?#]|\/download$|$)/i.test(u);

function classifyLinks(cell) {
  var { links, comments } = getCellLinks(cell);
  var context = l => l.label + " " + l.text;
  // "Download plugin (including source code):" is still the plugin download
  var isPluginLabel = l => /download\b[^:]*plugin/i.test(l.label);
  var isSource = l => !isPluginLabel(l) && (/source|[-_ ]src\b/i.test(context(l)) || /[-_]source|[-_]src\b/i.test(l.href.split("/").pop()));
  var isOld = l => /1\.x|KeePass 1\./i.test(context(l)) && !/2\.x/i.test(context(l));
  var sourceCode = links.find(l => isSource(l) && (/download|\[source code\]/i.test(context(l)) || isPluginFileUrl(l.href)))?.href ?? null;
  var candidates = links.filter(l => !isSource(l) && !isOld(l));
  var download = candidates.find(l => /download\b[^:]*plugin|^download:?$|\[download\]/i.test(l.label) || /\[download\]/i.test(l.text))?.href
    ?? candidates.find(l => isPluginFileUrl(l.href) && !/help\/|\.html/i.test(l.href))?.href ?? null;
  var website = links.find(l => /\[[^\]]*website[^\]]*\]/i.test(l.text))?.href ?? null;
  return { sourceCode, download, website, hints: comments };
}

function getPluginLists(node, id, description, group){
  return [...node.querySelectorAll("ul.withspc > li")].filter(i => !i.querySelector('[alt="1.x"]'))
    .map(li => {
      var title = li.querySelector("b,strong")?.innerText.trim();
      var listId = id + title.toLowerCase().replace(/\W/g, "");
      var extMeta = li.querySelector(".extmeta");
      var authors = extMeta?.innerText.match(/Authors?:(.*?)\. Language/s)?.[1]?.replace("\n", " ").trim();
      authors = (authors?.match(/\([^,]*\)/) ? authors.match(/\(and /) ? authors.split(/ \(and |\)/) : authors.split(/, /) : authors?.split(/ \(|\)|, /))?.filter(i => i);
      var language = [...(extMeta?.innerHTML.matchAll(/<img[^>]+alt="([^"]+)"/g) || [])].map(match => match?.[1]);
      var website = [...li.childNodes].find(c => c.textContent?.includes("[Website") || c.textContent?.includes("Website]"))?.getAttribute("href");
      var desc = li.innerText.replace(extMeta?.innerText, "").split("\n");
      var idx = desc.findIndex(str => str.includes('['));
      desc = desc.slice(2, idx - 1).join("\n");
      description = desc ? desc : description;
      description = description?.replace(/(?<!\n)\n(?!\n)/g, " ").replace(/\n\n/g, "\n").trim();
      return {id: listId, title, authors, language, website, description, group};
  });
}

function getForks(node, id, title, language, description, note, similar, group, sourceCode, download){
  return [...node.querySelectorAll("td b")].filter(b => b.innerText.includes("Fork")).map(b => {
    var forkInfo = b.nextSibling?.textContent?.trim().replace("by", "").replace(":", "").trim().split(" (");
    var authors = [forkInfo[0]];
    description += forkInfo[1] ? "\n" + forkInfo[1].replace(")","") : "";
    id += "_fork";
    title += " (fork)"
    // The fork's link is the first <a> after the "Fork" label (not the first
    // link of the cell, which belongs to the original plugin or its author).
    var link = b.nextElementSibling;
    while (link && link.tagName != "A")
      link = link.nextElementSibling;
    var website = link?.getAttribute("href") ?? null;
    // A fork is a separate project: don't inherit the original's files.
    return {id, title, authors, language, description, note, similar, group, sourceCode: null, download: null, website};
  });
}

async function enrichPluginData(plugins) {
  return await Promise.all(plugins.map(async (plugin) => {
    if (plugin.website?.includes("github") || plugin.sourceCode?.includes("github")) {
      plugin = await enrichGitHubData(plugin);
    } 
    else if (plugin.website?.includes("sourceforge.net/projects")) {
      plugin = await enrichSourceForgeData(plugin);
    }
    else if (/bitbucket\.org|codeberg\.org/.test(plugin.website ?? "")) {
      plugin.download ??= await getRepoDownload(plugin.website);
    }
    if (!plugin.download) {
      try {
        plugin = await enrichFromOtherSources(plugin);
      } catch (e) {
        console.warn(`fallback ${plugin.id}: ${e.message}`);
      }
    }
    delete plugin.hints;
    plugin = await enrichVersionData(plugin);
    plugin = await enrichPluginName(plugin);
    return plugin;
  }));
}

// ---------------------------------------------------------------------------
// Fallbacks for entries without a download: URLs in HTML comments on
// keepass.info (often the source repository) and links on the website.
// Every candidate file must contain a KeePass plugin.
// ---------------------------------------------------------------------------

const REPO_URL = /^https?:\/\/(?:www\.)?(github\.com|bitbucket\.org|codeberg\.org)\/([^/#?]+)\/([^/#?]+)|^https?:\/\/sourceforge\.net\/projects\/([^/#?]+)/i;

async function enrichFromOtherSources(plugin) {
  var candidates = [...(plugin.hints ?? [])];
  if (plugin.website && !/github\.com|sourceforge\.net/.test(plugin.website))
    candidates.push(...await getLinksFromWebsite(plugin.website));
  var norm = s => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  var keys = [norm(plugin.title.replace(/\(fork\)/i, "")), norm(plugin.id.replace(/_fork$/, ""))].filter(k => k.length >= 3);
  var related = u => keys.some(k => norm(decodeURIComponent(u)).includes(k));

  // Direct plugin files: those that look related to the plugin, or the only one
  var files = [...new Set(candidates.filter(u => isPluginFileUrl(u) && !/[-_ ]?(source|src)\b/i.test(u.split("/").pop())))];
  var preferred = files.filter(related);
  for (var url of (preferred.length ? preferred : files.length == 1 ? files : [])) {
    if (await isPluginDownload(url)) {
      plugin.download = url;
      return plugin;
    }
  }

  // Repositories: those that look related to the plugin, or the only one
  var repos = [...new Set(candidates.map(u => u.match(REPO_URL)?.[0]).filter(Boolean))];
  var preferredRepos = repos.filter(related);
  for (var repo of (preferredRepos.length ? preferredRepos : repos.length == 1 ? repos : [])) {
    var found = await getRepoDownload(repo, true);
    if (found?.download && await isPluginDownload(found.download)) {
      plugin.download = found.download;
      plugin.updateUrl ??= found.updateUrl;
      plugin.sourceCode ??= repo.includes("sourceforge.net") ? null : repo;
      return plugin;
    }
  }
  return plugin;
}

async function getLinksFromWebsite(website) {
  try {
    var resp = await fetch(website, { headers: { "User-Agent": "KeePass_plugins catalog" }, signal: AbortSignal.timeout(20000) });
    if (!resp.ok || !/html/i.test(resp.headers.get("content-type") ?? ""))
      return [];
    var doc = new DOMParser().parseFromString(await resp.text(), "text/html");
    return [...doc.querySelectorAll("a[href]")].map(a => {
      try { return new URL(a.getAttribute("href"), resp.url).href; } catch { return null; }
    }).filter(u => u && /^https?:/.test(u))
      // MediaWiki links to the file description page; Special:FilePath serves the file
      .map(u => u.replace(/\/wiki\/(?:Datei|File|Bild|Image|Fichier|Archivo):([^/?#]+\.(?:zip|plgx|dll))$/i, "/wiki/Special:FilePath/$1"));
  } catch {
    return [];
  }
}

/**
 * Download URL of the newest plugin file in a repository (GitHub, Bitbucket,
 * Codeberg, SourceForge). With details, returns {download, updateUrl}.
 */
async function getRepoDownload(repoUrl, details = false) {
  var result = await getRepoDownloadPriv(repoUrl);
  return details ? result : result?.download ?? null;
}

async function getRepoDownloadPriv(repoUrl) {
  var m = repoUrl.match(REPO_URL);
  if (!m)
    return null;
  var pick = urls => {
    urls = urls.filter(u => !/[-_ .]?(source|src)\b/i.test(decodeURIComponent(u.split("/").pop())));
    return urls.find(u => /\.plgx$/i.test(u)) ?? urls.find(u => /\.dll$/i.test(u)) ?? urls.find(u => /\.zip$/i.test(u)) ?? null;
  };
  try {
    if (m[4]) {
      var sf = await enrichSourceForgeData({ website: `https://sourceforge.net/projects/${m[4]}/` });
      return sf.download && !sf.download.endsWith("/latest/download") ? { download: sf.download } : null;
    }
    var [, host, owner, repo] = m;
    repo = repo.replace(/\.git$/, "");
    if (/github/i.test(host)) {
      var gh = await enrichGitHubData({ website: `https://github.com/${owner}/${repo}` });
      return gh.download ? { download: gh.download, updateUrl: gh.updateUrl } : null;
    }
    if (/codeberg/i.test(host)) {
      var rel = await fetch(`https://codeberg.org/api/v1/repos/${owner}/${repo}/releases/latest`).then(r => r.ok ? r.json() : null);
      var c = pick(rel?.assets?.map(a => a.browser_download_url) ?? []);
      return c ? { download: c } : null;
    }
    var dls = await fetch(`https://api.bitbucket.org/2.0/repositories/${owner}/${repo}/downloads`).then(r => r.ok ? r.json() : null);
    var b = pick(dls?.values?.map(v => v.links?.self?.href).filter(Boolean) ?? []);
    return b ? { download: b } : null;
  } catch {
    return null;
  }
}

/** GET with a few retries on server errors (GitHub's CDN returns sporadic 5xx). */
async function fetchWithRetry(url, attempts = 3) {
  for (var i = 1; ; i++) {
    var resp = await fetch(url, { headers: { "User-Agent": "KeePass_plugins catalog" }, signal: AbortSignal.timeout(60000) });
    if (resp.status < 500 || i >= attempts)
      return resp;
    await resp.body?.cancel();
    await new Promise(r => setTimeout(r, 2000 * i));
  }
}

async function isPluginDownload(url) {
  try {
    var resp = await fetch(url, { headers: { "User-Agent": "KeePass_plugins catalog" }, signal: AbortSignal.timeout(60000) });
    if (!resp.ok)
      return false;
    return pluginsInFile(new Uint8Array(await resp.arrayBuffer()), url).some(c => c.isPlugin);
  } catch {
    return false;
  }
}

async function enrichGitHubData(plugin) {
  var githubRepo = plugin.website?.includes("github") ? plugin.website : plugin.sourceCode?.includes("github") ? plugin.sourceCode : undefined;
  if (githubRepo) {
    var repo = githubRepo.replace(/^https:\/\/(?:www\.)?github\.com\/([^/]+\/[^/#]+).*$/, "$1");
    repo = repo.includes("github.io") ? repo.replace(/^https:\/\/([^.]+)\.github\.io\/([^/]+)\/?$/, "$1/$2") : repo;
    var headers = { Authorization: `Bearer ${Deno.env.get("GITHUB_PAT")}` };
    var { default_branch } = await fetch(`https://api.github.com/repos/${repo}`, { headers }).then(r => r.json());
    if (!default_branch)
    {
      // Only a missing repository is a dead link; a GitHub Pages site
      // (e.g. https://name.github.io/) is still a valid website.
      if (/^https:\/\/(www\.)?github\.com\//.test(plugin.website ?? ""))
        plugin.website = null;
      if (/^https:\/\/(www\.)?github\.com\//.test(plugin.sourceCode ?? ""))
        plugin.sourceCode = null;
      return plugin;
    }
    var { object: { sha } } = await fetch(`https://api.github.com/repos/${repo}/git/refs/heads/${default_branch}`, { headers }).then(r => r.json());
    var { tree } = await fetch(`https://api.github.com/repos/${repo}/git/trees/${sha}?recursive=1`, { headers }).then(r => r.json());
    var updateUrlPath = tree.find(i => i.path.match(/^(.*\.ver|(.*\.)?version|.*version.*\.(txt|info))$/i) || i.path.match(/Version$/))?.path;
    if (updateUrlPath) {
      plugin.updateUrl = await fetch(`https://api.github.com/repos/${repo}/contents/${updateUrlPath}`, { headers }).then(r => r.json()).then(d => d.download_url);
    }
    if (!plugin.download) {
      var release = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers }).then(r => r.json());
      var browserDownloadUrls = release.assets?.map(i => i.browser_download_url);
      var zips = browserDownloadUrls?.filter(i => i.endsWith(".zip") && !/source|[-_.]src\b|extension/i.test(i.split("/").pop()));
      plugin.download = browserDownloadUrls?.find(i => i.endsWith(".plgx")) ?? browserDownloadUrls?.find(i => i.endsWith(".dll"))
        ?? zips?.find(i => /plugin/i.test(i.split("/").pop())) ?? zips?.[0];
      if (!plugin.download) {
        var filePath = tree.find(i => i.path.endsWith(".plgx"))?.path ?? tree.find(i => i.path.endsWith(".dll") && !i.path.match(/(^|\/)(References|KeePass|libs?|packages|artifacts|obj)\//i) && !i.path.match(/(^|\/)(KeePass|api-ms-win)[^/]*\.dll$/i))?.path;
        if (filePath) {
          plugin.download = await fetch(`https://api.github.com/repos/${repo}/contents/${filePath}`, { headers }).then(r => r.json()).then(d => d.download_url);
        }
      }
    }
  }
  return plugin;
}

async function enrichSourceForgeData(plugin) {
  if (plugin.website?.includes("sourceforge.net/projects")) {
    plugin.download = plugin.website.replace(/\/?$/, "/") + "files/latest/download";
    var resp = await fetch(plugin.website.replace(/\/?$/, "/") + "rss?path=/").then(response => response.text());
    var doc = new DOMParser().parseFromString(resp, "text/html");
    // Newest plugin file (feed is newest first); skip source archives, since
    // "files/latest/download" may point to a readme or the source code.
    var urls = [...doc.querySelectorAll("[url]")].map(i => i.getAttribute("url"))
      .filter(u => !/source|(^|[^a-z0-9])src([^a-z0-9]|$)/i.test(decodeURIComponent(u.replace(/^.*?\/files\//, ""))));
    var file = urls.find(u => u.endsWith(".plgx/download")) ?? urls.find(u => u.endsWith(".dll/download")) ?? urls.find(u => u.endsWith(".zip/download"));
    if (file) {
      plugin.download = file;
      var version = safeDecode(file.replace(/^.*?\/files\//, "")).match(/(\d+(\.\d+){1,3})/)?.[1];
      if (version)
        plugin.version = version;
    }
  }
  return plugin;
}

/**
 * Replaces every occurrence of the version in the file part of a URL by
 * placeholders, e.g. ".../files/v6.9.4/WebAutoType-v6.9.4.zip/download" ->
 * ".../files/v{major}.{minor}.{patch}/WebAutoType-v{major}.{minor}.{patch}.zip/download".
 * Host, project and repository names are left alone.
 */
function safeDecode(url) {
  if (!url)
    return url;
  try { return decodeURIComponent(url); } catch { return url; }
}

function templateVersion(url, version) {
  if (!url || !version)
    return url;
  var m = url.match(/^(.*?\/files\/|.*?\/releases\/(?:latest\/)?download\/|.*\/)(.*)$/);
  var prefix = m ? m[1] : "", rest = m ? m[2] : url;
  var template = version.split(".").map((num, i) => ["{major}", "{minor}", "{patch}", "{revision}"][i] || num).join(".");
  // only whole version numbers, not e.g. "1.0" inside "11.0.2"; an escape
  // like "%20" may directly precede the version
  var escaped = version.replace(/\./g, "\\.");
  return prefix + rest.replace(new RegExp(`(?:(?<=%[0-9A-Fa-f]{2})|(?<!\\d)(?<!\\d\\.))${escaped}(?!\\d|\\.\\d)`, "g"), template);
}

async function enrichVersionData(plugin) {
  // decoded, so "v.%201.0" does not read as "201.0"
  var version = safeDecode(plugin.download)?.match(/(\d+(\.\d+){1,3})/)?.[1];
  if (version) {
    plugin.version ??= version;
    if (version == safeDecode(plugin.sourceCode)?.match(/(\d+(\.\d+){1,3})/)?.[1]) {
      plugin.sourceCode = templateVersion(plugin.sourceCode, version);
    }
    if (plugin.download?.includes("github.com")) {
      plugin.download = plugin.download?.replace(/\/releases\/download\/[^/]+/, "/releases/latest/download");
    }
    plugin.download = templateVersion(plugin.download, version);
    return plugin;
  }
  if (plugin.updateUrl) {
    var text = await fetch(plugin.updateUrl).then(r => r.text());
    var match = text.match(/([^:\n]+)\s*:\s*(\d+(?:\.\d+){1,3})/)?.[2];
    if (match) {
      plugin.version = match;
    }
  }
  return plugin;
}

// ---------------------------------------------------------------------------
// pluginName: the name KeePass shows for the installed plugin
// (FileVersionInfo.FileDescription = [assembly: AssemblyTitle]). It lets
// plugin managers match installed plugins to catalog entries deterministically.
// ---------------------------------------------------------------------------

const PLACEHOLDERS = ["major", "minor", "patch", "revision"];

async function enrichPluginName(plugin) {
  try {
    var name = await getNameFromDownload(plugin);
    name ??= await getNameFromUpdateUrl(plugin);
    if (name)
      plugin.pluginName = name;
  } catch (e) {
    console.warn(`pluginName ${plugin.id}: ${e.message}`);
  }
  return plugin;
}

function resolveDownloadUrl(plugin) {
  if (!plugin.download)
    return null;
  var hasTemplate = /\{(major|minor|patch|revision)\}/.test(plugin.download);
  if (hasTemplate && !plugin.version)
    return null;
  var parts = (plugin.version ?? "").split(".");
  return plugin.download.replace(/\{(major|minor|patch|revision)\}/g, (_, p) => parts[PLACEHOLDERS.indexOf(p)] ?? "0");
}

async function getNameFromDownload(plugin) {
  var url = resolveDownloadUrl(plugin);
  if (!url)
    return null;
  var resp = await fetchWithRetry(url);
  if (!resp.ok)
    throw new Error(`HTTP ${resp.status} for ${url}`);
  var bytes = new Uint8Array(await resp.arrayBuffer());
  var candidates = pluginsInFile(bytes, url);
  if (candidates.length && !candidates.some(c => c.isPlugin)) {
    // e.g. a dependency picked from a repository without releases
    console.warn(`${plugin.id}: download is not a KeePass plugin, removed (${url})`);
    plugin.download = null;
    return null;
  }
  // SHA-256 of the file behind the download URL (for the catalog version),
  // so clients can verify their download.
  var digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  plugin.sha256 = [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
  var picked = pickCandidateObj(candidates, plugin);
  // No version in the URL: use the file version of the plugin itself
  if (!plugin.version && picked?.version)
    plugin.version = picked.version;
  return picked?.name ?? null;
}

/** Returns [{name, isPlugin}] for the plugin assemblies in a .plgx/.dll/.zip. */
function pluginsInFile(bytes, fileName) {
  if (isZip(bytes)) {
    var entries = unzipSync(bytes);
    var paths = Object.keys(entries).filter(p => !/(^|\/)(src|source|sources)\//i.test(p) && !/-source/i.test(p));
    var plgx = paths.filter(p => /\.plgx$/i.test(p));
    var list = plgx.length ? plgx : paths.filter(p => /\.dll$/i.test(p));
    return list.flatMap(p => pluginsInFile(entries[p], p));
  }
  if (isPlgx(bytes))
    return [nameFromPlgx(bytes)].filter(Boolean);
  if (isPe(bytes)) {
    var desc = readVersionString(bytes, "FileDescription");
    var product = readVersionString(bytes, "ProductName");
    var baseName = fileName.split(/[\/?#]/).filter(s => /\.dll$/i.test(s)).pop()?.replace(/\.dll$/i, "");
    var name = desc?.trim() || baseName;
    var version = readVersionString(bytes, "FileVersion")?.trim().match(/^\d+(\.\d+){0,3}/)?.[0] ?? null;
    return name ? [{ name, isPlugin: product?.trim() == "KeePass Plugin", version }] : [];
  }
  return [];
}

function pickCandidate(candidates, plugin) {
  return pickCandidateObj(candidates, plugin)?.name ?? null;
}

function pickCandidateObj(candidates, plugin) {
  if (!candidates.length)
    return null;
  // KeePass only loads assemblies whose product name is "KeePass Plugin".
  var plugins = candidates.filter(c => c.isPlugin);
  var list = plugins.length ? plugins : candidates;
  if (list.length == 1)
    return list[0];
  var norm = s => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  var keys = [norm(plugin.title.replace(/\(fork\)/i, "")), norm(plugin.id.replace(/_fork$/, ""))];
  return list.find(c => keys.includes(norm(c.name))) ?? list.find(c => keys.some(k => k && norm(c.name).includes(k))) ?? list[0];
}

const isZip = b => b[0] == 0x50 && b[1] == 0x4B && b[2] == 0x03 && b[3] == 0x04;
const isPlgx = b => b[0] == 0x19 && b[1] == 0x07 && b[2] == 0xD9 && b[3] == 0x65;
const isPe = b => b[0] == 0x4D && b[1] == 0x5A;

function decodeText(bytes) {
  var text = new TextDecoder("utf-8").decode(bytes);
  if (text.includes("�"))
    text = new TextDecoder("windows-1252").decode(bytes);
  return text.replace(/^﻿/, "");
}

/**
 * PLGX: header (3 x uint32), then fields (uint16 type, uint32 size, data).
 * Type 2 = base file name, type 4 = file (nested fields: 1 = path, 2 = gzip data).
 */
function nameFromPlgx(bytes) {
  var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  var o = 12, baseName = null, files = [];
  while (o + 6 <= bytes.length) {
    var type = dv.getUint16(o, true), size = dv.getUint32(o + 2, true);
    var data = bytes.subarray(o + 6, o + 6 + size);
    o += 6 + size;
    if (type == 0)
      break;
    if (type == 2)
      baseName = new TextDecoder().decode(data);
    if (type == 4) {
      var i = 0, path = null, content = null;
      while (i + 6 <= data.length) {
        var t = dv.getUint16(data.byteOffset - bytes.byteOffset + i, true);
        var s = dv.getUint32(data.byteOffset - bytes.byteOffset + i + 2, true);
        var d = data.subarray(i + 6, i + 6 + s);
        i += 6 + s;
        if (t == 0) break;
        if (t == 1) path = new TextDecoder().decode(d);
        if (t == 2) content = d;
      }
      if (path && content)
        files.push({ path, content });
    }
  }
  var read = f => decodeText(f.content[0] == 0x1F && f.content[1] == 0x8B ? gunzipSync(f.content) : f.content);
  // Like KeePass: a classic project compiles only its <Compile Include> items;
  // otherwise (SDK-style project) all source files are compiled, including
  // a generated obj/.../AssemblyInfo.cs.
  var normPath = p => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  var csproj = files.find(f => /\.(cs|vb)proj$/i.test(f.path));
  var csprojText = csproj ? read(csproj) : "";
  // <Compile Include> paths are relative to the project file's folder
  var csprojDir = csproj ? normPath(csproj.path).replace(/[^/]*$/, "") : "";
  var compileItems = [...csprojText.matchAll(/<Compile\s+Include="([^"]+)"/gi)].map(m => csprojDir + normPath(m[1]));
  var sources = files.filter(f => /\.(cs|vb)$/i.test(f.path) && (compileItems.length ? compileItems.includes(normPath(f.path)) : true))
    .map(f => ({ path: f.path, text: read(f) }))
    .sort((a, b) => /assemblyinfo/i.test(b.path) - /assemblyinfo/i.test(a.path));
  // Attribute argument: a string literal or a constant (e.g. Settings.ProductName)
  var attr = (text, attrName) => {
    var m = text.match(new RegExp(`^\\s*[\\[<]\\s*assembly\\s*:\\s*(?:System\\.Reflection\\.)?${attrName}(?:Attribute)?\\s*\\(\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([A-Za-z_][\\w.]*))\\s*\\)`, "im"));
    if (!m)
      return undefined;
    if (m[1] != null)
      return m[1];
    var constName = m[2].split(".").pop();
    for (var s of sources) {
      var c = s.text.match(new RegExp(`\\bconst\\s+string\\s+${constName}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`))
        ?? s.text.match(new RegExp(`\\bConst\\s+${constName}\\s+As\\s+String\\s*=\\s*"([^"]*)"`, "i"));
      if (c)
        return c[1];
    }
    return undefined;
  };
  var title = undefined, product = undefined, fileVersion = undefined, asmVersion = undefined;
  for (var f of sources) {
    title ??= attr(f.text, "AssemblyTitle");
    product ??= attr(f.text, "AssemblyProduct");
    fileVersion ??= attr(f.text, "AssemblyFileVersion");
    asmVersion ??= attr(f.text, "AssemblyVersion");
  }
  // KeePass shows the file version; it defaults to the assembly version.
  // Wildcards ("1.0.*") are resolved at compile time, so they are useless here.
  var version = [fileVersion, asmVersion].find(v => v && /^\d+(\.\d+){0,3}$/.test(v.trim()))?.trim() ?? null;
  if (!title?.trim()) {
    // KeePass falls back to the assembly's file name
    title = csprojText.match(/<AssemblyName>([^<]+)<\/AssemblyName>/i)?.[1] || baseName;
  }
  return title ? { name: title.trim(), isPlugin: product == null || product.trim() == "KeePass Plugin", version } : null;
}

/** Reads a string (e.g. "FileDescription") from a PE file's version resource. */
function readVersionString(bytes, key) {
  var keyBytes = new Uint8Array([...key + "\0"].flatMap(c => [c.charCodeAt(0), 0]));
  var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (var idx = indexOf(bytes, keyBytes, 6); idx != -1; idx = indexOf(bytes, keyBytes, idx + 2)) {
    // String structure: wLength, wValueLength, wType, szKey, padding, value
    var start = idx - 6;
    var wLength = dv.getUint16(start, true), wValueLength = dv.getUint16(start + 2, true), wType = dv.getUint16(start + 4, true);
    if (wType > 1 || wLength < 6 + keyBytes.length || wLength > 4096)
      continue;
    var valueStart = start + ((6 + keyBytes.length + 3) & ~3);
    var chars = [];
    for (var p = valueStart; p + 1 < bytes.length && chars.length < wValueLength; p += 2) {
      var c = dv.getUint16(p, true);
      if (c == 0) break;
      chars.push(c);
    }
    return String.fromCharCode(...chars);
  }
  return null;
}

function indexOf(haystack, needle, from) {
  outer: for (var i = from; i <= haystack.length - needle.length; i++) {
    for (var j = 0; j < needle.length; j++)
      if (haystack[i + j] != needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Version files (":\nName:1.2.3\n:") contain the name KeePass matches against. */
async function getNameFromUpdateUrl(plugin) {
  if (!plugin.updateUrl)
    return null;
  var text = await fetch(plugin.updateUrl).then(r => r.text());
  var names = [];
  for (var line of text.replace(/\r/g, "").split("\n")) {
    line = line.trim();
    if (line == ":") { if (names.length) break; continue; }
    var m = line.match(/^([^:]+?)\s*:\s*v?\d+(\.\d+){0,3}\s*$/);
    if (m) names.push(m[1].trim());
  }
  return pickCandidate(names.map(name => ({ name, isPlugin: true })), plugin);
}

export { pluginsInFile, pickCandidate, resolveDownloadUrl, enrichPluginName, getForks, extractPlugins };

if (import.meta.main)
  main();
