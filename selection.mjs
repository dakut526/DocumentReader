// Join a split word or sentence the same way across lines and across gestures.
function clean(text) {
  return text.replace(/([a-z])-\s*\n\s*([a-z])/g, '$1$2')
    .replace(/(\p{Script=Han})\s*\n\s*(?=\p{Script=Han})/gu, '$1')
    .replace(/\s*\n\s*/g, ' ').trim();
}

export function installSelection({pages, onSelect, onContinuous, onPreview, onModeChange, toast}) {
  const doc = pages.ownerDocument;
  const win = doc.defaultView;
  const view = pages.parentElement;
  const mode = doc.getElementById('readingMode');
  const hint = doc.createElement('div');
  hint.className = 'selectionHint';
  hint.setAttribute('role','status');
  hint.hidden = true;
  view.after(hint);
  const opts = {capture: true, passive: true};
  const minDrag = 8;
  let gesture, timer, last, lastTime = 0, touchUntil = 0;
  let pan = win.localStorage.readingMode === 'pan';
  let collecting = false, combined = '', count = 0, keyboardSelection = false;

  function showMode() {
    view.classList.toggle('handMode', pan);
    mode.dataset.mode = pan ? 'pan' : 'select';
    mode.setAttribute('aria-keyshortcuts','M');
    mode.title = (pan ? '切换到划词翻译' : '切换到拖动阅读') + ' (M) · 按住 Shift 连续选取，松开合并';
    const icon = pan
      ? 'M8 15V5a1.5 1.5 0 0 1 3 0v6m0-6V3a1.5 1.5 0 0 1 3 0v8m0-6a1.5 1.5 0 0 1 3 0v7m0-4a1.5 1.5 0 0 1 3 0v6a8 8 0 0 1-8 8 8 8 0 0 1-6-3l-4-5a1.6 1.6 0 0 1 2-2l4 3'
      : 'M4 8V4h16v4M12 4v16M8 20h8';
    mode.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+icon+'"/></svg>' +
      (pan ? '拖动' : '划词') + '<kbd>M</kbd>';
  }

  function toggle() {
    reset();
    pan = !pan;
    win.localStorage.readingMode = pan ? 'pan' : 'select';
    showMode();
    onModeChange?.();
  }
  mode.addEventListener('click', toggle);
  showMode();

  function readSelection() {
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!pages.contains(range.startContainer) || !pages.contains(range.endContainer)) return null;
    const text = clean(selection.toString());
    if (!/[\p{L}\p{N}]/u.test(text)) return null;
    // DOM Ranges are live, so save endpoints by value.
    return {start:range.startContainer, end:range.endContainer,
      from:range.startOffset, to:range.endOffset, text};
  }

  function same(a,b) {
    return a && b && a.start === b.start && a.end === b.end &&
      a.from === b.from && a.to === b.to && a.text === b.text;
  }

  function cancel() {
    clearTimeout(timer);
    if (gesture && view.hasPointerCapture(gesture.id)) view.releasePointerCapture(gesture.id);
    view.classList.remove('panning');
    gesture = null;
    touchUntil = 0;
  }

  function reset(clearSelection = true) {
    cancel();
    last = null;
    keyboardSelection = false;
    const selection = doc.getSelection();
    if (clearSelection && pages.contains(selection?.anchorNode)) selection.removeAllRanges();
    if (!collecting) return;
    collecting = false;
    hint.hidden = true;
    view.classList.toggle('handMode', pan);
    if (count) {
      count = 0;
      combined = '';
      onPreview('', 0);
    }
  }

  function begin() {
    if (collecting) return;
    collecting = true;
    clearTimeout(timer);
    touchUntil = 0;
    view.classList.remove('handMode');
    hint.textContent = '连续划词 · 可滚动翻页，松开 Shift 合并，Esc 取消';
    hint.hidden = false;
  }

  // Chromium's default Shift+click extends the previous range. Set both
  // endpoints explicitly so each stroke starts at the new pointer position.
  function caret(x,y) {
    const pos = doc.caretPositionFromPoint?.(x,y);
    const range = !pos && doc.caretRangeFromPoint?.(x,y);
    const node = pos?.offsetNode || range?.startContainer;
    if (node?.nodeType === 3 && pages.contains(node) && node.parentElement.closest('.textLayer')) {
      return [node, pos?.offset ?? range.startOffset];
    }
    return null;
  }

  function move(e) {
    if (!gesture || gesture.id !== e.pointerId) return;
    const {x,y,hand,anchor,left,top} = gesture;
    if (hand) {
      view.scrollLeft = left + x - e.clientX;
      view.scrollTop = top + y - e.clientY;
    } else if (anchor && anchor[0].isConnected) {
      const end = caret(e.clientX,e.clientY);
      if (!end) return;
      gesture.moved = Math.hypot(e.clientX-x, e.clientY-y) >= minDrag;
      doc.getSelection().setBaseAndExtent(...anchor,...end);
    }
  }

  function append() {
    // Immediately snapshot the string, since PDF.js recycles offscreen pages.
    const next = gesture.moved && readSelection();
    cancel();
    doc.getSelection().removeAllRanges();
    if (!next) return;
    const text = clean(combined + '\n' + next.text);
    if (text.length > 5000) {
      reset();
      return toast('合并选文超过 5000 字符，已取消本次翻译，请分段选取。');
    }
    combined = text;
    ++count;
    hint.textContent = '已选 ' + count + ' 段 · 松开 Shift 合并，Esc 取消';
    onPreview(combined,count);
  }

  function settle(touch = false) {
    clearTimeout(timer);
    const snapshot = readSelection();
    if (!snapshot) return;
    timer = setTimeout(() => {
      if (gesture || collecting || pan || !same(snapshot,readSelection())) return;
      const now = performance.now();
      if (same(last,snapshot) && now - lastTime < 1000) return;
      last = snapshot;
      lastTime = now;
      onSelect(snapshot.text);
    }, touch ? 500 : 320);
  }

  const editing = e => e.target.isContentEditable ||
    e.target.closest?.('input, textarea, select, [role="textbox"]') || doc.querySelector('dialog[open]');
  const modified = e => e.altKey || e.metaKey || e.ctrlKey;
  doc.addEventListener('pointerdown', e => {
    cancel();
    if (collecting && (!e.shiftKey || modified(e) || editing(e))) reset();
    if (e.button !== 0 || !e.isPrimary || !pages.contains(e.target) || modified(e)) return;
    const x=e.clientX, y=e.clientY, id=e.pointerId, touch=e.pointerType==='touch';
    if (e.shiftKey && !touch) {
      e.preventDefault();
      doc.activeElement?.blur();
      begin();
      doc.getSelection().removeAllRanges();
      const anchor = caret(x,y);
      if (!anchor) return;
      gesture = {id,x,y,anchor};
      view.setPointerCapture(id);
    } else if (pan) {
      if (touch) return; // Leave native touch scrolling intact.
      e.preventDefault();
      doc.activeElement?.blur();
      gesture = {id,x,y,hand:true,left:view.scrollLeft,top:view.scrollTop};
      view.classList.add('panning');
      view.setPointerCapture(id);
    } else {
      gesture = {id,x,y,touch,previous:readSelection()};
    }
  }, true);
  doc.addEventListener('pointermove', move, opts);
  doc.addEventListener('pointerup', e => {
    if (!gesture || gesture.id !== e.pointerId) return;
    if (gesture.hand || gesture.anchor) {
      move(e);
      return gesture.hand ? cancel() : append();
    }
    const {x,y,touch,previous} = gesture;
    gesture = null;
    if (touch) {
      // Native selection handles can finish updating after pointerup.
      touchUntil = performance.now() + 850;
      if (!same(previous,readSelection())) settle(true);
    } else if (Math.hypot(e.clientX-x,e.clientY-y) >= minDrag) {
      settle();
    } else if (e.detail < 2) {
      // A one-letter selection left by a slip can turn the next drag into a
      // native text drag. Leave deliberate word and multi-click selections alone.
      const next = readSelection();
      if (next && next.text.length === 1 && !same(previous,next)) doc.getSelection().removeAllRanges();
    }
  }, opts);
  doc.addEventListener('selectionchange', () => {
    if (!gesture && performance.now() < touchUntil) settle(true);
  }, opts);
  pages.addEventListener('dblclick', e => {
    if (e.button === 0 && !pan && !e.shiftKey && !modified(e)) settle();
  }, opts);
  const navigation = /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/;
  doc.addEventListener('keydown', e => {
    if (e.key === 'Escape' || modified(e) || e.isComposing || editing(e)) {
      if (collecting) reset();
      else if (e.key === 'Escape') cancel();
      return;
    }
    if (mode.closest('[hidden]') || !pages.firstElementChild) return;
    if (e.key.toLowerCase() === 'm' && !e.shiftKey && !e.repeat) {
      e.preventDefault();
      toggle();
    } else if (e.key === 'Shift' && !e.repeat && !gesture) {
      begin();
    } else if (e.shiftKey && navigation.test(e.key)) {
      keyboardSelection = !pan && !count && !gesture;
      clearTimeout(timer);
    }
  }, true);
  doc.addEventListener('keyup', e => {
    if (!collecting && keyboardSelection && !modified(e) && !editing(e) && navigation.test(e.key)) {
      keyboardSelection = false;
      settle();
    }
    if (e.key !== 'Shift' || e.shiftKey || !collecting) return;
    if (modified(e) || editing(e) || e.isComposing) return reset();
    if (gesture?.anchor) append();
    const text = combined;
    const keyboard = keyboardSelection;
    reset(!!text);
    if (text) onContinuous(text);
    else if (keyboard) settle();
  }, opts);
  // Browsers usually map Shift+wheel to horizontal scrolling.
  view.addEventListener('wheel', e => {
    if (!e.shiftKey || modified(e) || !collecting || !e.cancelable) return;
    e.preventDefault();
    const unit = e.deltaMode===1 ? 16 : e.deltaMode===2 ? view.clientHeight : 1;
    view.scrollTop += (e.deltaY || e.deltaX) * unit;
  }, {passive:false});
  for (const event of ['wheel', 'scroll']) doc.addEventListener(event, () => {
    if (!gesture?.hand && !gesture?.anchor) cancel();
  }, opts);
  doc.addEventListener('dragstart', cancel, opts);
  doc.addEventListener('pointercancel', () => collecting ? reset() : cancel(), opts);
  const blur = () => collecting ? reset() : cancel();
  win.addEventListener('blur', blur);
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) blur(); },opts);
  return () => reset();
}
