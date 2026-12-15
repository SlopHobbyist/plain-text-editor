/* The editor. A plain <textarea> does the editing, undo included; this file is
   opening and saving, the line numbers, the carets past the first, the find
   row and the bar. Nothing leaves the device. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const text = $('text');
  const mirror = $('mirror');
  const gutter = $('gutter');
  const find = $('find');
  const query = $('query');
  const { toast, openDialog } = window.UI;
  const { decode, encode } = window.TextCodec;

  const LARGEST = 20e6;        // bytes; past this a textarea is no way to read a file
  const MOST_TYPED = 200;      // lines a script may type in at once; see put
  const MOST_WORK = 1e7;       // carets times characters; past this a script types too slowly; see change
  const MOST_STEPS = 200;      // undo steps kept here, fewer in a long text; see remember
  const MOST_CARETS = 10000;
  const BLOCK = 100;           // lines in each block of the mirror
  const MOST_MARKED = 1000;    // matches or carets drawn at once, which only a very long line gets to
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
  const settings = { numbers: true, wrap: true, wide: false, mono: true, spelling: false };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY))); } catch (e) {}

  function applySettings() {
    document.body.classList.toggle('has-numbers', settings.numbers);
    document.body.classList.toggle('is-unwrapped', !settings.wrap);
    document.body.classList.toggle('is-wide', settings.wide);
    document.body.classList.toggle('is-prose', !settings.mono);
    text.spellcheck = settings.spelling;
    text.setAttribute('autocorrect', settings.spelling ? 'on' : 'off');
    text.setAttribute('autocapitalize', settings.spelling ? 'sentences' : 'off');
    document.querySelectorAll('[data-setting]').forEach((item) => item.setAttribute('aria-checked', String(settings[item.dataset.setting])));
    document.querySelector('[data-setting="wide"]').disabled = !settings.wrap;   // unwrapped, the text always has the full width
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
    steps = [];
    dropCarets();
    text.value = content;
    text.setSelectionRange(0, 0);
    text.scrollTop = text.scrollLeft = 0;
    checkEdited();
    paintPlace();
    schedulePaint();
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
     which ends that history, and the step kept here takes its place. */
  function put(from, to, content) {
    if (carets) dropCarets();
    text.focus({ preventScroll: true });
    text.setSelectionRange(from, to);
    if (content.split('\n', MOST_TYPED + 1).length <= MOST_TYPED) {
      if (type(content)) return;
    }
    const before = text.value;
    const after = before.slice(0, from) + content + before.slice(to);
    setValue(after, from + content.length);
    remember({ before, after, commands: 0 });
  }
  /* Over the selection. Returns whether the browser did it. */
  const type = (content) => (content ? document.execCommand('insertText', false, content)
    : text.selectionStart === text.selectionEnd || document.execCommand('delete'));
  function setValue(value, caret) {
    const { scrollTop, scrollLeft } = text;
    text.value = value;
    text.setSelectionRange(caret, caret);
    text.scrollTop = scrollTop;
    text.scrollLeft = scrollLeft;
    steps.forEach((step) => { step.commands = 0; });
    text.dispatchEvent(new Event('input'));
  }

  /* The undo steps the browser doesn't have, or has in pieces: each is
     { before, after, commands, undone }, and has carets if there were several.
     commands is how many of the browser's own steps it is made of, or 0 if the
     browser knows nothing of it. A step only counts while the text is exactly as
     it left it. In between, it is the browser's turn. */
  let steps = [];
  let busy = false;   // a script is at work on the text, and calls textChanged when it is done
  function remember(step) {
    steps = steps.filter(({ undone }) => !undone);
    const last = steps.at(-1);
    if (last && last.after === step.before) step.before = last.after;   // one copy in memory, not two
    steps.push({ ...step, undone: false });
    steps = steps.slice(-clamp(Math.floor(5e7 / step.after.length), 1, MOST_STEPS));
  }
  function stepFor(redo) {
    if (text.readOnly) return null;
    const step = redo ? steps.find(({ undone }) => undone) : steps.filter(({ undone }) => !undone).at(-1);
    return step && text.value === (redo ? step.before : step.after) ? step : null;
  }
  /* Whether there was a step to undo or redo. */
  function stepBack(redo) {
    const step = stepFor(redo);
    if (!step) return false;
    const { selectionStart, scrollTop, scrollLeft } = text;
    const target = redo ? step.after : step.before;
    busy = true;
    if (step.commands) {
      /* A few more than its own, for anything typed and deleted again since. */
      for (let n = 1; n <= step.commands + 20 && document.execCommand(redo ? 'redo' : 'undo'); n++) {
        if (n >= step.commands && text.value === target) break;
      }
      text.scrollTop = scrollTop;
      text.scrollLeft = scrollLeft;
    }
    if (text.value !== target) setValue(target, selectionStart);
    step.undone = !redo;
    busy = false;
    const then = redo ? step.caretsAfter : step.caretsBefore;
    if (then) setCarets(then.list, then.lead);
    else dropCarets();
    textChanged();
    if (then) reveal();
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
    if (moveCarets(event)) { event.preventDefault(); return; }
    if (event.key === 'Tab' && !leaving && !text.readOnly && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
      event.preventDefault();
      if (carets) indentAll(event.shiftKey);
      else indent(event.shiftKey);
    }
    if (event.key !== 'Shift') leaving = event.key === 'Escape';
  });
  text.addEventListener('blur', () => { leaving = false; });

  function textChanged() {
    checkEdited();
    schedulePlace();
    schedulePaint();
    if (!find.hidden) scheduleSearch();
  }
  text.addEventListener('input', (event) => {
    if (busy) return;
    /* Typing on after an undo leaves nothing to redo. */
    if (!/^history/.test(event.inputType)) steps = steps.filter(({ undone }) => !undone);
    if (composing) followComposition();
    else if (carets) dropCarets();
    textChanged();
  });

  function paintPlace() {
    if (carets) {
      const chosen = carets.reduce((sum, caret) => sum + endOf(caret) - startOf(caret), 0);
      $('place').textContent = chosen ? `${chosen.toLocaleString()} selected in ${count(carets.length, 'place')}` : count(carets.length, 'caret');
      return;
    }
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

  /* --------------------------------------------------------------- mirror */
  /* A textarea can't be drawn on, and can't say where on the page a letter of it
     is. The mirror can: it holds the same text in the same place. It is cut into
     blocks of whole lines, so that what is in view can be found, and an edit
     copied over, without going through all of it. */
  const marks = document.createElement('div');
  const cursors = document.createElement('div');
  const sheet = document.createElement('div');
  mirror.append(marks, cursors, sheet);
  let blocks = [];       // { start, line, lines, node }, start and line being where in the text it begins
  let mirrored = '';     // the text the blocks were made from
  const boxOf = (block) => block.node.parentNode;

  function fillMirror() {
    const { value } = text;
    if (!blocks.length || value !== mirrored) {
      /* The blocks before first and from next on are still right. */
      const shift = value.length - mirrored.length;
      const same = (index, by) => {
        const { start } = blocks[index];
        const end = index + 1 < blocks.length ? blocks[index + 1].start : mirrored.length;
        return mirrored.slice(start, end) === value.slice(start + by, end + by);
      };
      let first = 0;
      let next = blocks.length;
      while (first < blocks.length - 1 && same(first, 0)) first++;
      const from = blocks.length ? blocks[first].start : 0;
      while (next > first) {
        const start = blocks[next - 1].start + shift;
        if (start < from || (start > 0 && value[start - 1] !== '\n') || !same(next - 1, shift)) break;
        next--;
      }
      const atEnd = next === blocks.length;
      const to = atEnd ? value.length : blocks[next].start + shift;
      const made = cutBlocks(value, from, to, atEnd);
      const fresh = document.createDocumentFragment();
      made.forEach((block) => fresh.append(boxOf(block)));
      const after = atEnd ? null : boxOf(blocks[next]);
      blocks.slice(first, next).forEach((block) => boxOf(block).remove());
      sheet.insertBefore(fresh, after);
      for (let index = next; index < blocks.length; index++) blocks[index].start += shift;
      blocks = [...blocks.slice(0, first), ...made, ...blocks.slice(next)];
      for (let index = 0, line = 1; index < blocks.length; line += blocks[index++].lines) blocks[index].line = line;
      mirrored = value;
    }
    followScroll();
  }
  function cutBlocks(value, from, to, atEnd) {
    const made = [];
    const ends = linesIn(value, from, to).map(([, end]) => end);
    /* Past the last \n there is one more line, which may be empty. */
    if (atEnd && (to === from || value[to - 1] === '\n')) ends.push(to);
    const most = ends.length > 2 * BLOCK ? BLOCK : 2 * BLOCK;   // a block may grow before it is cut again
    for (let index = 0, start = from; index < ends.length; index += most) {
      const lines = Math.min(most, ends.length - index);
      const end = ends[index + lines - 1];
      const last = atEnd && index + lines === ends.length;
      const box = document.createElement('div');
      /* A last line that is empty takes up no room without the \n. */
      const node = document.createTextNode(value.slice(start, end) + (last ? '\n' : ''));
      box.append(node);
      made.push({ start, line: 0, lines, node });
      start = end;
    }
    return made;
  }
  /* Where each line starts and ends, its \n included. */
  function linesIn(value, from, to) {
    const lines = [];
    for (let start = from; start < to;) {
      const end = Math.min(value.indexOf('\n', start) + 1 || to, to);
      lines.push([start, end]);
      start = end;
    }
    return lines;
  }
  function emptyMirror() {
    [marks, cursors, sheet].forEach((layer) => layer.replaceChildren());
    blocks = [];
    mirrored = '';
  }
  function followScroll() {
    mirror.scrollTop = text.scrollTop;
    mirror.scrollLeft = text.scrollLeft;
  }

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
  const blockAt = (place) => blocks[firstWhere(blocks, (block) => block.start > place) - 1];
  function blocksInView() {
    const top = mirror.scrollTop;
    const bottom = top + mirror.clientHeight;
    return blocks.slice(
      firstWhere(blocks, (block) => boxOf(block).offsetTop + boxOf(block).offsetHeight > top),
      firstWhere(blocks, (block) => boxOf(block).offsetTop >= bottom)
    );
  }

  /* From and to have to be in one block, as anything within a line is. */
  function rangeOf([from, to]) {
    const { start, node } = blockAt(from);
    const range = document.createRange();
    range.setStart(node, from - start);
    range.setEnd(node, to - start);
    return range;
  }
  /* The box of the letter after a place, on the screen. Its left is where the
     caret goes. */
  const boxAt = (place) => rangeOf([place, place + 1]).getBoundingClientRect();

  const rowHeight = () => parseFloat(getComputedStyle(text).lineHeight);
  /* The place in the text nearest to a point on the screen. */
  function placeAt(x, y) {
    const block = blocks[Math.min(firstWhere(blocks, (one) => boxOf(one).getBoundingClientRect().bottom > y), blocks.length - 1)];
    const { start, node } = block;
    const { data } = node;
    const height = rowHeight();
    const letter = document.createRange();
    const rowOf = (index) => {
      letter.setStart(node, index);
      letter.setEnd(node, index + 1);
      const box = letter.getBoundingClientRect();
      const top = box.top - (height - box.height) / 2;
      return { box, top, bottom: top + height };
    };
    let low = 0;
    let high = data.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      const { box, top, bottom } = rowOf(middle);
      if (top > y || (bottom > y && (data[middle] === '\n' || box.left + box.width / 2 > x))) high = middle;
      else low = middle + 1;
    }
    /* Past the end of a wrapped row is its last letter, not the next row. */
    if (low && data[low - 1] !== '\n' && rowOf(low).top > y) low--;
    if (low && /[\uDC00-\uDFFF]/.test(data[low]) && /[\uD800-\uDBFF]/.test(data[low - 1])) low--;
    return Math.min(start + low, mirrored.length);
  }

  /* Scrolls no further than it takes to have a place in sight. */
  function bringIntoView(place) {
    fillMirror();
    const letter = boxAt(place);
    const box = text.getBoundingClientRect();
    const edge = 24;
    const past = (from, to, low, high) => (from < low + edge ? from - low - edge : Math.max(0, to - high + edge));
    text.scrollTop += past(letter.top, letter.bottom, box.top, box.bottom);
    if (!settings.wrap) text.scrollLeft += past(letter.left, letter.left, box.left, box.right);
    followScroll();
  }

  /* Everything that is drawn over or beside the text. */
  function paintOver() {
    if (find.hidden && !carets && !settings.numbers) {
      if (blocks.length) emptyMirror();
      return;
    }
    fillMirror();
    paintNumbers();
    paintMarks();
    paintCarets();
  }
  const schedulePaint = oncePerFrame(paintOver);
  text.addEventListener('scroll', () => {
    followScroll();
    schedulePaint();
  }, { passive: true });
  new ResizeObserver(schedulePaint).observe(mirror);
  if (document.fonts) document.fonts.addEventListener('loadingdone', schedulePaint);

  function place(className, rect) {
    const origin = mirror.getBoundingClientRect();
    const box = document.createElement('div');
    box.className = className;
    box.style.cssText = `left:${rect.left - origin.left + mirror.scrollLeft}px;top:${rect.top - origin.top + mirror.scrollTop}px;width:${rect.width}px;height:${rect.height}px`;
    return box;
  }

  /* --------------------------------------------------------- line numbers */
  function paintNumbers() {
    if (!settings.numbers) return;
    const last = blocks.at(-1);
    const digits = String(Math.max(2, String(last.line + last.lines - 1).length));
    const page = gutter.parentNode;
    if (page.style.getPropertyValue('--digits') !== digits) page.style.setProperty('--digits', digits);

    const { top, height } = gutter.getBoundingClientRect();
    const numbers = [];
    for (const block of blocksInView()) {
      const end = block.start + block.node.length;
      const starts = linesIn(block.node.data, 0, block.node.length).map(([start]) => block.start + start);
      const first = Math.max(0, firstWhere(starts, (start) => start >= end || boxAt(start).top > top) - 1);
      for (let index = first; index < starts.length; index++) {
        const box = boxAt(starts[index]);
        if (box.top > top + height) break;
        const number = document.createElement('div');
        number.textContent = block.line + index;
        number.style.cssText = `top:${box.top - top}px;line-height:${box.height}px`;
        numbers.push(number);
      }
    }
    gutter.replaceChildren(...numbers);
  }

  const lineStart = (place) => mirrored.lastIndexOf('\n', place - 1) + 1;
  const lineEnd = (place) => mirrored.indexOf('\n', place) + 1 || mirrored.length;   // its \n included

  /* A press on a number selects the line, a drag selects more of them, and Shift
     goes on from the selection there is. */
  gutter.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    fillMirror();
    const { anchor } = carets ? lead : ownCaret();
    dropCarets();
    text.focus({ preventScroll: true });
    const from = event.shiftKey ? anchor : placeAt(-Infinity, event.clientY);
    followMouse(event, (x, y) => {
      const to = placeAt(-Infinity, y);
      text.setSelectionRange(lineStart(Math.min(from, to)), lineEnd(Math.max(from, to)), to < from ? 'backward' : 'forward');
    });
  });
  gutter.addEventListener('wheel', (event) => {
    if (event.ctrlKey) return;
    const unit = event.deltaMode ? rowHeight() : 1;
    text.scrollTop += event.deltaY * unit;
    text.scrollLeft += event.deltaX * unit;
  }, { passive: true });

  /* Calls work with where the mouse is until the button is let go, and scrolls
     while it is held outside the text. */
  function followMouse({ clientX: x, clientY: y }, work, { sideways = false } = {}) {
    let frame = 0;
    const move = (event) => {
      if (!(event.buttons & 1)) { stop(); return; }
      ({ clientX: x, clientY: y } = event);
      work(x, y);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', stop);
      removeEventListener('blur', stop);
    };
    const pull = () => {
      frame = requestAnimationFrame(pull);
      const box = text.getBoundingClientRect();
      const past = (at, low, high) => (Math.min(0, at - low) + Math.max(0, at - high)) / 2;
      const down = past(y, box.top, box.bottom);
      const right = sideways ? past(x, box.left, box.right) : 0;
      if (!down && !right) return;
      text.scrollTop += down;
      text.scrollLeft += right;
      followScroll();
      work(x, y);
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', stop);
    addEventListener('blur', stop);
    frame = requestAnimationFrame(pull);
    work(x, y);
  }

  /* --------------------------------------------------------------- carets */
  /* A textarea has one caret. When there are more, the textarea's own is the one
     made last, the lead, and what it would do is done here to all of them. As
     soon as it goes anywhere by itself, by a click or a key that isn't handled
     here, the others are dropped. */
  let carets = null;       // null, or two or more { anchor, head, x }, in the order of the text
  let lead = null;
  let composing = null;    // { carets, lead, length } as an accent or another script is being put together
  let box = null;          // { carets, x, y }, the corner the last block of carets was drawn from
  const startOf = ({ anchor, head }) => Math.min(anchor, head);
  const endOf = ({ anchor, head }) => Math.max(anchor, head);
  const isEmpty = ({ anchor, head }) => anchor === head;
  const caretAt = (head, anchor = head, x = undefined) => ({ anchor, head, x });

  function ownCaret() {
    const { selectionStart: from, selectionEnd: to } = text;
    return text.selectionDirection === 'backward' ? caretAt(from, to) : caretAt(to, from);
  }
  function currentCarets() {
    fillMirror();
    return carets || [ownCaret()];
  }
  function dropCarets() {
    carets = lead = composing = box = null;
    document.body.classList.remove('is-multi');
    schedulePlace();
    schedulePaint();
  }
  /* Carets that have run into each other become one. */
  function setCarets(list, first = list.at(-1)) {
    if (list.length > MOST_CARETS) {
      toast(`Only the first ${MOST_CARETS.toLocaleString()} carets were placed.`);
      list = list.slice(0, MOST_CARETS);
      if (!list.includes(first)) first = list.at(-1);
    }
    const joined = [];
    for (const caret of [...list].sort((a, b) => startOf(a) - startOf(b) || endOf(a) - endOf(b))) {
      const last = joined.at(-1);
      if (!last || startOf(caret) > endOf(last) || (startOf(caret) === endOf(last) && !isEmpty(caret) && !isEmpty(last))) {
        joined.push(caret);
        continue;
      }
      const whole = [startOf(last), Math.max(endOf(last), endOf(caret))];
      const { anchor, head } = isEmpty(last) ? caret : last;
      const both = head < anchor ? caretAt(...whole) : caretAt(whole[1], whole[0]);
      if (first === last || first === caret) first = both;
      joined[joined.length - 1] = both;
    }
    text.focus({ preventScroll: true });
    text.setSelectionRange(startOf(first), endOf(first), first.head < first.anchor ? 'backward' : 'forward');
    if (joined.length < 2) { dropCarets(); return; }
    carets = joined;
    lead = first;
    document.body.classList.add('is-multi');
    schedulePlace();
    schedulePaint();
  }
  const eachCaret = (work) => {
    const list = carets.map(work);
    setCarets(list, list[carets.indexOf(lead)]);
  };
  const reveal = () => bringIntoView((lead || ownCaret()).head);

  document.addEventListener('selectionchange', () => {
    if (carets && !busy && !composing && (text.selectionStart !== startOf(lead) || text.selectionEnd !== endOf(lead))) dropCarets();
  });

  function paintCarets() {
    const boxes = [];
    for (const block of carets ? blocksInView() : []) {
      const end = block.start + block.node.length;
      for (let index = firstWhere(carets, (caret) => endOf(caret) >= block.start); index < carets.length && startOf(carets[index]) < end; index++) {
        if (boxes.length > MOST_MARKED) break;
        const caret = carets[index];
        const from = Math.max(startOf(caret), block.start);
        const to = Math.min(endOf(caret), end);
        if (caret !== lead && from < to) {
          for (const rect of rangeOf([from, to]).getClientRects()) boxes.push(place('chosen', rect));
        }
        if (caret.head >= block.start && caret.head < end) {
          const { left, top, height } = boxAt(caret.head);
          boxes.push(place('caret', { left: Math.round(left), top, width: 1, height }));   // between two pixels it would be a blur
        }
      }
    }
    cursors.replaceChildren(...boxes);
  }

  /* --- Where they go --- */
  const letters = window.Intl && Intl.Segmenter && new Intl.Segmenter();
  /* To the next place between two letters, going by what looks like one. */
  function letterFrom(from, by) {
    const near = by < 0 ? mirrored.slice(Math.max(0, from - 64), from) : mirrored.slice(from, from + 64);
    if (!near) return from;
    const parts = letters ? [...letters.segment(near)].map(({ segment }) => segment) : [...near];
    return from + by * parts.at(by < 0 ? -1 : 0).length;
  }
  const kindOf = (letter) => (/\s/.test(letter) ? 'space' : /[\p{L}\p{M}\p{N}_]/u.test(letter) ? 'word' : 'sign');
  function wordFrom(from, by) {
    const next = (here) => mirrored[by < 0 ? here - 1 : here];
    const stops = (here) => next(here) === undefined || next(here) === '\n';
    let here = from;
    if (next(here) === '\n') return here + by;
    while (!stops(here) && kindOf(next(here)) === 'space') here += by;
    for (const kind = stops(here) ? '' : kindOf(next(here)); !stops(here) && kindOf(next(here)) === kind;) here += by;
    return here;
  }
  function wordAround(place) {
    const inWord = (here) => here >= 0 && here < mirrored.length && kindOf(mirrored[here]) === 'word';
    let from = place;
    let to = place;
    while (inWord(from - 1)) from--;
    while (inWord(to)) to++;
    return caretAt(to, from);
  }
  const middleOf = ({ top, height }) => top + height / 2;
  const rowEdge = (from, by) => placeAt(by * Infinity, middleOf(boxAt(from)));
  /* Up or down a row as it is on the screen, or null if there is none. */
  function rowFrom({ head, x }, by) {
    const here = boxAt(head);
    const goal = x === undefined ? here.left : x;
    const to = placeAt(goal, middleOf(here) + by * rowHeight());
    return Math.abs(boxAt(to).top - here.top) < 1 ? null : caretAt(to, to, goal);
  }

  /* The keys that move carets. Returns whether it was one. */
  function moveCarets(event) {
    if (event.isComposing) return false;
    const { key, shiftKey, altKey } = event;
    const command = MAC ? event.metaKey : event.ctrlKey;
    const other = MAC ? event.ctrlKey : event.metaKey;
    if (other || (key !== 'Home' && key !== 'End' && !key.startsWith('Arrow'))) return false;
    const by = key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Home' ? -1 : 1;
    const upright = key === 'ArrowUp' || key === 'ArrowDown';

    if (upright && command && altKey && !shiftKey) {
      const list = currentCarets();
      const more = rowFrom(by < 0 ? list[0] : list.at(-1), by);
      if (more) { setCarets([...list, more]); reveal(); }
      return true;
    }
    if (!carets) return false;

    fillMirror();
    let go;
    if (upright) {
      if (command || altKey) return false;
      go = (caret) => rowFrom(caret, by) || caretAt(by < 0 ? 0 : mirrored.length);
    } else {
      const toEdge = key === 'Home' || key === 'End' || (MAC && command);
      if (toEdge ? altKey || (!MAC && command) : MAC ? command : altKey) return false;
      const byWord = MAC ? altKey : command;
      go = (caret) => {
        if (toEdge) return caretAt(rowEdge(caret.head, by));
        if (byWord) return caretAt(wordFrom(caret.head, by));
        if (!shiftKey && !isEmpty(caret)) return caretAt(by < 0 ? startOf(caret) : endOf(caret));
        return caretAt(letterFrom(caret.head, by));
      };
    }
    eachCaret((caret) => {
      const { head, x } = go(caret);
      return caretAt(head, shiftKey ? caret.anchor : head, x);
    });
    reveal();
    return true;
  }

  /* --- What they type --- */
  /* Makes all the edits as one step. Each is [from, to, content], in order and
     clear of each other; list and first are the carets after it. */
  function change(edits, list, first, { typed = false } = {}) {
    if (text.readOnly) return;
    const before = text.value;
    edits = edits.filter(([from, to, content]) => before.slice(from, to) !== content);
    if (!edits.length) { setCarets(list, first); return; }
    const caretsBefore = { list: carets, lead };
    const { scrollTop, scrollLeft } = text;
    const pieces = [];
    let done = 0;
    for (const [from, to, content] of edits) { pieces.push(before.slice(done, from), content); done = to; }
    const after = pieces.join('') + before.slice(done);

    busy = true;
    /* By the browser where that is quick enough, so its undo history lives on;
       see put. Setting the value is no quicker than a few commands. */
    const lines = edits.reduce((sum, [, , content]) => sum + content.split('\n', MOST_TYPED + 1).length, 0);
    const byBrowser = lines <= MOST_TYPED && (edits.length <= 25 || edits.length * before.length <= MOST_WORK);
    const worked = byBrowser && [...edits].reverse().every(([from, to, content]) => {
      text.setSelectionRange(from, to);
      return type(content);
    });
    if (!worked || text.value !== after) setValue(after, 0);
    text.scrollTop = scrollTop;
    text.scrollLeft = scrollLeft;
    busy = false;

    setCarets(list, first);
    const caretsAfter = { list: carets || [ownCaret()], lead: lead || undefined };
    const commands = worked ? edits.length : 0;
    const last = steps.at(-1);
    /* Letters typed one after the other are undone together, up to a word. */
    if (typed && last && last.typed && !last.undone && last.after === before && last.caretsAfter.list === caretsBefore.list && Boolean(commands) === Boolean(last.commands)) {
      Object.assign(last, { after, caretsAfter, commands: last.commands + commands });
    } else remember({ before, after, commands, typed, caretsBefore, caretsAfter });
    textChanged();
    reveal();
  }
  /* Where a place in the text ends up after the edits. */
  function movedBy(edits) {
    const shifts = [0];
    edits.forEach(([from, to, content], index) => shifts.push(shifts[index] + content.length - (to - from)));
    return (place) => {
      const index = firstWhere(edits, ([, to]) => to > place);
      const inside = index < edits.length && edits[index][0] < place;
      return (inside ? edits[index][0] + edits[index][2].length : place) + shifts[index];
    };
  }
  /* Puts content(index) in place of reach(caret), at every caret. */
  function replaceAtCarets(content, reach = (caret) => [startOf(caret), endOf(caret)], options = {}) {
    fillMirror();
    const edits = [];
    const ends = carets.map((caret, index) => {
      const [from, to] = reach(caret);
      const last = edits.at(-1);
      if (last && from < last[1]) last[1] = Math.max(last[1], to);   // two that delete the same
      else edits.push([from, to, content(index)]);
      return to;
    });
    const moved = movedBy(edits);
    const list = ends.map((end) => caretAt(moved(end)));
    change(edits, list, list[carets.indexOf(lead)], options);
  }
  function indentAll(back) {
    fillMirror();
    if (!back && !carets.some((caret) => mirrored.slice(startOf(caret), endOf(caret)).includes('\n'))) { replaceAtCarets(() => '\t'); return; }
    const starts = new Set();
    for (const caret of carets) {
      starts.add(lineStart(startOf(caret)));
      /* As in indent, not the line a selection stops at the start of. */
      for (let line = lineEnd(startOf(caret)); line < endOf(caret); line = lineEnd(line)) starts.add(line);
    }
    const edits = [];
    for (const start of starts) {
      if (back) {
        const [space] = /^(\t| {1,4})?/.exec(mirrored.slice(start, start + 4));
        if (space) edits.push([start, start + space.length, '']);
      } else if (mirrored[start] !== '\n' && start < mirrored.length) edits.push([start, start, '\t']);
    }
    const moved = movedBy(edits);
    const list = carets.map(({ anchor, head }) => caretAt(moved(head), moved(anchor)));
    change(edits, list, list[carets.indexOf(lead)]);
  }

  const DELETIONS = {
    Content: letterFrom,
    Word: wordFrom,
    SoftLine: (from, by) => (by < 0 ? lineStart(from) : lineEnd(from) - (mirrored[lineEnd(from) - 1] === '\n' ? 1 : 0))
  };
  DELETIONS.HardLine = DELETIONS.SoftLine;
  text.addEventListener('beforeinput', (event) => {
    if (busy) return;
    const { inputType } = event;
    /* Undo from the browser's own menu. The keys are dealt with before this. */
    if (inputType === 'historyUndo' || inputType === 'historyRedo') {
      const redo = inputType === 'historyRedo';
      if (stepFor(redo)) { event.preventDefault(); setTimeout(() => stepBack(redo)); }
      return;
    }
    if (!carets || composing || event.isComposing || inputType === 'insertCompositionText') return;
    const [, unit, way] = /^delete(Content|Word|SoftLine|HardLine)(Backward|Forward)$/.exec(inputType) || [];
    const typed = inputType === 'insertText' ? event.data : /^insert(LineBreak|Paragraph)$/.test(inputType) ? '\n' : null;
    if (!unit && typed === null) { dropCarets(); return; }
    event.preventDefault();
    if (typed !== null) { replaceAtCarets(() => typed, undefined, { typed: !/\s/.test(typed) }); return; }
    const by = way === 'Backward' ? -1 : 1;
    replaceAtCarets(() => '', (caret) => {
      if (!isEmpty(caret)) return [startOf(caret), endOf(caret)];
      const to = DELETIONS[unit](caret.head, by);
      /* At the end of a line already, that is the \n. */
      return [caret.head, to === caret.head ? letterFrom(to, by) : to].sort((a, b) => a - b);
    });
  });

  /* Accents and other scripts can only be put together at one caret. The others
     get the result. */
  text.addEventListener('compositionstart', () => {
    if (carets && !text.readOnly) composing = { carets, lead, length: text.value.length };
  });
  function followComposition() {
    const shift = text.value.length - composing.length;
    const index = composing.carets.indexOf(composing.lead);
    carets = composing.carets.map(({ anchor, head }, at) => (at < index ? caretAt(head, anchor)
      : at > index ? caretAt(head + shift, anchor + shift) : caretAt(text.selectionEnd)));
    lead = carets[index];
  }
  text.addEventListener('compositionend', ({ data }) => {
    if (!composing) return;
    /* Not every browser has changed the text by now. */
    setTimeout(() => {
      if (!composing) return;
      followComposition();
      composing = null;
      if (!data) { setCarets(carets, lead); return; }
      const edits = carets.filter((caret) => caret !== lead).map((caret) => [startOf(caret), endOf(caret), data]);
      const moved = movedBy(edits);
      const list = carets.map((caret) => caretAt(moved(endOf(caret))));
      change(edits, list, list[carets.indexOf(lead)]);
    });
  });

  const chosenText = () => carets.filter((caret) => !isEmpty(caret)).map((caret) => text.value.slice(startOf(caret), endOf(caret))).join('\n');
  ['copy', 'cut'].forEach((name) => text.addEventListener(name, (event) => {
    if (!carets) return;
    event.preventDefault();
    const chosen = chosenText();
    if (!chosen) return;
    event.clipboardData.setData('text/plain', chosen);
    if (name === 'cut' && !text.readOnly) replaceAtCarets(() => '');
  }));
  text.addEventListener('paste', (event) => {
    if (!carets || text.readOnly) return;
    event.preventDefault();
    const pasted = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!pasted) return;
    /* As many lines as there are carets, and each gets its own. */
    const lines = pasted.replace(/\n$/, '').split('\n');
    replaceAtCarets(lines.length === carets.length ? (index) => lines[index] : () => pasted);
  });

  /* --- Where they come from --- */
  text.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (!event.altKey || event.ctrlKey || event.metaKey) { if (carets) dropCarets(); return; }
    event.preventDefault();
    if (event.shiftKey) { drawBox(event); return; }
    const list = currentCarets();
    const from = placeAt(event.clientX, event.clientY);
    if (event.detail === 2) { setCarets([...list, wordAround(from)]); return; }
    const there = list.find((caret) => isEmpty(caret) && caret.head === from);
    if (there && list.length > 1) { setCarets(list.filter((caret) => caret !== there)); return; }
    followMouse(event, (x, y) => setCarets([...list, caretAt(placeAt(x, y), from)]), { sideways: true });
  });

  /* A caret on every row from the one there was to the mouse, each with what is
     between the two sideways selected. Rows that end before that are left out. */
  function drawBox(event) {
    const list = currentCarets();
    const toSheet = (x, y) => {
      const origin = mirror.getBoundingClientRect();
      return { x: x - origin.left + mirror.scrollLeft, y: y - origin.top + mirror.scrollTop };
    };
    let corner = box && box.carets === carets ? box : null;
    if (!corner) {
      const start = boxAt((carets ? lead : list[0]).anchor);
      corner = toSheet(start.left, middleOf(start));
    }
    followMouse(event, (toX, toY) => {
      const origin = mirror.getBoundingClientRect();
      const x = corner.x + origin.left - mirror.scrollLeft;
      const y = corner.y + origin.top - mirror.scrollTop;
      const height = rowHeight();
      const bottom = boxAt(mirrored.length).bottom;
      const top = sheet.getBoundingClientRect().top;
      const rows = Math.round((clamp(toY, top, bottom) - y) / height);
      const by = Math.sign(rows) || 1;
      const made = [];
      for (let row = 0; row !== rows + by && made.length < MOST_CARETS; row += by) {
        const anchor = placeAt(x, y + row * height);
        const head = placeAt(toX, y + row * height);
        if (anchor === head && boxAt(head).left < Math.min(x, toX) - height / 2) continue;
        made.push(caretAt(head, anchor));
      }
      if (!made.length) return;
      setCarets(made);
      box = carets && { carets, x: corner.x, y: corner.y };
    }, { sideways: true });
  }

  /* With nothing selected, the word at the caret is. After that, every time the
     next place the same text is at. */
  function addNext() {
    const list = currentCarets();
    if (list.some(isEmpty)) {
      const first = carets ? lead : list[0];
      const words = list.map((caret) => (isEmpty(caret) ? wordAround(caret.head) : caret));
      setCarets(words, words[list.indexOf(first)]);
      return;
    }
    const last = carets ? lead : list[0];
    const wanted = mirrored.slice(startOf(last), endOf(last));
    const taken = (from) => list.some((caret) => startOf(caret) < from + wanted.length && endOf(caret) > from);
    const search = (from, to) => {
      for (let found = mirrored.indexOf(wanted, from); found >= 0 && found < to; found = mirrored.indexOf(wanted, found + wanted.length)) {
        if (!taken(found)) return found;
      }
      return -1;
    };
    let found = search(endOf(last), Infinity);
    if (found < 0) found = search(0, startOf(last));
    if (found < 0) return;
    setCarets([...list, caretAt(found + wanted.length, found)]);
    reveal();
  }
  function addAll() {
    const [first] = carets ? [lead] : currentCarets();
    fillMirror();
    const one = isEmpty(first) ? wordAround(first.head) : first;
    const wanted = mirrored.slice(startOf(one), endOf(one));
    if (!wanted) return;
    const list = [];
    for (let found = mirrored.indexOf(wanted); found >= 0 && list.length <= MOST_CARETS; found = mirrored.indexOf(wanted, found + wanted.length)) {
      list.push(caretAt(found + wanted.length, found));
    }
    setCarets(list, list.find((caret) => startOf(caret) === startOf(one)));
  }

  /* ----------------------------------------------------------------- find */
  let matches = [];      // where each starts and ends
  let at = -1;           // the current one
  let origin = 0;        // where in the text the search set out from
  let matchCase = false;
  let searched = null;   // the text they were found in


  const pattern = () => new RegExp(query.value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), matchCase ? 'gu' : 'giu');

  function search({ move = false } = {}) {
    fillMirror();
    searched = mirrored;
    matches = [];
    if (query.value) {
      for (const found of text.value.matchAll(pattern())) matches.push([found.index, found.index + found[0].length]);
    }
    at = matches.findIndex(([from]) => from >= origin);
    if (at < 0 && matches.length) at = 0;
    paintMatches();
    if (move) revealMatch();
  }
  /* Going through a long text again for every letter typed would hold up the
     typing, so there it waits for a pause. */
  let searchTimer = 0;
  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (!find.hidden) search(); }, text.value.length > 2e5 ? 400 : 0);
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
    if (find.hidden || searched !== mirrored) return;
    const inView = blocksInView();
    if (!inView.length) return;
    const last = inView.at(-1);
    let low = firstWhere(matches, (match) => match[0] >= inView[0].start);
    const high = firstWhere(matches, (match) => match[0] >= last.start + last.node.length);
    if (high - low > MOST_MARKED) low = clamp(at - MOST_MARKED / 2, low, high - MOST_MARKED);

    const boxes = [];
    matches.slice(low, Math.min(high, low + MOST_MARKED)).forEach((match) => {
      /* More than one where the match is wrapped. */
      for (const rect of rangeOf(match).getClientRects()) boxes.push(place(match === matches[at] ? 'mark is-current' : 'mark', rect));
    });
    marks.replaceChildren(...boxes);
  }

  /* Scrolls only if the current match is out of sight. */
  function revealMatch() {
    if (at < 0) return;
    const match = rangeOf(matches[at]).getBoundingClientRect();
    const box = text.getBoundingClientRect();
    const edge = 24;
    if (match.top < box.top + edge || match.bottom > box.bottom - edge) text.scrollTop += match.top - box.top - box.height / 3;
    if (match.left < box.left + edge || match.right > box.right - edge) text.scrollLeft += match.left - box.left - box.width / 3;
    followScroll();
  }

  /* The search may still be waiting for a pause in the typing. */
  const catchUp = () => { if (searched !== text.value) search(); };
  function step(by) {
    catchUp();
    if (!matches.length) return;
    at = (at + by + matches.length) % matches.length;
    origin = matches[at][0];
    paintMatches();
    revealMatch();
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
    marks.replaceChildren();
    schedulePaint();
    /* The match that was found is left selected, ready to type over. */
    if (match) text.setSelectionRange(...match);
    resume();
  }

  function replaceOne() {
    catchUp();
    if (text.readOnly || !matches.length) return;
    const [from, to] = matches[at];
    const back = document.activeElement;
    put(from, to, $('replacement').value);
    origin = from + $('replacement').value.length;
    back.focus({ preventScroll: true });
    search({ move: true });
  }
  function replaceAll() {
    catchUp();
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
        if (stepBack(false)) return;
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
  addEventListener('afterprint', () => { schedulePaint(); });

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
    schedulePaint();   // the text has moved
    resume();
  }));
  document.querySelectorAll('[data-eol]').forEach((item) => item.addEventListener('click', () => {
    file.eol = EOLS[item.dataset.eol];
    checkEdited();
    resume();
  }));

  /* The kit opens and closes the menu. The arrow keys inside it are done here. */
  $('more-menu').addEventListener('keydown', (event) => {
    const choices = [...$('more-menu').querySelectorAll('.menu-item:not([hidden], :disabled)')];
    const here = choices.indexOf(document.activeElement);
    const to = { ArrowDown: here + 1, ArrowUp: here - 1 + choices.length, Home: 0, End: choices.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    choices[to % choices.length].focus();
  });

  const SHORTCUTS = { o: open, s: save, 'shift+s': saveAs, f: openFind };
  const TEXT_SHORTCUTS = {
    z: () => stepBack(false), 'shift+z': () => stepBack(true), y: () => stepBack(true),
    d: () => { addNext(); return true; }, 'shift+l': () => { addAll(); return true; }
  };
  document.addEventListener('keydown', (event) => {
    const asking = document.querySelector('dialog[open]');
    if (event.key === 'Escape' && carets && event.target === text && !event.isComposing && $('more-menu').dataset.open !== 'true') {
      event.preventDefault();
      event.stopPropagation();
      dropCarets();
      return;
    }
    if (event.key === 'Escape' && !asking && !event.isComposing && $('more-menu').dataset.open !== 'true') closeFind();
    if (event.altKey || !(MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    const key = (event.shiftKey ? 'shift+' : '') + event.key.toLowerCase();
    if (!find.hidden && !asking && /^(shift\+)?g$/.test(key)) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    /* Undo and redo are the browser's, unless the step is one of those kept here. */
    if (event.target === text && !asking && TEXT_SHORTCUTS[key] && TEXT_SHORTCUTS[key]()) { event.preventDefault(); return; }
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
