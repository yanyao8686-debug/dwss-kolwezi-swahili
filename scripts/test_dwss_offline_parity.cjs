#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { JSDOM } = require('jsdom');

const root = path.resolve(process.env.DWSS_PUBLIC_DIR || 'public');
const read = name => fs.readFileSync(path.join(root, name));
const readText = name => read(name).toString('utf8');
function assert(ok, message) { if (!ok) throw new Error(message); }
function gunzipText(name) { return zlib.gunzipSync(read(name)).toString('utf8'); }

(async () => {
  const html = readText('index.html');
  const sw = readText('sw.js');
  const version = readText('VERSION.txt');
  assert(version.includes('Version: 0.9.169'), 'offline parity test must target DWSS 0.9.169');
  assert(sw.includes("const APP_VERSION = '0.9.169';"), 'offline cache version must match site version');
  assert(!sw.includes('precacheFrenchShardFamilies') && !sw.includes('frenchOfflineShardCount'), 'optional French shards must not block Service Worker installation');
  assert(sw.includes('activeCache.match(request, { ignoreSearch: true })'), 'cache-busted scripts must resolve to canonical offline cache entries');

  const pronMeta = JSON.parse(readText('french-pronunciation-index.json'));
  const wordMeta = JSON.parse(readText('french-word-index.json'));
  assert(Array.isArray(pronMeta.firstKeys) && pronMeta.firstKeys.length >= 100, 'French pronunciation shard index is incomplete');
  assert(Array.isArray(wordMeta.prefixes) && wordMeta.prefixes.length >= 100, 'French spelling shard index is incomplete');
  const frenchShards = [];
  for (const key of pronMeta.firstKeys) frenchShards.push('french-pronunciation-shards/' + key + '.tsv.gz');
  for (const key of wordMeta.prefixes) frenchShards.push('french-word-shards/' + key + '.tsv.gz');
  assert(frenchShards.length >= 500 && frenchShards.length <= 2000, 'French offline shard inventory has an unexpected size');
  let shardBytes = 0;
  for (const asset of frenchShards) {
    const full = path.join(root, asset);
    assert(fs.existsSync(full), 'offline French shard is missing from deployment artifact: ' + asset);
    const bytes = fs.readFileSync(full);
    assert(bytes.length > 20 && bytes[0] === 0x1f && bytes[1] === 0x8b, 'French shard is not a valid gzip asset: ' + asset);
    shardBytes += bytes.length;
  }
  assert(shardBytes > 30 * 1024 * 1024 && shardBytes < 60 * 1024 * 1024, 'French offline shard package size is outside audited bounds');

  // Verify genuine Chinese-to-French local translation and the matching reading.
  const glossLines = gunzipText('french-gloss-index.tsv.gz').split(/\r?\n/).filter(Boolean);
  const glossRows = glossLines.map(line => line.split('\t')).filter(row => row.length >= 5 && row[1] && row[4]);
  const bonjour = glossRows.find(row => row[1].toLowerCase() === 'bonjour' && row[4].split('¦').includes('你好'));
  assert(bonjour, 'offline Chinese-to-French glossary must contain bonjour -> 你好');
  const pronText = gunzipText('french-pronunciation-shards/bang.tsv.gz');
  const bonjourPron = pronText.split(/\r?\n/).find(line => line.split('\t')[0]?.toLowerCase() === 'bonjour') || '';
  assert(bonjourPron,
    'offline French homophone lookup shard must contain bonjour');

  const wordPrefix = wordMeta.prefixes.includes('bo') ? 'bo' : '';
  assert(wordPrefix, 'French spelling shard for bonjour is missing');
  const wordText = gunzipText('french-word-shards/' + wordPrefix + '.tsv.gz');
  const bonjourWord = wordText.split(/\r?\n/).map(line => line.split('\t')).find(row => row[1]?.toLowerCase() === 'bonjour');
  assert(bonjourWord && bonjourWord[3] && bonjourWord[3] !== '谐音待补',
    'offline French sentence pronunciation index must contain a real bonjour reading');
  assert(String(bonjour[3] || '') === String(bonjourWord[3] || ''),
    'French main gloss and spelling-index homophone must remain aligned offline');

  // Build one offline sandbox from the actual dictionary files and local engines.
  // This exercises real Swahili and French pronunciation searches, not mocked entries.
  const dictionarySource = zlib.gunzipSync(read('dictionary.js.gz')).toString('utf8');
  assert(dictionarySource.length > 100000, 'offline Swahili dictionary asset is incomplete');
  const pronunciationSource = readText('pronunciation-search.js');
  const hanziPinyinSource = readText('hanzi-pinyin.js');
  const frenchExtension = readText('french-extension.js');

  const latePinyinSandbox = { window: {}, document: null };
  vm.runInNewContext(pronunciationSource, latePinyinSandbox, { filename: 'pronunciation-search-first.js' });
  vm.runInNewContext(hanziPinyinSource, latePinyinSandbox, { filename: 'hanzi-pinyin-second.js' });
  const lateHits = latePinyinSandbox.window.DWSSPronunciationSearch.search('给晓',
    [{zh:'明天',variants:[{reading:'该小'}]}],{limit:5});
  assert(lateHits.some(hit => hit.zh === '明天' && hit.score >= 0.90),
    'late pinyin map load must not disable Swahili reverse lookup');

  const offlineSandbox = { window: {}, document: null };
  vm.runInNewContext(hanziPinyinSource, offlineSandbox, { filename: 'hanzi-pinyin.js' });
  vm.runInNewContext(pronunciationSource, offlineSandbox, { filename: 'pronunciation-search.js' });
  vm.runInNewContext(dictionarySource, offlineSandbox, { filename: 'dictionary.js.gz' });
  vm.runInNewContext(frenchExtension, offlineSandbox, { filename: 'french-extension.js' });

  const pinyinEngine = offlineSandbox.window.DWSSPronunciationSearch;
  assert(pinyinEngine && typeof pinyinEngine.search === 'function' &&
    typeof pinyinEngine.toSyllables === 'function',
    'offline Chinese-homophone search engine is unavailable');

  // Use a real Swahili source-dictionary record and its actual local Chinese reading.
  const swRows = offlineSandbox.window.SW_DB;
  assert(Array.isArray(swRows) && swRows.length > 1000, 'offline Swahili source dictionary is incomplete');
  let swahiliSearchPassed = false;
  let swahiliSearchTerm = '';
  for (const item of swRows) {
    for (const variant of item.variants || []) {
      const reading = String(variant.reading || '').trim();
      if (!reading || pinyinEngine.toSyllables(reading, true).length < 2) continue;
      const matches = pinyinEngine.search(reading, [{
        zh: item.zh, category: '斯语', variants: [{ reading, source: variant.source || '离线词库' }]
      }], { limit: 5 });
      if (matches.some(match => match.zh === item.zh && match.score === 1)) {
        swahiliSearchPassed = true;
        swahiliSearchTerm = reading;
        break;
      }
    }
    if (swahiliSearchPassed) break;
  }
  assert(swahiliSearchPassed, 'actual Swahili source dictionary entries cannot be found by offline Chinese-homophone search');

  // Also run the main Swahili translator with navigator.onLine=false using its real
  // local source dictionary. The tokenizer must return a locally matched segment.
  const swDom = new JSDOM(html, { url: 'https://dwss.test/', runScripts: 'outside-only' });
  Object.defineProperty(swDom.window.navigator, 'onLine', { value: false, configurable: true });
  swDom.window.eval(dictionarySource);
  swDom.window.eval(hanziPinyinSource);
  swDom.window.eval(pronunciationSource);
  swDom.window.eval(readText('app.js'));
  const swApi = swDom.window.KolweziSwahili;
  assert(swApi && typeof swApi.translate === 'function', 'offline Swahili translator API is unavailable');
  const swHeadword = swDom.window.SW_DB.find(item =>
    item && item.zh === '明天' && Array.isArray(item.variants) && item.variants.some(v => String(v.reading || '').trim()));
  assert(swHeadword, 'known 明天 offline Swahili dictionary record was not found');
  const swTranslation = swApi.translate('明天');
  assert(swTranslation && swTranslation.localHits > 0 &&
    swTranslation.segments.some(segment => segment.type === 'local' && segment.reading),
    'Swahili main translation did not produce a local reading while offline');

  const mainInput = swDom.window.document.getElementById('inputText');
  const mainResult = swDom.window.document.getElementById('resultReading');
  const resultCard = swDom.window.document.getElementById('resultCard');
  const staleFrenchButton = swDom.window.document.getElementById('dwssMainFrMode');
  assert(mainInput && mainResult && resultCard && staleFrenchButton, 'main controls are incomplete');
  mainInput.value = swHeadword.zh;
  resultCard.removeAttribute('data-dwss-lang');
  staleFrenchButton.classList.add('active');
  assert(typeof swDom.window.DWSSRenderTranslation === 'function', 'main result hook is missing');
  mainInput.dispatchEvent(new swDom.window.Event('input', { bubbles: true }));
  swDom.window.DWSSRenderTranslation();
  const expectedReading = swTranslation.segments.find(segment => segment.type === 'local' && segment.reading).reading;
  assert(!mainResult.hidden && mainResult.value.includes(expectedReading),
    'actual 明天 Swahili result box must show its local homophone despite stale French button styling; got: ' +
    JSON.stringify({ value: mainResult.value, expected: expectedReading, input: mainInput.value,
      activeFrenchClass: staleFrenchButton.classList.contains('active'), lang: resultCard.dataset.dwssLang || 'sw' }));

  const queryInput = swDom.window.document.getElementById('pronunciationSearch');
  const queryResults = swDom.window.document.getElementById('pronunciationResults');
  assert(queryInput && queryResults, 'pronunciation query controls are missing');
  queryInput.value = '给晓';
  assert(typeof swDom.window.DWSSRenderPronunciationLookup === 'function', 'query result renderer hook is missing');
  await swDom.window.DWSSRenderPronunciationLookup();
  assert(queryResults.textContent.includes('明天') && queryResults.textContent.includes('该小'),
    'real Swahili reverse query must render 明天 and 该小; got: ' + queryResults.textContent);
  swDom.window.close();

  // Genuine local French glossary -> Chinese-to-French translation and homophone.
  const frenchTools = offlineSandbox.window.DWSSFrenchTools;
  assert(frenchTools && typeof frenchTools.translateChinese === 'function' &&
    typeof frenchTools.buildFrenchWordReadingLookup === 'function' &&
    typeof frenchTools.buildFrenchWordPairs === 'function',
    'offline French translation helpers are unavailable');
  const meaningIndex = new Map();
  for (const row of glossRows) {
    const meanings = String(row[4] || '').split('¦').filter(Boolean);
    const record = { word: row[1], ipa: row[2], reading: row[3], meanings, confidence: row[5] || '' };
    for (const meaning of meanings) {
      if (!meaningIndex.has(meaning)) meaningIndex.set(meaning, []);
      meaningIndex.get(meaning).push(record);
    }
  }
  const localFrench = frenchTools.translateChinese('你好', meaningIndex);
  assert(localFrench.words.toLowerCase().includes('bonjour') && localFrench.reading.trim(),
    'offline Chinese-to-French translation must return a word and Chinese homophone');
  const localLookup = frenchTools.buildFrenchWordReadingLookup([{
    word: bonjourWord[1], ipa: bonjourWord[2], reading: bonjourWord[3], confidence: bonjourWord[4], kind: bonjourWord[5]
  }]);
  const localPairs = frenchTools.buildFrenchWordPairs('bonjour', localLookup, []);
  assert(localPairs.length === 1 && localPairs[0].reading === bonjourWord[3],
    'offline French single-word gloss must expose the same word-level homophone');

  // French reverse pronunciation search uses the actual on-disk shard row and
  // the same real Chinese-pinyin engine as the Swahili lookup.
  const frenchQueryTools = offlineSandbox.window.DWSSFrenchQueryTools;
  assert(frenchQueryTools && typeof frenchQueryTools.search === 'function',
    'offline French pronunciation query tools are unavailable');
  const frenchCandidate = {
    zh: bonjourPron.split('\t')[0],
    category: '法语',
    variants: [{ reading: bonjourPron.split('\t')[2], latin: bonjourPron.split('\t')[1], source: '离线法语发音分片' }]
  };
  const frenchPronunciationHits = frenchQueryTools.search(
    frenchCandidate.variants[0].reading, [frenchCandidate], pinyinEngine, 10
  );
  assert(frenchPronunciationHits.some(hit => hit.zh === 'bonjour' && hit.score === 1),
    'actual French pronunciation shard cannot be searched offline by its Chinese homophone');


  for (const asset of ['app.js','boot.js','shared-lexicon.js','dictionary-overrides.js','hanzi-pinyin.js',
    'pronunciation-search.js','dwss-pronunciation-controls.js','french-extension.js',
    'french-translation-runtime.js','french-gloss-index.tsv.gz','french-pronunciation-index.json',
    'french-word-index.json','pronunciation-query-editor.js']) {
    assert(fs.existsSync(path.join(root, asset)) && read(asset).length > 0, 'offline core asset missing: ' + asset);
  }
  for (const asset of ['dictionary.js.gz','hanzi-pinyin.js','pronunciation-search.js',
    'dwss-pronunciation-controls.js','french-extension.js','french-translation-runtime.js',
    'french-gloss-index.tsv.gz','french-pronunciation-index.json','french-word-index.json',
    'pronunciation-query-editor.js']) {
    assert(sw.includes(asset), 'Service Worker base cache is missing: ' + asset);
  }

  // Verify every URL passed to cache.addAll() points to a real, same-origin artifact.
  // A single missing/cross-origin entry rejects the whole Service Worker installation.
  const precacheMatch = sw.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/);
  assert(precacheMatch, 'Service Worker core pre-cache list is missing');
  assert(sw.includes('DWSS_OFFLINE_NAVIGATION_FALLBACK_0169'),
    'Service Worker must include the dedicated PWA offline navigation fallback');
  const precacheScope = new URL('https://yanyao8686-debug.github.io/dwss-kolwezi-swahili/');
  const precacheUrls = [...precacheMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);
  assert(precacheUrls.some(value => new URL(value, precacheScope).pathname.endsWith('/index.html')),
    'the canonical index.html shell must be explicitly included in core pre-cache');
  for (const value of precacheUrls) {
    const url = new URL(value, precacheScope);
    assert.equal(url.origin, precacheScope.origin,
      'core pre-cache must not depend on a cross-origin asset that can block installation: ' + value);
    assert(url.pathname.startsWith(precacheScope.pathname),
      'core pre-cache asset must remain within the DWSS application scope: ' + value);
    let relative = decodeURIComponent(url.pathname.slice(precacheScope.pathname.length));
    if (!relative || relative.endsWith('/')) relative += 'index.html';
    const local = path.join(root, relative);
    assert(fs.existsSync(local) && fs.statSync(local).size > 0,
      'every core pre-cache URL must exist in the published artifact: ' + value);
    if (relative.endsWith('.gz')) {
      const bytes = fs.readFileSync(local);
      assert(bytes.length > 20 && bytes[0] === 0x1f && bytes[1] === 0x8b,
        'pre-cached gzip asset must have a valid gzip header: ' + value);
    }
  }

  // Run the actual Service Worker install handler in a deterministic cache simulator.
  // This proves it schedules every French shard and that versioned scripts match offline.
  const scope = 'https://yanyao8686-debug.github.io/dwss-kolwezi-swahili/';
  const stored = new Map();
  const indexBody = new Map([
    [new URL('./index.html', scope).href, html],
    [new URL('./', scope).href, html],
    [new URL('./french-pronunciation-index.json', scope).href, readText('french-pronunciation-index.json')],
    [new URL('./french-word-index.json', scope).href, readText('french-word-index.json')]
  ]);
  const normalize = (value, ignoreSearch = false) => {
    const u = new URL(typeof value === 'string' ? value : value.url, scope);
    if (ignoreSearch) { u.search = ''; u.hash = ''; }
    return u.href;
  };
  const cache = {
    async addAll(entries) {
      for (const entry of entries) {
        const key = normalize(entry);
        stored.set(key, new Response(indexBody.get(key) || 'cached-static-asset'));
      }
    },
    async match(value, options = {}) {
      const key = normalize(value, !!options.ignoreSearch);
      if (stored.has(key)) return stored.get(key).clone();
      return null;
    },
    async put(value, response) { stored.set(normalize(value), response.clone()); }
  };
  let networkRequests = 0;
  const handlers = {};
  const context = {
    URL, Request, Response, Promise, setTimeout, clearTimeout,
    caches: { open: async () => cache, keys: async () => ['dwss-kolwezi-0.9.169'], delete: async () => true },
    fetch: async () => { networkRequests++; return new Response('cached-french-shard', { status: 200 }); },
    self: {
      registration: { scope }, location: new URL(scope),
      clients: { claim: async () => {} },
      addEventListener(name, callback) { (handlers[name] ||= []).push(callback); },
      skipWaiting: async () => {}
    }
  };
  vm.runInNewContext(sw, context, { filename: 'sw.js' });
  async function dispatchFetch(request) {
    let responsePromise = null, stopped = false, calls = 0;
    const event = {
      request,
      respondWith(promise) {
        if (responsePromise) throw new Error('fetch event called respondWith more than once');
        responsePromise = promise;
      },
      stopImmediatePropagation() { stopped = true; }
    };
    for (const handler of handlers.fetch || []) {
      handler(event);
      calls += 1;
      if (stopped) break;
    }
    assert(responsePromise, 'the Service Worker did not provide a fetch response');
    return { response: await responsePromise, stopped, calls };
  }
  let installPromise;
  handlers.install[0]({ waitUntil(promise) { installPromise = promise; } });
  assert(installPromise, 'Service Worker install handler did not register its promise');
  await installPromise;
  assert(networkRequests === 0,
    'Service Worker install must not download optional French shards: ' + networkRequests);
  for (const asset of frenchShards) {
    const url = new URL('./' + asset, scope).href;
    assert(!(await cache.match(url)), 'French shard should be cached on demand, not during core installation: ' + asset);
  }
  const cacheBustedScripts = [
    './supabase.min.js?dwss-release=0.9.169',
    './shared-lexicon.js?dwss-release=0.9.169',
    './boot.js?dwss-release=0.9.169',
    './french-extension.js?dwss-release=0.9.169',
    './french-translation-runtime.js?dwss-release=0.9.169',
    './pronunciation-query-editor.js?dwss-release=0.9.169'
  ];
  for (const asset of cacheBustedScripts) {
    assert(await cache.match(new URL(asset, scope).href, { ignoreSearch: true }),
      'versioned script cannot resolve to cached offline asset: ' + asset);
  }
  const request = new Request(new URL('./shared-lexicon.js?dwss-release=0.9.169', scope).href);
  let offlineResponsePromise;
  context.fetch = async () => { throw new Error('offline'); };
  const staticDispatch = await dispatchFetch(request);
  const offlineResponse = staticDispatch.response;
  assert(offlineResponse && offlineResponse.ok, 'versioned shared-lexicon script failed while offline');
  const frenchShardUrl = new URL('./french-pronunciation-shards/bang.tsv.gz', scope).href;
  const frenchShardRequest = new Request(frenchShardUrl + '?dwss-release=0.9.169');
  let frenchShardResponsePromise;
  context.fetch = async () => { networkRequests++; return new Response('cached-french-shard', { status: 200 }); };
  const frenchShardDispatch = await dispatchFetch(frenchShardRequest);
  const frenchShardResponse = frenchShardDispatch.response;
  assert(frenchShardResponse && frenchShardResponse.ok && networkRequests === 1,
    'first-use French pronunciation shard must load online without being part of the install event');
  assert(await cache.match(frenchShardUrl), 'first-use French shard was not saved to the active cache');

  context.fetch = async () => { throw new Error('offline'); };
  const frenchShardOfflineRequest = new Request(frenchShardUrl + '?dwss-release=0.9.169&offline-check=1');
  let frenchShardOfflinePromise;
  const frenchShardOfflineDispatch = await dispatchFetch(frenchShardOfflineRequest);
  const frenchShardOffline = frenchShardOfflineDispatch.response;
  assert(frenchShardOffline && frenchShardOffline.ok && networkRequests === 1,
    'a previously requested French shard must remain available offline from its on-demand cache');

  // Simulate launching the installed PWA with its actual query-based start URL
  // while all network requests fail. The navigation must return cached index.html.
  const pwaStartRequest = {
    url: scope + '?app=dwss-kolwezi-swahili',
    method: 'GET',
    mode: 'navigate'
  };
  context.fetch = async () => { throw new Error('offline navigation'); };
  const offlineNavigation = await dispatchFetch(pwaStartRequest);
  assert(offlineNavigation.stopped && offlineNavigation.calls === 1,
    'offline navigation handler must take ownership before the general asset fetch handler');
  assert(offlineNavigation.response.ok,
    'the installed PWA start URL must open from the cached index.html when offline');
  assert.equal(await offlineNavigation.response.text(), html,
    'query-based PWA start URL must fall back to the complete cached application shell');
  const canonicalIndex = await cache.match(new URL('./index.html', scope).href, { ignoreSearch: true });
  assert(canonicalIndex, 'canonical index.html must be available in the active release cache');

  console.log('PASS DWSS 0.9.169 offline parity: Swahili core installation does not wait for optional French shards; all ' +
    frenchShards.length + ' French spelling/pronunciation shard files remain available for on-demand caching (' +
    (shardBytes / 1024 / 1024).toFixed(1) + ' MiB inventory).');
})().catch(error => { console.error(error); process.exitCode = 1; });
