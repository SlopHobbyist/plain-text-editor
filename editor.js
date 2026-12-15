/* The editor. A plain <textarea> does the editing, undo included; this file is
   opening and saving, the find row and the bar. Nothing leaves the device. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const text = $('text');
  const mirror = $('mirror');
  const find = $('find');
  const query = $('query');
  const { toast, openDialog } = window.UI;
  const { decode, encode } = window.TextCodec;

  const LARGEST = 20e6;        // bytes; past this a textarea is no way to read a file
  const MOST_TYPED = 200;      // lines a script may type in at once; see put
  const BLOCK = 100;           // lines in each block of the mirror
  const MOST_MARKED = 1000;    // matches drawn at once, which only a very long line gets to
  const EOLS = { lf: '\n', crlf: '\r\n', cr: '\r' };
  const ENCODINGS = { 'utf-8': 'UTF-8', 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE', 'windows-1252': 'Windows-1252' };

  const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
  const count = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  /* ----------------------------------------------------------------- keys */
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
  const keyName = (key) => {
    const letter = key.slice(-1);
    const shift = key.startsWith('shift+');
    return MAC ? `${shift ? '⇧' : ''}⌘${letter}` : `Ctrl+${shift ? 'Shift+' : ''}${letter}`;
  };
  document.querySelectorAll('[data-key]').forEach((button) => {
    button.title = `${button.getAttribute('aria-label')} (${keyName(button.dataset.key)})`;
  });
  document.querySelectorAll('[data-shortcut]').forEach((hint) => { hint.textContent = keyName(hint.dataset.shortcut); });

  /* ------------------------------------------------------------- settings */
  const SETTINGS_KEY = 'text-editor-settings';
  const settings = { wrap: true, mono: true, spelling: false };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY))); } catch (e) {}

  function applySettings() {
    document.body.classList.toggle('is-unwrapped', !settings.wrap);
    document.body.classList.toggle('is-prose', !settings.mono);
    text.spellcheck = settings.spelling;
    text.setAttribute('autocorrect', settings.spelling ? 'on' : 'off');
    text.setAttribute('autocapitalize', settings.spelling ? 'sentences' : 'off');
    document.querySelectorAll('[data-setting]').forEach((item) => item.setAttribute('aria-checked', String(settings[item.dataset.setting])));
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {}
  }

  /* ------------------------------------------------------------- the file */
  /* saved is what the file on the disk holds, as far as this page knows. */
  const blank = () => ({
    name: '', handle: null, modified: 0,
    encoding: 'utf-8', bom: false, eol: '\n',
    saved: { text: '', eol: '\n' }
  });
  let file = blank();
  let edited = false;

  function checkEdited() {
    edited = text.value !== file.saved.text || Boolean(file.name && file.eol !== file.saved.eol);
    paint();
  }

  function paint() {
    const name = file.name || 'Untitled';
    $('title').textContent = name;
    $('title').title = file.name;
    $('state').textContent = edited ? 'Edited' : text.readOnly ? 'Read only' : '';
    $('save').disabled = !edited;
    document.title = file.name || edited ? `${edited ? '• ' : ''}${name}` : 'Text Editor';
    $('read-only').setAttribute('aria-checked', String(text.readOnly));
    document.querySelectorAll('[data-eol]').forEach((item) => {
      const on = EOLS[item.dataset.eol] === file.eol;
      item.setAttribute('aria-checked', String(on));
      if (item.dataset.eol === 'cr') item.hidden = !on && file.saved.eol !== '\r';
    });
  }

  /* Puts a file on the page. Setting the value also empties the undo history,
     so undo never leads back into the file before. */
  function show(next, content) {
    file = next;
    swap = null;
    text.value = content;
    text.setSelectionRange(0, 0);
    text.scrollTop = text.scrollLeft = 0;
    checkEdited();
    paintPlace();
    if (!find.hidden) search();
  }

  function resume() {
    /* Not on a touch screen, where it would bring the keyboard up. */
    if (matchMedia('(pointer: fine)').matches) text.focus({ preventScroll: true });
  }

  /* Resolves with the value of the button pressed, or '' for Escape. */
  function ask(id) {
    const dialog = $(id);
    const name = dialog.querySelector('[data-name]');
    if (name) name.textContent = file.name || 'Untitled';
    dialog.returnValue = '';
    openDialog(dialog);
    return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  }

  /* Whether the text on the page may be replaced. */
  async function mayLeave() {
    if (!edited) return true;
    const answer = await ask('unsaved');
    return answer === 'discard' || (answer === 'save' && save());
  }

  /* ----------------------------------------------------------------- open */
  async function open() {
    if (!window.showOpenFilePicker) { $('file').click(); return; }
    try {
      const [handle] = await window.showOpenFilePicker();
      await load(await handle.getFile(), handle);
    } catch (error) {
      if (error.name !== 'AbortError') toast("Couldn't open that file.", { variant: 'danger' });
    }
  }

  /* Reads first and asks about unsaved changes after, so nobody is asked on
     behalf of a file that then doesn't open. */
  async function load(source, handle = null) {
    if (source.size > LARGEST) { toast(`${source.name} is too big to open here. The limit is ${LARGEST / 1e6} MB.`); return; }
    let content;
    try {
      content = decode(await source.arrayBuffer());
    } catch (e) {
      toast(`Couldn't read ${source.name}.`, { variant: 'danger' });
      return;
    }
    if (!content) { toast(`${source.name} isn't a text file.`); return; }
    if (!await mayLeave()) return;

    const { encoding, bom, eol, mixed } = content;
    show({
      name: source.name, handle, modified: source.lastModified,
      encoding, bom, eol,
      saved: { text: content.text, eol }
    }, content.text);
    resume();
    if (mixed) toast(`This file mixes line endings. Saving makes them all ${nameOf(eol)}.`, { duration: 8000 });
  }
  const nameOf = (eol) => Object.keys(EOLS).find((key) => EOLS[key] === eol).toUpperCase();

  async function startNew() {
    if (!await mayLeave()) return;
    text.readOnly = false;
    show(blank(), '');
    resume();
  }

  /* ----------------------------------------------------------------- save */
  /* Both resolve with whether the text was saved. Where the browser lets a page
     write to a file, it does; anywhere else, saving is a download. */
  let saving = false;
  async function exclusively(work) {
    if (saving) return false;
    saving = true;
    try {
      return await work();
    } catch (error) {
      if (error.name !== 'AbortError') {
        toast(error.name === 'NotAllowedError' ? "Not saved: the browser wasn't allowed to change the file." : "Couldn't save the file. It may have been moved or deleted.", {
          variant: 'danger', duration: 8000, action: 'Save as', onAction: saveAs
        });
      }
      return false;
    } finally {
      saving = false;
    }
  }

  const save = () => exclusively(async () => {
    if (!edited) return true;
    if (!file.name) return saveElsewhere();
    if (!file.handle) return download(file.name);
    const { lastModified } = await file.handle.getFile();
    if (lastModified !== file.modified && await ask('changed') !== 'replace') return false;
    return write(file.handle);
  });
  const saveAs = () => exclusively(saveElsewhere);

  async function saveElsewhere() {
    const suggestedName = file.name || 'Untitled.txt';
    if (window.showSaveFilePicker) return write(await window.showSaveFilePicker({ suggestedName }));
    const field = $('name');
    field.value = suggestedName;
    const answer = ask('naming');
    field.setSelectionRange(0, suggestedName.replace(/\.[^.]*$/, '').length || suggestedName.length);
    if (await answer !== 'save') return false;
    return download(field.value.trim() || suggestedName);
  }

  async function write(handle) {
    const taken = pack();
    const stream = await handle.createWritable();
    try {
      await stream.write(taken.bytes);
      await stream.close();
    } catch (error) {
      stream.abort().catch(() => {});
      throw error;
    }
    const { name, lastModified } = await handle.getFile();
    return settle(taken, { name, handle, modified: lastModified });
  }

  function download(name) {
    const taken = pack();
    const link = document.createElement('a');
    /* Not text/plain, for which some browsers add .txt to the name. */
    link.href = URL.createObjectURL(new Blob([taken.bytes], { type: 'application/octet-stream' }));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    return settle(taken, { name, handle: null, modified: 0 });
  }

  const pack = () => ({ text: text.value, eol: file.eol, ...encode(text.value, file) });

  /* Writing takes a moment, and typing goes on meanwhile. What counts as saved
     is the text that was taken, not what is on the page by now. */
  function settle(taken, where) {
    const converted = taken.encoding !== file.encoding;
    Object.assign(file, where, { encoding: taken.encoding, saved: { text: taken.text, eol: taken.eol } });
    checkEdited();
    toast(converted ? `Saved ${file.name} as UTF-8. Its old encoding has no room for some of the characters.` : `Saved ${file.name}.`,
      converted ? { duration: 8000 } : { duration: 2000 });
    return true;
  }

  /* ---------------------------------------------------- nothing gets lost */
  addEventListener('beforeunload', (event) => { if (edited) event.preventDefault(); });

  /* A phone drops a tab in the background without asking, so unsaved text is
     also kept for as long as the tab is. */
  const DRAFT_KEY = 'text-editor-draft';
  function keepDraft() {
    try {
      if (!edited) { sessionStorage.removeItem(DRAFT_KEY); return; }
      const { name, encoding, bom, eol, saved } = file;
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ file: { name, encoding, bom, eol, saved }, text: text.value }));
    } catch (e) {}   // too long to keep
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) keepDraft(); });
  addEventListener('pagehide', keepDraft);

  function restoreDraft() {
    try {
      const draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY));
      if (!draft) return false;
      show({ ...blank(), ...draft.file }, draft.text);
      return true;
    } catch (e) { return false; }
  }

  /* -------------------------------------------------------------- editing */
  /* The old command is the only way to change a textarea from a script and leave
     its undo history whole, but it takes seconds over a thousand lines and
     minutes over ten thousand. From MOST_TYPED on the value is set instead,
     which ends that history, and swap is the one step kept in its place. */
  let swap = null;   // { before, after, undone }
  function put(from, to, content) {
    text.focus({ preventScroll: true });
    text.setSelectionRange(from, to);
    if (content.split('\n', MOST_TYPED + 1).length <= MOST_TYPED) {
      if (content ? document.execCommand('insertText', false, content) : from === to || document.execCommand('delete')) return;
    }
    const before = text.value;
    const after = before.slice(0, from) + content + before.slice(to);
    setValue(after, from + content.length);
    swap = { before, after, undone: false };
  }
  function setValue(value, caret) {
    const { scrollTop, scrollLeft } = text;
    text.value = value;
    text.setSelectionRange(caret, caret);
    text.scrollTop = scrollTop;
    text.scrollLeft = scrollLeft;
    text.dispatchEvent(new Event('input'));
  }
  /* Whether there was a swap to undo or redo. If not, it is the browser's turn. */
  function swapBack(redo) {
    if (!swap || swap.undone !== redo || text.value !== (redo ? swap.before : swap.after)) return false;
    const { selectionStart } = text;
    const step = swap;
    setValue(redo ? step.after : step.before, selectionStart);
    swap = { ...step, undone: !redo };
    return true;
  }

  /* Tab types a tab, and over several lines it moves them all. */
  function indent(back) {
    const { value, selectionStart: from, selectionEnd: to } = text;
    if (!back && !value.slice(from, to).includes('\n')) { put(from, to, '\t'); return; }
    const top = value.lastIndexOf('\n', from - 1) + 1;
    /* A selection that stops at the start of a line doesn't take that line in. */
    const last = to > from && value[to - 1] === '\n' ? to - 1 : to;
    const bottom = (value.indexOf('\n', last) + 1 || value.length + 1) - 1;
    const lines = value.slice(top, bottom).split('\n');
    const moved = lines.map((line) => (back ? line.replace(/^(\t| {1,4})/, '') : line && '\t' + line));
    const block = moved.join('\n');
    if (block === value.slice(top, bottom)) return;
    put(top, bottom, block);
    const firstShift = moved[0].length - lines[0].length;
    if (from === to) text.setSelectionRange(Math.max(top, from + firstShift), Math.max(top, from + firstShift));
    else text.setSelectionRange(top, top + block.length);
  }

  let leaving = false;   // Escape was the last key, so Tab goes to the next control
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && !leaving && !text.readOnly && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
      event.preventDefault();
      indent(event.shiftKey);
    }
    if (event.key !== 'Shift') leaving = event.key === 'Escape';
  });
  text.addEventListener('blur', () => { leaving = false; });

  text.addEventListener('input', () => {
    if (swap && swap.undone) swap = null;   // typing on after an undo leaves nothing to redo
    checkEdited();
    schedulePlace();
    if (!find.hidden) scheduleSearch();
  });

  function paintPlace() {
    const { selectionStart: from, selectionEnd: to } = text;
    if (from !== to) { $('place').textContent = `${(to - from).toLocaleString()} selected`; return; }
    const before = text.value.slice(0, from);
    let line = 1;
    for (let at = before.indexOf('\n'); at >= 0; at = before.indexOf('\n', at + 1)) line++;
    $('place').textContent = `Line ${line.toLocaleString()}, column ${(from - before.lastIndexOf('\n')).toLocaleString()}`;
  }
  /* However many events there are, once a frame is enough. */
  function oncePerFrame(work) {
    let waiting = false;
    return () => {
      if (waiting) return;
      waiting = true;
      requestAnimationFrame(() => { waiting = false; work(); });
    };
  }
  const schedulePlace = oncePerFrame(paintPlace);
  document.addEventListener('selectionchange', schedulePlace);
  text.addEventListener('select', schedulePlace);

  function paintFacts() {
    let words = 0;
    for (const word = /\S+/g; word.test(text.value);) words++;
    $('facts').textContent = `${count(words, 'word')}, ${count(text.value.length, 'character')}\n${ENCODINGS[file.encoding]}${file.bom && file.encoding === 'utf-8' ? ' with BOM' : ''}`;
  }

  /* ----------------------------------------------------------------- find */
  /* The matches are marked on the mirror: a textarea can't be marked itself,
     and can't say where on the page a letter of it is. */
  let matches = [];      // where each starts and ends
  let at = -1;           // the current one
  let origin = 0;        // where in the text the search set out from
  let matchCase = false;

  /* The mirror is cut into blocks of whole lines, so that what is in view can be
     found without going through all of it. */
  const marks = document.createElement('div');
  let blocks = [];       // { start, node }, start being where in the text it begins
  let mirrored = null;
  function fillMirror() {
    const { value } = text;
    if (value !== mirrored) {
      mirrored = value;
      blocks = [];
      const sheet = document.createDocumentFragment();
      for (let start = 0, end = 0; end >= 0; start = end) {
        for (let line = 0; line < BLOCK && end >= 0; line++) end = value.indexOf('\n', end) + 1 || -1;
        const block = document.createElement('div');
        /* A last line that is empty takes up no room without the \n. */
        const node = document.createTextNode(end < 0 ? value.slice(start) + '\n' : value.slice(start, end));
        block.append(node);
        sheet.append(block);
        blocks.push({ start, node });
      }
      mirror.replaceChildren(marks, sheet);
    }
    followScroll();
  }
  function emptyMirror() {
    mirror.replaceChildren();
    blocks = [];
    mirrored = null;
  }
  function followScroll() {
    mirror.scrollTop = text.scrollTop;
    mirror.scrollLeft = text.scrollLeft;
  }
  text.addEventListener('scroll', () => {
    if (find.hidden) return;
    followScroll();
    scheduleMarks();
  }, { passive: true });

  /* The first place in a sorted list that the test holds for. */
  function firstWhere(items, test) {
    let low = 0;
    let high = items.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(items[middle])) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  const pattern = () => new RegExp(query.value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), matchCase ? 'gu' : 'giu');

  function search({ move = false } = {}) {
    fillMirror();
    matches = [];
    if (query.value) {
      for (const found of text.value.matchAll(pattern())) matches.push([found.index, found.index + found[0].length]);
    }
    at = matches.findIndex(([from]) => from >= origin);
    if (at < 0 && matches.length) at = 0;
    paintMatches();
    if (move) reveal();
  }
  /* Going through a long text again for every letter typed would hold up the
     typing, so there it waits for a pause. */
  let searchTimer = 0;
  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (!find.hidden) search(); }, text.value.length > 2e5 ? 400 : 0);
  }

  /* A match never runs over the end of a line, so it is always in one block. */
  function rangeOf([from, to]) {
    const { start, node } = blocks[firstWhere(blocks, (block) => block.start > from) - 1];
    const range = document.createRange();
    range.setStart(node, from - start);
    range.setEnd(node, to - start);
    return range;
  }
  function paintMatches() {
    const none = !matches.length;
    $('tally').textContent = !query.value ? '' : none ? 'No matches' : `${(at + 1).toLocaleString()} of ${matches.length.toLocaleString()}`;
    $('find-previous').disabled = $('find-next').disabled = none;
    $('replace').disabled = $('replace-all').disabled = none || text.readOnly;
    paintMarks();
  }

  /* Only what is in view is marked, with a box behind each match. Not with the
     browser's own highlights: in Safari every one of those costs a walk through
     the whole text. */
  function paintMarks() {
    if (find.hidden || mirrored !== text.value) return;
    const top = mirror.scrollTop;
    const bottom = top + mirror.clientHeight;
    const first = firstWhere(blocks, ({ node: { parentNode: box } }) => box.offsetTop + box.offsetHeight > top);
    const last = firstWhere(blocks, ({ node }) => node.parentNode.offsetTop >= bottom);
    const from = first < blocks.length ? blocks[first].start : Infinity;
    const to = last < blocks.length ? blocks[last].start : Infinity;
    let low = firstWhere(matches, (match) => match[0] >= from);
    const high = firstWhere(matches, (match) => match[0] >= to);
    if (high - low > MOST_MARKED) low = clamp(at - MOST_MARKED / 2, low, high - MOST_MARKED);

    const origin = mirror.getBoundingClientRect();
    const boxes = [];
    matches.slice(low, Math.min(high, low + MOST_MARKED)).forEach((match) => {
      /* More than one where the match is wrapped. */
      for (const rect of rangeOf(match).getClientRects()) {
        const box = document.createElement('div');
        box.className = match === matches[at] ? 'mark is-current' : 'mark';
        box.style.cssText = `left:${rect.left - origin.left + mirror.scrollLeft}px;top:${rect.top - origin.top + top}px;width:${rect.width}px;height:${rect.height}px`;
        boxes.push(box);
      }
    });
    marks.replaceChildren(...boxes);
  }
  const scheduleMarks = oncePerFrame(paintMarks);
  new ResizeObserver(scheduleMarks).observe(mirror);
  if (document.fonts) document.fonts.addEventListener('loadingdone', scheduleMarks);

  /* Scrolls only if the current match is out of sight. */
  function reveal() {
    if (at < 0) return;
    const match = rangeOf(matches[at]).getBoundingClientRect();
    const box = text.getBoundingClientRect();
    const edge = 24;
    if (match.top < box.top + edge || match.bottom > box.bottom - edge) text.scrollTop += match.top - box.top - box.height / 3;
    if (match.left < box.left + edge || match.right > box.right - edge) text.scrollLeft += match.left - box.left - box.width / 3;
    followScroll();
  }

  function step(by) {
    if (!matches.length) return;
    at = (at + by + matches.length) % matches.length;
    origin = matches[at][0];
    paintMatches();
    reveal();
  }

  function openFind() {
    const { value, selectionStart: from, selectionEnd: to } = text;
    const chosen = value.slice(from, to);
    if (chosen && chosen.length < 200 && !chosen.includes('\n') && !find.contains(document.activeElement)) query.value = chosen;
    if (find.hidden) {
      find.hidden = false;
      $('find-toggle').setAttribute('aria-expanded', 'true');
    }
    origin = from;
    query.focus();
    query.select();
    search({ move: true });
  }
  function closeFind() {
    if (find.hidden) return;
    const match = matches[at];
    find.hidden = true;
    $('find-toggle').setAttribute('aria-expanded', 'false');
    matches = [];
    at = -1;
    emptyMirror();
    /* The match that was found is left selected, ready to type over. */
    if (match) text.setSelectionRange(...match);
    resume();
  }

  function replaceOne() {
    if (text.readOnly || !matches.length) return;
    const [from, to] = matches[at];
    const back = document.activeElement;
    put(from, to, $('replacement').value);
    origin = from + $('replacement').value.length;
    back.focus({ preventScroll: true });
    search({ move: true });
  }
  function replaceAll() {
    if (text.readOnly || !matches.length) return;
    const total = matches.length;
    const back = document.activeElement;
    const { scrollTop, value: before } = text;
    /* In one go, so that one undo takes it back. */
    const from = matches[0][0];
    const to = matches[total - 1][1];
    put(from, to, text.value.slice(from, to).replace(pattern(), () => $('replacement').value));
    text.scrollTop = scrollTop;
    back.focus({ preventScroll: true });
    search();
    const after = text.value;
    toast(`Replaced ${count(total, 'match', 'matches')}.`, {
      action: 'Undo',
      onAction: () => {
        if (text.value !== after) return;   // something else has been typed since
        text.focus({ preventScroll: true });
        if (swapBack(false)) return;
        /* Safari's undo goes on into what was typed just before, the find row
           included, so everything is put where it belongs. */
        const fields = [query, $('replacement')].map((field) => [field, field.value]);
        document.execCommand('undo');
        fields.forEach(([field, value]) => { if (field.value !== value) field.value = value; });
        if (text.value !== before) setValue(before, text.selectionStart);
      }
    });
  }

  query.addEventListener('input', () => search({ move: true }));
  $('match-case').addEventListener('click', () => {
    matchCase = !matchCase;
    $('match-case').setAttribute('aria-pressed', String(matchCase));
    $('match-case').classList.toggle('is-active', matchCase);
    $('match-case').classList.toggle('button-tonal', matchCase);
    search({ move: true });
  });
  $('find-previous').addEventListener('click', () => step(-1));
  $('find-next').addEventListener('click', () => step(1));
  $('replace').addEventListener('click', replaceOne);
  $('replace-all').addEventListener('click', replaceAll);
  $('find-close').addEventListener('click', closeFind);
  query.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
  });
  $('replacement').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); replaceOne(); }
  });

  addEventListener('beforeprint', fillMirror);
  addEventListener('afterprint', () => { if (find.hidden) emptyMirror(); });

  /* ------------------------------------------------------------- controls */
  /* A press on the foot doesn't take the caret out of the text. */
  document.querySelector('.foot').addEventListener('mousedown', (event) => {
    if (!event.target.closest('input, p, h2')) event.preventDefault();
  });
  $('open').addEventListener('click', open);
  $('save').addEventListener('click', save);
  $('save-as').addEventListener('click', saveAs);
  $('new').addEventListener('click', startNew);
  $('find-toggle').addEventListener('click', () => (find.hidden ? openFind() : closeFind()));
  $('more').addEventListener('click', paintFacts);
  $('read-only').addEventListener('click', () => {
    text.readOnly = !text.readOnly;
    paint();
    if (!find.hidden) paintMatches();
    resume();
  });
  document.querySelectorAll('[data-setting]').forEach((item) => item.addEventListener('click', () => {
    settings[item.dataset.setting] = !settings[item.dataset.setting];
    applySettings();
    scheduleMarks();   // the text has moved
    resume();
  }));
  document.querySelectorAll('[data-eol]').forEach((item) => item.addEventListener('click', () => {
    file.eol = EOLS[item.dataset.eol];
    checkEdited();
    resume();
  }));

  /* The kit opens and closes the menu. The arrow keys inside it are done here. */
  $('more-menu').addEventListener('keydown', (event) => {
    const choices = [...$('more-menu').querySelectorAll('.menu-item:not([hidden])')];
    const here = choices.indexOf(document.activeElement);
    const to = { ArrowDown: here + 1, ArrowUp: here - 1 + choices.length, Home: 0, End: choices.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    choices[to % choices.length].focus();
  });

  const SHORTCUTS = { o: open, s: save, 'shift+s': saveAs, f: openFind };
  document.addEventListener('keydown', (event) => {
    const asking = document.querySelector('dialog[open]');
    if (event.key === 'Escape' && !asking && !event.isComposing && $('more-menu').dataset.open !== 'true') closeFind();
    if (event.altKey || !(MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    const key = (event.shiftKey ? 'shift+' : '') + event.key.toLowerCase();
    if (!find.hidden && !asking && /^(shift\+)?g$/.test(key)) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.target === text && !asking && /^(z|shift\+z|y)$/.test(key) && swapBack(key !== 'z')) { event.preventDefault(); return; }
    if (!SHORTCUTS[key]) return;
    event.preventDefault();
    if (!asking && !event.repeat) SHORTCUTS[key]();
  }, true);   // before the kit, which closes its menu on the same Escape

  /* ---------------------------------------------------------------- files */
  $('file').addEventListener('change', () => {
    const [chosen] = $('file').files;
    $('file').value = '';   // so the same file can be chosen again
    if (chosen) load(chosen);
  });

  const carriesFiles = (event) => event.dataTransfer && event.dataTransfer.types.includes('Files');
  addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    const asking = document.querySelector('dialog[open]');
    event.dataTransfer.dropEffect = asking ? 'none' : 'copy';
    document.body.classList.toggle('is-dropping', !asking);
  });
  addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) document.body.classList.remove('is-dropping');
  });
  addEventListener('drop', async (event) => {
    document.body.classList.remove('is-dropping');
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (document.querySelector('dialog[open]')) return;
    /* Everything has to be taken out of the event before the first await. */
    const dropped = [...event.dataTransfer.items].filter((item) => item.kind === 'file');
    if (!dropped.length) return;
    const [item] = dropped;
    const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
    const source = item.getAsFile();
    /* With a handle, saving goes to the file itself. */
    const handle = item.getAsFileSystemHandle ? item.getAsFileSystemHandle().catch(() => null) : null;
    if (!source || (entry && entry.isDirectory)) { toast('That is a folder. Drop a text file instead.'); return; }
    if (dropped.length > 1) toast(`One file at a time: opening ${source.name}.`);
    await load(source, await handle);
  });

  /* ---------------------------------------------------------------- start */
  /* Safari slides its keyboard over the page and leaves the page its size, so
     the foot would be under it. */
  const pane = window.visualViewport;
  if (pane) {
    const fit = () => {
      const covered = pane.scale === 1 && window.innerHeight - pane.height > 1;
      $('app').style.height = covered ? `${pane.height}px` : '';
      $('app').style.top = covered ? `${pane.offsetTop}px` : '';
    };
    pane.addEventListener('resize', fit);
    pane.addEventListener('scroll', fit);
  }

  applySettings();
  if (!restoreDraft()) show(file, '');
  resume();
})();
