const byId = id => document.getElementById(id);
const dom = Object.fromEntries([...document.querySelectorAll('[id]')].map(element => [element.id, element]));
const query = new URLSearchParams(location.search);
const embedded = location.pathname === '/admin/review-studio/';
const runId = embedded && query.get('run');
const reviewPath = runId && '/admin/api/onboarding/' + encodeURIComponent(runId) + '/review';
const mediaRequests = new Map();
const langName = new Intl.DisplayNames(['en'], {type:'language'});
const formatLang = code => langName.of(code);
const date = new Intl.DateTimeFormat('en', {dateStyle:'medium', timeStyle:'short'});
const formatTime = ms => {
 const tenth = Math.floor(Math.max(0, ms) / 100);
 return `${Math.floor(tenth / 600)}:${String(Math.floor(tenth / 10) % 60).padStart(2, '0')}.${tenth % 10}`;
};
const trackNames = {mix:'Mix', narration:'Narration', sound:'Sound effects', music:'Music'};
const trackAreas = {mix:'Mix', narration:'Narration', sound:'Sound', music:'Music'};
let workspace, bookId, detail, versionNo, language, clipId, track = 'mix';
let showAll = false, page = 'review', snapshot, running = false, timer, selectionToken = 0;
let pendingSeek;
let sceneFrame, scenePreview;
let selectedPicture;
let sceneVisible = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const scenePictures = new Map();
const editorialReview = () => embedded && ['editorial','animation'].includes(detail?.phase);

function node(tag, text, className) {
 const element = document.createElement(tag);
 if (text !== undefined) element.textContent = text;
 if (className) element.className = className;
 return element;
}
function button(text, action, className) {
 const element = node('button', text, className);
 element.type = 'button';
 element.addEventListener('click', action);
 return element;
}
function options(element, values, value) {
 element.replaceChildren(...values.map(([id, label]) => new Option(label, id)));
 if (values.some(([id]) => id === value)) element.value = value;
 return element.value;
}
function announce(message = '') {
 dom.notice.hidden = !message;
 dom.notice.textContent = message;
}
async function json(path, init) {
 const response = embedded ? await adminRequest(path, init) : await fetch(path, init);
 if (!response.ok) {
  const data = await response.json().catch(() => ({}));
  throw new Error(data.error || `Studio request failed (${response.status}).`);
 }
 return response.json();
}
async function adminRequest(path, init) {
 let retained;
 try {retained = sessionStorage.getItem('narrivoy-admin-sign-in');} catch { /* Session cookies still work. */ }
 const response = await fetch(path, {...init, cache:'no-store',
  headers:{...init?.headers,...(retained?{Authorization:'Bearer '+retained}:{'X-Narrivoy-Admin':'1'})}});
 if (!response.ok) {
  const data = await response.json().catch(() => ({}));
  throw new Error(data.error || 'Review Studio could not load this item.');
 }
 return response;
}
function setMedia(element, key, path) {
 const previous = mediaRequests.get(element);
 if (previous?.key === key) return;
 previous?.controller.abort();
 if (previous?.url) URL.revokeObjectURL(previous.url);
 element.removeAttribute('src');
 if (element instanceof HTMLMediaElement) element.load();
 mediaRequests.delete(element);
 if (!path) return;
 const controller = new AbortController();
 const request = {controller,key};
 mediaRequests.set(element,request);
 void adminRequest(path,{signal:controller.signal}).then(response=>response.blob()).then(blob=>{
  if (mediaRequests.get(element)!==request) return;
  request.url=URL.createObjectURL(blob);
  element.src=request.url;
 }).catch(error=>{if (error.name!=='AbortError'&&mediaRequests.get(element)===request) {mediaRequests.delete(element);announce(error.message);}});
}
function selectTake(next) {
 detail = next;
 bookId = next.book.id;
 workspace = {catalog:[next.book]};
 const languages = [...new Set(next.takes.map(take=>take.language))];
 options(dom['review-language'],languages.map(lang=>[lang,formatLang(lang)]),next.take.language);
 const narrators = next.takes.filter(take=>take.language===next.take.language);
 options(dom['review-narrator'],narrators.map(take=>[take.persona,narrationLabel(take.persona)]),next.take.persona);
 dom['review-narrator-control'].hidden = editorialReview();
 dom['review-takes'].hidden = false;
}
function narrationLabel(persona) {
 return persona === 'codex-subscription' ? 'Codex' : persona;
}
async function openTake(take) {
 const token = ++selectionToken;
 running = true;
 dom['review-language'].disabled = dom['review-narrator'].disabled = true;
 announce('Loading review…');
 try {
  const next = await json(reviewPath + (take?'?'+new URLSearchParams(take):''));
  if (token !== selectionToken) return;
  versionNo = clipId = language = selectedPicture = undefined;
  dom['issue-form'].reset();
  track = 'mix';
  selectTake(next);
  announce();
 } catch (error) { if (token === selectionToken) announce(error.message); }
 finally {if (token === selectionToken) {running = false;render();}}
}
function current() {
 const review = detail?.review;
 const head = review?.versions.at(-1);
 const version = review?.versions.find(item => item.number === versionNo &&
  (!review.narration || reviewPassages(item, review.narration).length)) ?? head;
 const clip = version?.clips.find(item => item.id === clipId);
 return {review, head, version, clip};
}
function navigate(target) {
 page = target;
 dom.workspace.hidden = target !== 'review';
 dom.report.hidden = target !== 'report';
 if (target !== 'review') { dom.audio.pause(); dom['previous-audio'].pause(); }
 [['review-nav','review'],['report-nav','report']].forEach(([id, value]) => {
  if (page === value) byId(id).setAttribute('aria-current', 'page');
  else byId(id).removeAttribute('aria-current');
 });
 if (target === 'report') renderReport();
}
function renderQueue() {
 if (embedded) return;
 const query = dom.search.value.trim().toLocaleLowerCase();
 const {catalog} = workspace;
 const active = catalog.filter(book => ['In review', 'Fixes requested'].includes(book.status)).length;
 const candidates = catalog.filter(book => book.age).length;
 dom['queue-summary'].textContent = `${active} in review · ${candidates} sourced titles`;
 dom['active-queue'].setAttribute('aria-pressed', String(!showAll));
 dom['catalog-queue'].setAttribute('aria-pressed', String(showAll));
 const filtered = catalog.filter(book => (showAll || query || book.status !== 'Sourced') &&
  (!query || `${book.title} ${book.author} ${book.id}`.toLocaleLowerCase().includes(query)));
 dom.books.replaceChildren(...filtered.map(book => {
  const item = button('', () => void openBook(book.id).catch(error => announce(error.message)), 'book-item');
  item.append(node('strong', book.title), node('span', [book.age, book.status].filter(Boolean).join(' · ')));
  if (book.id === bookId) item.setAttribute('aria-current', 'true');
  return item;
 }));
 if (!filtered.length) dom.books.append(node('p', query ? 'No matching books.' : 'No books in the review queue.', 'subtle'));
}
function renderReport() {
 if (!workspace) return;
 const books = workspace.catalog;
 const groups = books.filter(book => book.age);
 const ageGroups = [...new Set(groups.map(book => book.age))];
 const translations = groups.filter(book => new Set(book.editions.map(edition => edition.lang)).size > 1).length;
 const counts = [
  ['Sourced candidates', groups.length], ['With translations', translations],
  ['In review', books.filter(book => ['In review','Fixes requested'].includes(book.status)).length],
  ['Open issues', books.reduce((total, book) => total + book.open, 0)], ['Accepted', books.filter(book => book.status === 'Accepted').length],
 ];
 dom['report-context'].textContent = `${groups.length} sourcing candidates · ${books.length - groups.length} prepared books`;
 dom.totals.replaceChildren(...counts.map(([label, total]) => {
  const item = node('div'); item.append(node('dt', label), node('dd', total)); return item;
 }));
 dom.coverage.replaceChildren(...ageGroups.map(age => {
  const row = node('tr');
  const byReader = label => groups.filter(book => book.age === age && book.readers === label);
  const boys = byReader('Boys / men');
  const girls = byReader('Girls / women');
  const science = list => list.filter(book => /science/iu.test(book.subject)).length;
  [age, boys.length + ' / 10', girls.length + ' / 10', science(boys), science(girls)].forEach(value => row.append(node('td', value)));
  return row;
 }));
 const filtered = books.filter(book => dom['report-filter'].value === 'All statuses' || book.status === dom['report-filter'].value);
 dom['report-rows'].replaceChildren(...filtered.map(book => {
  const row = node('tr');
  const title = node('td');
  title.append(button(book.title, () => void openBook(book.id).catch(error => announce(error.message)), 'title-link'));
  row.append(title);
  [[book.age, book.readers].filter(Boolean).join(' · ') || 'Prepared book',
   [...new Set(book.editions.map(edition => edition.lang.toUpperCase()))].join(' · ') || '—',
   book.status, book.open].forEach(value => row.append(node('td', value)));
  return row;
 }));
}
function sourceRows(book) {
 const list = node('ul');
 for (const edition of book.editions) {
  const li = node('li');
  const label = [formatLang(edition.lang), edition.title, edition.translator, edition.rights].filter(Boolean).join(' · ');
  if (edition.url) {
   const anchor = node('a', label);
   anchor.href = edition.url; anchor.target = '_blank'; anchor.rel = 'noreferrer';
   li.append(anchor);
  } else li.append(label);
  list.append(li);
 }
 return list;
}
function renderIntake(book, head, review) {
 dom.intake.hidden = !!book.prepared;
 if (dom.intake.hidden) return;
 dom.source.replaceChildren(sourceRows(book));
 if (book.note) dom.source.append(node('p', book.note, 'subtle'));
 const currentLang = dom['import-language'].value;
 const languages = review.narration ? [review.narration.lang] : [...new Set(book.editions.map(edition => edition.lang))];
 options(dom['import-language'], languages.map(lang => [lang,formatLang(lang)]), currentLang);
 dom['import-language'].disabled = !!review.narration;
 dom['import-form'].hidden = !!snapshot || !!review.accepted;
 dom.complete.hidden = !head;
 dom.complete.textContent = head?.complete ? 'Reopen manuscript intake' : 'Mark manuscript complete';
 dom.complete.disabled = running || !!detail.busy;
 dom['import-form'].querySelector('button[type=submit]').disabled = running || !!detail.busy;
}
function updateAudio(element, path) {
 if (embedded) {
  element.hidden = !path;
  const clip = current().clip;
  const params = path && new URLSearchParams({...detail.take,binding:detail.binding,clipId:clip.id,track:path});
  setMedia(element,params?String(params):'',params?reviewPath+'-audio?'+params:'');
  return;
 }
 if (!path) {
  element.hidden = true;
  if (element.hasAttribute('src')) { element.removeAttribute('src'); element.load(); }
  return;
 }
 element.hidden = false;
 const url = './media/' + path;
 if (element.getAttribute('src') !== url) element.src = url;
}
function renderCues(clip) {
 dom.cues.hidden = clip.cues.length === 0;
 dom['cue-summary'].textContent = 'Audio cues · ' + clip.cues.length;
 const table = node('table');
 const tr = node('tr');
 ['Cue','Time','Level'].forEach(label => { const th = node('th', label); th.scope='col'; tr.append(th); });
 const thead = node('thead'); thead.append(tr);
 const tbody = node('tbody');
 for (const cue of clip.cues) {
  const row = node('tr');
  const time = node('td');
  const seek = button(formatTime(cue.startMs), () => {
   if (dom.audio.hidden) return;
   if (dom.audio.readyState) dom.audio.currentTime = cue.startMs / 1000;
   else { pendingSeek = cue.startMs / 1000; dom.audio.load(); }
  }, 'small-button');
  time.append(seek, ' – ' + formatTime(cue.endMs));
  row.append(node('td', cue.id.replace(/^\d{4}-(?:sound|music)-/u,'').replaceAll('-', ' ')), time, node('td', cue.gainDb + ' dB' + (cue.speechRelative ? ' vs. speech' : '')));
  tbody.append(row);
 }
 table.append(thead, tbody);
 dom['cue-list'].replaceChildren(table);
}
function picture(path, alt = '') {
 const key = (embedded ? detail.binding + ':' : '') + path;
 if (!scenePictures.has(key)) {
  const img = node('img');
  img.alt = alt;
  img.addEventListener('load',refreshScenePlayback);
  if (embedded) {
   const params = new URLSearchParams({path,binding:detail.assetBinding??detail.binding});
   setMedia(img,key,reviewPath.replace(/\/review$/u,'/asset')+'?'+params);
  } else img.src = './media/' + path;
  scenePictures.set(key,img);
 }
 return scenePictures.get(key);
}
function renderScene(at, previewScene) {
 const clip = current().clip;
 if (!clip) return;
 const stage = dom['scene-image'];
 const scene = previewScene ?? clip.visuals?.findLast(change => change.startMs <= at);
 const layers = reducedMotion.matches ? undefined : scene?.layers;
 const layered = !!layers?.length;
 const finalStill = scene?.stillAfter && scene.layers?.every(layer => at >= layer.endMs) && scene.stillAfter;
 const path = editorialReview()?selectedPicture:(layered && scene.background) || finalStill || scene?.image || clip.image;
 dom['image-wrap'].hidden = !path;
 if (!path) {stage.replaceChildren();return;}
 const plate = picture(path, clip.imageAlt);
 const sprites = layered ? layers.map(layer => picture(layer.image)) : [];
 if (stage.firstElementChild !== plate || sprites.length !== stage.childElementCount - 1 ||
     sprites.some((sprite,i) => stage.children[i+1] !== sprite)) {
  stage.replaceChildren(plate,...sprites);
 }
 stage.toggleAttribute('data-layered',layered);
 for (const [i,sprite] of sprites.entries()) {
  const layer = layers[i];
  const progress = Math.max(0, Math.min(1, (at-layer.startMs)/(layer.endMs-layer.startMs)));
  const ease = progress * progress * (3-2*progress);
  const value = key => layer.from[key] + (layer.to[key]-layer.from[key])*ease;
  Object.assign(sprite.style,{left:value('x')*100+'%',top:value('y')*100+'%',
   width:layer.width*100+'%',height:layer.height*100+'%',opacity:value('opacity'),
   transform:`scale(${value('scale')}) rotateY(${value('turn')}deg)`});
 }
}
function refreshScenePlayback() {
 cancelAnimationFrame(sceneFrame);
 const preview = scenePreview;
 const visible = sceneVisible && !document.hidden;
 if (preview && !reducedMotion.matches && preview.images.every(img => img.complete && img.naturalWidth > 0)) {
  const now = performance.now();
  if (visible && preview.lastFrame !== undefined) {
   preview.at = Math.min(preview.end, preview.at + now - preview.lastFrame);
  }
  preview.lastFrame = visible ? now : undefined;
  renderScene(preview.at, preview.scene);
  if (visible && preview.at < preview.end) sceneFrame = requestAnimationFrame(refreshScenePlayback);
  return;
 }
 renderScene((pendingSeek ?? dom.audio.currentTime) * 1000);
 if (!dom.audio.paused && !dom.audio.ended) sceneFrame = requestAnimationFrame(refreshScenePlayback);
}
function firstMotion(clip) {
 for (const scene of clip.visuals ?? []) {
  const moving = scene.layers?.filter(layer => layer.endMs > 0 && layer.startMs < clip.durationMs);
  if (!scene.background || !moving?.length) continue;
  const start = Math.max(0, Math.min(...moving.map(layer => layer.startMs)));
  const end = Math.min(clip.durationMs, start + 5000, Math.max(...moving.map(layer => layer.endMs)));
  if (end > start) return {scene, start, end};
 }
}
function renderClip(review, version, clip) {
 if (!clip) return;
 const editorial = editorialReview();
 const pictures = editorial ? detail.pictures : [];
 dom['review-picture-control'].hidden = !pictures.length;
 if (pictures.length) {
  const preferred = selectedPicture??clip.pictures?.[0]??clip.image;
  selectedPicture = options(dom['review-picture'],[[ '', 'No illustration selected'],...pictures.map(item=>[item.path,item.label])],preferred);
 }
 const needed = new Set((editorial?[selectedPicture]:[clip.image,...(clip.visuals??[]).flatMap(scene=>[
  scene.image,scene.background,scene.stillAfter,...(scene.layers??[]).map(layer=>layer.image),
 ])]).filter(Boolean));
 const neededKeys = new Set([...needed].map(path => (embedded ? detail.binding + ':' : '') + path));
 for (const [key,img] of scenePictures) {
  if (!neededKeys.has(key)) {
   if (embedded) setMedia(img,'','');
   scenePictures.delete(key);
  }
 }
 const label = pictures.find(item=>item.path===selectedPicture)?.label;
 for (const path of needed) picture(path,path===selectedPicture?label:clip.imageAlt);
 dom['scene-caption'].textContent = label??clip.label;
 dom['review-player'].hidden = editorial;
 dom['voice-credit'].textContent = narrationLabel(clip.voice ?? '');
 if (!clip[track]) track = clip.mix ? 'mix' : 'narration';
 const take = embedded ? detail.take.language + '/' + detail.take.persona : '';
 const sameSection = dom.audio.dataset.clip === clip.id && dom.audio.dataset.binding === (detail.binding ?? '') &&
  dom.audio.dataset.take === take;
 if (!sameSection) {
  pendingSeek = undefined;
  const motion = embedded && !editorial && firstMotion(clip);
  scenePreview = motion ? {scene:motion.scene, at:motion.start, end:motion.end,
   images:[picture(motion.scene.background), ...motion.scene.layers.map(layer => picture(layer.image))]} : undefined;
 }
 dom.audio.dataset.clip = clip.id;
 dom.audio.dataset.binding = detail.binding ?? '';
 dom.audio.dataset.take = take;
 dom.tracks.replaceChildren(...Object.entries(trackNames).filter(([name])=>name!=='music'||embedded).map(([name,label]) => {
  const item = button(label, () => {
   if (track === name) return;
   scenePreview = undefined;
   pendingSeek ??= dom.audio.currentTime;
   track = name;
   render();
  });
  item.disabled = !clip[name];
  if (item.disabled) item.title = 'This section has no ' + label.toLowerCase() + ' track.';
  item.setAttribute('aria-pressed', String(name === track && !!clip[name]));
  return item;
 }));
 updateAudio(dom.audio, clip[track]);
 refreshScenePlayback();
 dom['audio-empty'].hidden = !!clip.narration;
 const editable = !snapshot && !review.accepted && version.number === review.versions.at(-1).number;
 dom.record.hidden = !editable || !!clip.narration;
 const sameVoice = !review.narration || review.narration.voice.startsWith('Codex speech · ');
 dom.record.disabled = !detail.speech || !sameVoice || running || !!detail.busy;
 dom.record.title = !sameVoice ? 'A fresh take must use the narrator under review.'
  : !detail.speech ? 'New narration requires NARRATION_API_KEY.' : '';
 dom.passage.textContent = clip.text;
 dom.passage.lang = clip.lang;
 if (editorial) dom.cues.hidden = true;
 else renderCues(clip);
 const previous = review.versions.find(item => item.number === version.number - 1)?.clips.find(item => item.id === clip.id);
 dom.compare.hidden = !previous;
 dom['change-note'].textContent = version.summary;
 dom['previous-text'].hidden = !previous || previous.text === clip.text;
 dom['previous-text'].textContent = previous?.text ?? '';
 dom['previous-text'].lang = clip.lang;
 const previousPath = previous?.[track] !== clip[track] ? previous?.[track] : undefined;
 updateAudio(dom['previous-audio'], previousPath);
 dom['previous-empty'].hidden = !!previousPath;
}
function reviewPassages(version, narration) {
 return version.clips.filter(item => !narration ||
  (item.lang === narration.lang && (!item.voice || item.voice === narration.voice)));
}
function playbackPoint() {
 if (editorialReview() || dom.audio.hidden || dom.audio.dataset.clip !== clipId) return null;
 const atMs = Math.round((pendingSeek ?? dom.audio.currentTime) * 1000);
 return embedded ? Math.min(atMs, current().clip.durationMs) : atMs;
}
function issueArea() {
 if (embedded&&dom['issue-area'].value) return dom['issue-area'].value;
 if (editorialReview()) return 'Text';
 return dom.audio.hidden ? 'Text' : trackAreas[track];
}
function renderIssueContext() {
 const clip = current().clip;
 if (!clip) return;
 const atMs = playbackPoint();
 const picture = detail.pictures?.find(item=>item.path===selectedPicture);
 dom['issue-context'].textContent = [issueArea(), issueArea()==='Illustration'?picture?.label:clip.label,
  atMs === null ? '' : formatTime(atMs)].filter(Boolean).join(' · ');
}
function showFix(issue, scroll = false) {
 const targetId = issue.resolvedClipId ?? issue.clipId;
 const version = detail.review.versions.find(item => item.number === issue.resolvedIn);
 const target = version?.clips.find(item => item.id === targetId);
 if (!target) return;
 versionNo = issue.resolvedIn; language = target.lang; clipId = target.id;
 const kind = issue.resolvedKind ?? issue.kind;
 track = kind === 'Sound' ? 'sound' : kind === 'Narration' ? 'narration' : 'mix';
 render();
 dom.compare.open = true;
 if (scroll) dom['preview-title'].scrollIntoView({block:'start'});
}
function renderIssues(review, version, clip, canStart) {
 const latest = version.number === review.versions.at(-1).number;
 const editable = !snapshot && !review.accepted && latest && detail.phase!=='animation';
 const ready = editable && !running && !detail.busy;
 dom['issue-form'].hidden = !clip || detail.phase==='animation';
 for (const input of dom['issue-form'].elements) input.disabled = !ready || !(review.narration || canStart);
 renderIssueContext();
 const issues = review.issues.filter(issue => !review.narration || issue.lang === review.narration.lang);
 const outstanding = issues.filter(issue => issue.status === 'open' || issue.status === 'proposed').length;
 dom['issue-count'].textContent = outstanding + ' to review';
 let guidance = !issues.length ? embedded?'Notes attach to the current passage, track, and playback point.':
  'Codex uses the feedback to decide which passage and playback point matter.' : '';
 if (!snapshot) {
  if (detail.phase==='animation') guidance = '';
  else if (review.accepted) guidance = 'Reopen the review to add issues.';
  else if (!latest) guidance = 'Open the latest version to add issues.';
  else if (editorialReview()) guidance = 'Review the passage text and illustrations for this language.';
  else if (!review.narration) guidance = canStart ? 'Your first issue locks the narration for this review.'
   : 'Choose an edition with prepared narration to add issues.';
 }
 dom['issue-guidance'].textContent = guidance;
 dom['issue-guidance'].hidden = !dom['issue-guidance'].textContent;
 dom.issues.replaceChildren(...[...issues].reverse().map(issue => {
  const item = node('li', undefined, 'issue');
  const statusName = {open:'Open',proposed:'Ready to check', verified:'Verified',dismissed:'Withdrawn'}[issue.status];
  item.append(node('span', statusName, 'status'));
  const kind = issue.status === 'open' ? issue.kind : issue.resolvedKind ?? issue.kind;
  const picture = detail.pictures?.find(item=>item.path===issue.image);
  item.append(node('p', [kind, formatLang(issue.lang),picture?.label??issue.section, issue.atMs === null ? '' : formatTime(issue.atMs), 'v' + issue.version].filter(Boolean).join(' · '), 'issue-meta'));
  item.append(node('p', issue.note, 'issue-note'));
  for (const note of issue.followUps ?? []) item.append(node('p', 'Follow-up · ' + note, 'issue-note'));
  if (issue.error && issue.status === 'open') item.append(node('p', issue.error, 'issue-error'));
  if (issue.scope && issue.status !== 'open') item.append(node('p', issue.scope, 'issue-meta'));
  const actions = node('div', undefined, 'issue-buttons');
  if (issue.resolvedIn) actions.append(button('Preview v' + issue.resolvedIn, () => showFix(issue, true)));
  if (editable && review.narration && issue.status === 'open') {
   const generate = button(issue.error ? 'Retry fix with Codex' : 'Fix with Codex',
    () => void mutate({action:'revise', issueId:issue.id}), 'primary');
   const dismiss = button('Withdraw', () => void mutate({action:'dismiss', issueId:issue.id}));
   generate.disabled = dismiss.disabled = !ready;
   if (!embedded) actions.append(generate);
   actions.append(dismiss);
  }
  if (embedded) actions.prepend(button(issue.image?'Go to illustration':'Go to passage', () => {
   clipId=issue.clipId;
   selectedPicture=issue.image;
   track={Sound:'sound',Music:'music',Mix:'mix'}[issue.kind]??'narration';
   render();
   if (editorialReview()) return;
   const time=(issue.atMs??0)/1000;
   if(dom.audio.readyState)dom.audio.currentTime=time;
   else pendingSeek=time;
  }));
  if (editable && review.narration && ['proposed','verified'].includes(issue.status)) {
   if (issue.status === 'proposed') {
    const verify = button('Mark verified', () => void mutate({action:'verify', issueId:issue.id}), 'primary');
    verify.disabled = !ready; actions.append(verify);
   }
   const followUp = node('form', undefined, 'follow-up');
   followUp.hidden = true;
   const note = node('textarea');
   note.rows = 2; note.maxLength = 1800;
   const label = node('label', 'What still needs to change?', 'control');
   label.append(note);
   const send = node('button', 'Reopen issue', 'primary small-button');
   send.type = 'submit';
   followUp.append(label, send);
   followUp.onsubmit = event => {
    event.preventDefault();
    void mutate({action:'reopen-issue', issueId:issue.id, note:note.value});
   };
   const reopen = button('Request another fix', () => {
    followUp.hidden = !followUp.hidden;
    reopen.setAttribute('aria-expanded', String(!followUp.hidden));
    if (!followUp.hidden) note.focus();
   });
   reopen.setAttribute('aria-expanded', 'false');
   reopen.disabled = !ready; actions.append(reopen);
   item.append(actions, followUp);
  }
  if (!actions.parentElement) item.append(actions);
  return item;
 }));
}
function render() {
 if (!workspace) return;
 if (embedded) {
  dom['review-language'].disabled = running;
  dom['review-narrator'].disabled = running || dom['review-narrator'].options.length<2;
 }
 renderQueue();
 if (page === 'report') renderReport();
 if (!detail) return;
 const {book, busy} = detail;
 const editorial = editorialReview();
 const {review, head, version} = current();
 const narration = review.narration;
 const previewLang = narration?.lang ?? (version?.clips.some(item => item.lang === language) ? language : version?.clips[0]?.lang);
 const previewVoices = new Set(head?.clips.filter(item => item.lang === previewLang && item.narration && item.voice)
  .map(item => item.voice));
 const summary = workspace.catalog.find(item => item.id === book.id);
 dom['book-meta'].textContent = [book.age, book.readers, book.subject].filter(Boolean).join(' · ');
 dom['book-title'].textContent = embedded?'Review Studio':book.title;
 dom['book-context'].textContent = detail.phase==='animation'
  ? detail.animationState==='blocked'?'Animation is blocked. Resume it from Run progress.':'Final approval opens when animation is complete.'
  : [embedded&&(editorial?'Text and illustration review':'Final approval'),book.author,
   head ? head.clips.length + ' edition sections' : book.editions.length + ' sourced editions'].filter(Boolean).join(' · ');
 dom['book-status'].hidden = false;
 dom['book-status'].textContent = review.accepted
  ? ['Accepted', review.accepted.narration && formatLang(review.accepted.narration.lang), 'v' + review.accepted.version].filter(Boolean).join(' · ')
  : summary.status;
 dom['book-status'].dataset.state = summary.status;
 dom.accept.hidden = !!snapshot || !head || detail.phase==='animation';
 dom.accept.textContent = review.accepted ? 'Reopen review' : narration
  ? editorial?'Approve text and illustrations':embedded?'Approve final edition':'Accept v' + (head?.number ?? 1) : 'Start review';
 const canAccept = !!head && !!narration && version === head && head.complete &&
  (editorial||head.clips.filter(item => item.lang === narration.lang).every(item => item.narration && item.voice === narration.voice)) &&
  !review.issues.some(issue => issue.lang === narration.lang && ['open','proposed'].includes(issue.status));
 const canStart = editorial||previewVoices.size === 1;
 dom.accept.disabled = running || !!busy || (!review.accepted && !(narration ? canAccept : canStart));
 dom.accept.title = review.accepted ? '' : narration && !canAccept
  ? 'Review the latest complete version and verify its fixes.' : !narration && !canStart ? 'Choose an edition with prepared narration.' : '';
 dom['another-review'].hidden = embedded || !!snapshot || !review.accepted;
 dom['another-review'].disabled = running || !!busy;
 dom.review.hidden = !head;
 renderIntake(book, head, review);
 if (!version) { updateAudio(dom.audio); updateAudio(dom['previous-audio']); return; }
 versionNo = version.number;
 const passages = reviewPassages(version, narration);
 const selections = [...new Set(passages.map(clip => clip.lang))].map(lang => [lang, formatLang(lang)]);
 language = options(dom.edition, selections, previewLang);
 dom.edition.disabled = !!narration;
 dom['edition-label'].textContent = narration ? 'Edition (locked for review)' : 'Edition';
 dom.edition.closest('label').hidden = editorial;
 const [currentTrack,textArea,pictureArea] = dom['issue-area'].options;
 currentTrack.hidden = editorial;
 pictureArea.hidden = !editorial||!detail.pictures.length;
 if (editorial&&!dom['issue-area'].value) textArea.selected = true;
 if (!editorial&&dom['issue-area'].value==='Illustration') currentTrack.selected = true;
 dom['issue-note'].placeholder = editorial?'Describe what should change in the text or illustration.':'The room tone competes with the voice. Lower it by 6 dB.';
 const sections = passages.filter(clip => clip.lang === language);
 if (!clipId && embedded && !reducedMotion.matches) clipId = sections.find(clip => firstMotion(clip))?.id;
 clipId = options(dom.section, sections.map(clip => [clip.id,clip.label]), clipId);
 const clip = sections.find(clip => clip.id === clipId);
 const availableVersions = [...review.versions].reverse().filter(item => reviewPassages(item, narration).length);
 options(dom.version, availableVersions.map(item => [String(item.number), 'v' + item.number]), String(version.number));
 dom.versions.replaceChildren(...availableVersions.map(item => {
  const li = node('li');
  li.append(button('v' + item.number, () => {versionNo = item.number; render();}, 'small-button'),
   ' ' + item.summary + ' · ' + item.generator + ' · ' + date.format(new Date(item.created)));
  return li;
 }));
 for (const accepted of [...(review.priorAcceptances ?? [])].reverse()) {
  const name = accepted.narration ? formatLang(accepted.narration.lang) + ' narration' : 'Review';
  dom.versions.append(node('li', name + ' accepted at v' + accepted.version + ' · ' + date.format(new Date(accepted.at))));
 }
 renderClip(review, version, clip);
 renderIssues(review, version, clip, canStart);
}
async function loadBook(id) {
 if (!snapshot) return json('./api/books/' + encodeURIComponent(id));
 return snapshot.books[id] ?? {book:workspace.catalog.find(book => book.id === id), review:{versions:[],issues:[]}};
}
async function openBook(id) {
 const token = ++selectionToken;
 navigate('review');
 const next = await loadBook(id);
 if (token !== selectionToken) return;
 if (bookId !== id) {
  versionNo = clipId = language = undefined;
  dom['issue-form'].reset();
  dom['import-form'].reset();
  dom.compare.open = dom.history.open = false;
  track = 'mix';
 }
 bookId = id;
 detail = next;
 announce(detail.busy?.label ?? '');
 render();
 watch();
}
async function refresh(id = bookId, followHead = false) {
 const token = selectionToken;
 const [newWorkspace, newDetail] = await Promise.all([json('./api/workspace'), loadBook(id)]);
 workspace = newWorkspace;
 if (token !== selectionToken || id !== bookId) return;
 const previous = current().head?.number;
 detail = newDetail;
 const head = current().head?.number;
 if (followHead && head !== previous) versionNo = head;
 render();
}
function watch() {
 clearTimeout(timer);
 if (!detail?.busy || snapshot) return;
 timer = setTimeout(async () => {
  try {
   const old = current().head?.number;
   await refresh(bookId, true);
   const added = current().head?.number !== old;
   if (detail.busy) announce(detail.busy.label + '…');
   else if (added) {
    announce('Revision ready to review. Compare it with the previous version.');
    const fixed = detail.review.issues.find(issue => issue.resolvedIn === current().head.number);
    if (fixed) showFix(fixed);
   }
   else announce('The operation finished. Check the issue for details.');
   watch();
  } catch (error) { announce(error.message); watch(); }
 }, 1300);
}
async function mutate(body) {
 if (running || snapshot || detail.busy) return false;
 const id = bookId;
 const token = selectionToken;
 running = true;
 announce(body.action === 'record' ? 'Recording narration…' : 'Saving review…');
 render();
 try {
  const result = await json(embedded?reviewPath:'./api/books/' + encodeURIComponent(id), {
   method:'POST', headers:{'Content-Type':'application/json','X-Narrivoy-Review':'1'},
   body:JSON.stringify(embedded?{take:detail.take,binding:detail.binding,change:body}:body)
  });
  if (token !== selectionToken) return true;
  if (embedded) {
   selectTake(result);
   window.parent.postMessage({type:'narrivoy-review-changed'},location.origin);
   announce('Review saved.');
   return true;
  }
  if (result.busy) {
   detail = result;
   announce(result.busy.label + '…');
  } else {
   await refresh(id, true);
   if (token !== selectionToken) return true;
   announce({issue:'Issue added. Select Fix with Codex when it is ready.',accept:'Version accepted locally.',
    'reopen-book':'Review reopened.', 'start-review':'Narration locked for this review.',
    'another-review':'Choose the next narration to review.', verify:'Fix marked verified.'}[body.action] ?? 'Review saved.');
  }
  return true;
 } catch (error) { if (token === selectionToken) announce(error.message); return false; }
 finally { running = false; render(); watch(); }
}

dom.audio.addEventListener('loadedmetadata', () => {
 if (pendingSeek !== undefined) dom.audio.currentTime = Math.min(dom.audio.duration, pendingSeek);
 pendingSeek = undefined;
 renderIssueContext();
});
dom.audio.addEventListener('timeupdate', renderIssueContext);
for (const event of ['loadedmetadata','seeked','pause','ended','timeupdate']) {
 dom.audio.addEventListener(event,refreshScenePlayback);
}
for (const event of ['play','seeking']) dom.audio.addEventListener(event,() => {
 scenePreview = undefined;
 refreshScenePlayback();
});
reducedMotion.addEventListener('change',() => {
 if (scenePreview) scenePreview.lastFrame = undefined;
 refreshScenePlayback();
});
document.addEventListener('visibilitychange',refreshScenePlayback);
dom['report-nav'].onclick = () => navigate('report');
dom['review-nav'].onclick = () => navigate('review');
dom.print.onclick = () => window.print();
dom['report-filter'].onchange = renderReport;
dom.search.oninput = renderQueue;
dom['active-queue'].onclick = () => {showAll = false; dom.search.value = ''; renderQueue();};
dom['catalog-queue'].onclick = () => {showAll = true; renderQueue();};
dom.version.onchange = () => {versionNo = Number(dom.version.value); render();};
dom.edition.onchange = () => {if (!detail.review.narration) {language = dom.edition.value; render();}};
dom.section.onchange = () => {clipId = dom.section.value; selectedPicture = undefined; render();};
dom['review-picture'].onchange = () => {selectedPicture = dom['review-picture'].value; render();};
dom.accept.onclick = () => {
 const {review, head} = current();
 if (review.accepted) void mutate({action:'reopen-book'});
 else if (review.narration) void mutate({action:'accept',version:head.number});
 else void mutate({action:'start-review',lang:language});
};
dom['another-review'].onclick = () => void mutate({action:'another-review'});
dom.record.onclick = () => void mutate({action:'record',clipId});
dom.complete.onclick = () => void mutate({action:'complete',complete:!current().head.complete});
dom['issue-form'].onsubmit = async event => {
 event.preventDefault();
 const body = {action:'issue',version:versionNo,clipId,kind:issueArea(),areaSelection:'automatic',
  note:dom['issue-note'].value,atMs:playbackPoint()};
 if (body.kind==='Illustration') {
  if (!selectedPicture) {announce('Select an illustration to report an issue.');return;}
  body.image = selectedPicture;
 }
 if (await mutate(body)) dom['issue-note'].value = '';
};
dom['import-form'].onsubmit = async event => {
 event.preventDefault();
 if (await mutate({action:'import',lang:dom['import-language'].value,label:dom['import-label'].value,text:dom['import-text'].value})) {
  dom['import-label'].value = dom['import-text'].value = '';
 }
};
if (embedded) {
 document.body.classList.add('embedded');
 dom['issue-area-control'].hidden=false;
 dom['issue-area'].onchange=renderIssueContext;
 dom['review-language'].onchange = () => {
  const take=detail.takes.find(item=>item.language===dom['review-language'].value);
  if(take)void openTake(take);
 };
 dom['review-narrator'].onchange = () => void openTake({language:detail.take.language,persona:dom['review-narrator'].value});
 window.addEventListener('message',event=>{
  if(event.source===window.parent&&event.origin===location.origin&&event.data?.type==='narrivoy-review-pause'){
   dom.audio.pause();
  }
 });
 new IntersectionObserver(([entry]) => {
  sceneVisible = entry.intersectionRatio >= .25;
  refreshScenePlayback();
 }, {threshold:.25}).observe(dom['image-wrap']);
 new ResizeObserver(()=>window.parent.postMessage({type:'narrivoy-review-height',height:dom.workspace.scrollHeight},location.origin)).observe(dom.workspace);
 if (!runId) announce('Open a completed run to start its human review.');
 else await openTake();
} else try {
 try { workspace = await json('./api/workspace'); }
 catch {
  snapshot = await json('./snapshot.json'); workspace = snapshot.workspace; dom.snapshot.hidden = false;
 }
 const selected = workspace.catalog.find(book => book.status !== 'Sourced') ?? workspace.catalog[0];
 showAll = selected.status === 'Sourced';
 await openBook(selected.id);
} catch (error) { announce(error.message); }
