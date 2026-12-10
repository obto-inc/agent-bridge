'use strict';

// DZ-B1 — functions that run INSIDE a web page. Each one is self-contained (no
// closures, no imports) because it is serialized into the page: by playwright
// (page.evaluate) for the OBTO profile window, and by chrome.scripting for the
// OBTO Chrome extension (B1-6). extension/lib/ holds a byte-identical copy.

// Page text plus numbered refs for links, buttons and inputs. Input values are
// never read (only the value of submit/button inputs, as a name).
function collectPage(max) {
  const sel = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=checkbox],' +
    '[role=tab],[role=menuitem],[role=option],[contenteditable="true"]';
  const SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1 };
  const BLOCK_TAGS = {
    DIV: 1, P: 1, LI: 1, TR: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    SECTION: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1, NAV: 1, MAIN: 1, ASIDE: 1,
    BR: 1, HR: 1, DT: 1, DD: 1, BLOCKQUOTE: 1, PRE: 1, TABLE: 1, UL: 1, OL: 1,
  };
  const seenRoots = new WeakSet();
  const clearRefs = (root, depth) => {
    if (!root || depth > 15 || seenRoots.has(root)) return;
    seenRoots.add(root);
    try { root.querySelectorAll('[data-obto-ref]').forEach((e) => e.removeAttribute('data-obto-ref')); } catch (_) {}
    const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < els.length; i += 1) {
      const e = els[i];
      if (e.hasAttribute && e.hasAttribute('data-obto-overlay')) continue;
      if (e.shadowRoot) clearRefs(e.shadowRoot, depth + 1);
      if (e.tagName === 'IFRAME') { let cd = null; try { cd = e.contentDocument; } catch (_) {} if (cd) clearRefs(cd, depth + 1); }
    }
  };
  clearRefs(document, 0);

  const refs = [];
  const seenEls = new WeakSet();
  const chunks = [];
  let textLen = 0;
  let hasShadow = false;
  let n = 0;

  const imgNames = [];
  const pushText = (s) => {
    if (!s || textLen >= max.text) return;
    const t = s.replace(/\s+/g, ' ');
    if (!t.trim()) return;
    chunks.push(t);
    textLen += t.length;
  };
  const pushNl = () => {
    if (textLen >= max.text || !chunks.length) return;
    if (chunks[chunks.length - 1] !== '\n') { chunks.push('\n'); textLen += 1; }
  };

  const walk = (node, depth) => {
    if (!node || depth > 40) return;
    if (node.nodeType === 3) {
      pushText(node.nodeValue || '');
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (seenEls.has(node)) return;
      seenEls.add(node);
      if (node.hasAttribute && node.hasAttribute('data-obto-overlay')) return;
      const tagU = node.tagName ? node.tagName.toUpperCase() : '';
      if (SKIP_TAGS[tagU]) return;
      let st;
      try { st = getComputedStyle(node); } catch (_) { st = null; }
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return;

      if (refs.length < max.refs && node.matches) {
        let matched = false;
        try { matched = node.matches(sel); } catch (_) {}
        if (matched) {
          const r = node.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) {
            n += 1;
            node.setAttribute('data-obto-ref', String(n));
            const tag = tagU.toLowerCase();
            const type = (node.getAttribute('type') || '').toLowerCase();
            let role = node.getAttribute('role');
            if (!role) {
              if (tag === 'a') role = 'link';
              else if (tag === 'button' || type === 'submit' || type === 'button') role = 'button';
              else if (tag === 'select') role = 'select';
              else if (type === 'checkbox' || type === 'radio') role = type;
              else role = 'textbox';
            }
            const label = node.labels && node.labels[0] ? (node.labels[0].innerText || node.labels[0].textContent || '') : '';
            const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? node.value : '';
            const rawText = (node.innerText || '').trim() || (node.textContent || '').trim();
            const name = (node.getAttribute('aria-label') || label || node.getAttribute('placeholder') || rawText ||
              btnValue || node.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            const item = { ref: n, role, name };
            if (tag === 'a') item.href = (node.href || '').split('#')[0].split('?')[0];
            if (type === 'password') item.sensitive = true;
            refs.push(item);
          }
        }
      }

      // Badge and logo names often live only in alt / aria-label (ServiceNow "My exams"
      // certification badges): innerText drops them, so they are listed apart.
      if (imgNames.length < 60 && (tagU === 'IMG' || tagU === 'SVG' || (node.getAttribute && node.getAttribute('role') === 'img'))) {
        const nm = String((node.getAttribute && (node.getAttribute('alt') || node.getAttribute('aria-label') || node.getAttribute('title'))) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (nm.length > 1 && imgNames.indexOf(nm) < 0) imgNames.push(nm);
      }
      if (BLOCK_TAGS[tagU]) pushNl();
      if (tagU === 'SLOT' && typeof node.assignedNodes === 'function') {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned && assigned.length) {
          for (let i = 0; i < assigned.length; i += 1) walk(assigned[i], depth + 1);
          return;
        }
      }
      if (node.shadowRoot) {
        hasShadow = true;
        walk(node.shadowRoot, depth + 1);
        if (BLOCK_TAGS[tagU]) pushNl();
        return;
      }
      // Same-origin iframes (ServiceNow gsft_main and similar): their text and refs
      // are part of what the user sees. Cross-origin frames stay unreadable.
      if (tagU === 'IFRAME') {
        let cd = null;
        try { cd = node.contentDocument; } catch (_) {}
        if (cd && (cd.body || cd.documentElement)) {
          hasShadow = true;
          pushNl();
          walk(cd.body || cd.documentElement, depth + 1);
          pushNl();
        }
        return;
      }
      const kids = node.childNodes;
      for (let i = 0; i < kids.length; i += 1) walk(kids[i], depth + 1);
      if (BLOCK_TAGS[tagU]) pushNl();
      return;
    }
    const kids = node.childNodes;
    for (let i = 0; i < kids.length; i += 1) walk(kids[i], depth + 1);
  };

  walk(document.body || document.documentElement, 0);
  const lightText = (document.body ? document.body.innerText : '').slice(0, max.text);
  const shadowText = chunks.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max.text);
  let text = hasShadow && shadowText.length > lightText.trim().length ? shadowText : lightText;
  if (imgNames.length) text = (text + '\nImages (alt text): ' + imgNames.join(' | ')).slice(0, max.text + 4000);
  return { text, refs };
}

// What the guards need to judge one element.
function elementInfo(el) {
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? el.value : '';
  return {
    tag, type,
    autocomplete: el.getAttribute('autocomplete') || '',
    name: el.getAttribute('name') || '',
    id: el.id || '',
    label,
    placeholder: el.getAttribute('placeholder') || '',
    ariaLabel: el.getAttribute('aria-label') || '',
    title: el.getAttribute('title') || '',
    text: ((el.innerText || '') + ' ' + btnValue + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim().slice(0, 200),
  };
}

// Extension step 1 of click / type: find the target (a ref from read, or visible
// text / field label), tag it with a one-time marker, and return what the guards
// need. Nothing is clicked or typed here.
function markTarget(target, kind, marker) {
  const t = String(target || '').trim();
  if (!t) return { found: false };
  const roots = [];
  const seenRoots = new WeakSet();
  const collectRoots = (root, depth) => {
    if (!root || depth > 15 || seenRoots.has(root)) return;
    seenRoots.add(root);
    roots.push(root);
    const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < els.length; i += 1) {
      const e = els[i];
      if (e.hasAttribute && e.hasAttribute('data-obto-overlay')) continue;
      if (e.shadowRoot) collectRoots(e.shadowRoot, depth + 1);
      if (e.tagName === 'IFRAME') { let cd = null; try { cd = e.contentDocument; } catch (_) {} if (cd) collectRoots(cd, depth + 1); }
    }
  };
  collectRoots(document, 0);
  for (let i = 0; i < roots.length; i += 1) {
    try { roots[i].querySelectorAll('[data-obto-target]').forEach((e) => e.removeAttribute('data-obto-target')); } catch (_) {}
  }
  const visible = (el) => {
    if (el.closest && el.closest('[data-obto-overlay]')) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return !((r.width === 0 && r.height === 0) || st.visibility === 'hidden' || st.display === 'none');
  };
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  let el = null;
  if (/^\d{1,4}$/.test(t)) {
    for (let i = 0; i < roots.length && !el; i += 1) {
      try { el = roots[i].querySelector('[data-obto-ref="' + t + '"]'); } catch (_) {}
    }
  }
  if (!el) {
    const q = norm(t);
    const fields = 'input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,[contenteditable="true"],[role=textbox]';
    const clicks = 'button,a[href],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],input[type=submit],input[type=button],input[type=checkbox],input[type=radio],summary,label';
    const textOf = (e) => (e.innerText || '').trim() || (e.textContent || '').trim();
    const nameOf = (e) => norm([e.getAttribute('aria-label'), e.labels && e.labels[0] ? (e.labels[0].innerText || e.labels[0].textContent) : '',
      e.getAttribute('placeholder'), e.getAttribute('title'), textOf(e), e.value && /submit|button/.test(e.type || '') ? e.value : ''].join(' '));
    const sel = kind === 'type' ? fields : clicks;
    const pool = [];
    for (let i = 0; i < roots.length; i += 1) {
      let list = [];
      try { list = roots[i].querySelectorAll(sel); } catch (_) {}
      for (let j = 0; j < list.length; j += 1) {
        if (visible(list[j])) pool.push(list[j]);
      }
    }
    el = pool.find((e) => norm(e.getAttribute('aria-label')) === q || norm(textOf(e)) === q) ||
      pool.find((e) => nameOf(e).indexOf(q) !== -1) || null;
  }
  if (!el) return { found: false };
  el.setAttribute('data-obto-target', marker);
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const label = el.labels && el.labels[0] ? (el.labels[0].innerText || el.labels[0].textContent || '') : '';
  const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? el.value : '';
  const txt = (el.innerText || '').trim() || (el.textContent || '').trim();
  return {
    found: true,
    info: {
      tag, type,
      autocomplete: el.getAttribute('autocomplete') || '',
      name: el.getAttribute('name') || '',
      id: el.id || '',
      label,
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '',
      text: (txt + ' ' + btnValue + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim().slice(0, 200),
    },
  };
}

// Extension step 2: act on the marked element (after the guards allowed it).
function actOnTarget(marker, kind, text) {
  const seenRoots = new WeakSet();
  const findMarked = (root, depth) => {
    if (!root || depth > 15 || seenRoots.has(root)) return null;
    seenRoots.add(root);
    try {
      const hit = root.querySelector('[data-obto-target="' + marker + '"]');
      if (hit) return hit;
    } catch (_) {}
    const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < els.length; i += 1) {
      const e = els[i];
      if (e.hasAttribute && e.hasAttribute('data-obto-overlay')) continue;
      if (e.shadowRoot) {
        const deep = findMarked(e.shadowRoot, depth + 1);
        if (deep) return deep;
      }
      if (e.tagName === 'IFRAME') {
        let cd = null;
        try { cd = e.contentDocument; } catch (_) {}
        if (cd) {
          const deep = findMarked(cd, depth + 1);
          if (deep) return deep;
        }
      }
    }
    return null;
  };
  const el = findMarked(document, 0);
  if (!el) return { ok: false, error: 'target_gone' };
  el.removeAttribute('data-obto-target');
  // A target marked by markPoint (x/y from a screenshot) carries the point, in its
  // own frame's coordinates: act exactly there and do not scroll.
  const pt = el.getAttribute('data-obto-pt');
  el.removeAttribute('data-obto-pt');
  const point = pt && /^-?\d+,-?\d+$/.test(pt) ? pt.split(',').map(Number) : null;
  if (!point) { try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (_) {} }
  if (kind === 'click') {
    const r = el.getBoundingClientRect();
    const cx = point ? point[0] : r.left + r.width * 0.5;
    const cy = point ? point[1] : r.top + r.height * 0.5;
    try { el.focus({ preventScroll: true }); } catch (_) {}
    const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const evInit = { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    try { if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, evInit))); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mousedown', evInit)); } catch (_) {}
    try { if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 }, evInit))); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, evInit, { buttons: 0 }))); } catch (_) {}
    el.click();
    // Tabs, accordions and flip cards in course players (Articulate Rise) often ignore a
    // synthetic click but react to the keyboard. If the control did not change state,
    // focus it and press Enter, then Space.
    let ctl = el;
    for (let k = 0; ctl && k < 6; k += 1) {
      if (ctl.getAttribute && (ctl.getAttribute('role') === 'tab' || ctl.hasAttribute('aria-selected') || ctl.hasAttribute('aria-expanded') || ctl.hasAttribute('aria-pressed'))) break;
      ctl = ctl.parentElement || null;
    }
    if (ctl && ctl.getAttribute) {
      const stateOf = () => [ctl.getAttribute('aria-selected'), ctl.getAttribute('aria-expanded'), ctl.getAttribute('aria-pressed')].join('|');
      const was = stateOf();
      const settle = Date.now() + 60;
      while (Date.now() < settle) { /* let the click handler run its sync part */ }
      if (stateOf() === was && ctl.getAttribute('aria-selected') !== 'true') {
        try { ctl.focus({ preventScroll: true }); } catch (_) {}
        for (const key of ['Enter', ' ']) {
          const kopt = { key, code: key === ' ' ? 'Space' : 'Enter', keyCode: key === ' ' ? 32 : 13, which: key === ' ' ? 32 : 13, bubbles: true, cancelable: true, composed: true };
          try { ctl.dispatchEvent(new KeyboardEvent('keydown', kopt)); ctl.dispatchEvent(new KeyboardEvent('keyup', kopt)); } catch (_) {}
          if (stateOf() !== was) break;
        }
      }
    }
    // Video players: a synthetic click carries no user activation, so Chrome's autoplay
    // policy blocks an unmuted play(). When the click hit a video or a play control and
    // every video here is still paused, start the nearest one muted (allowed without a
    // gesture; course players count muted watching).
    try {
      const doc = el.ownerDocument || document;
      const vids = Array.prototype.slice.call(doc.querySelectorAll('video'));
      if (vids.length) {
        const label = String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || el.textContent || '').toLowerCase();
        const isVid = el.tagName === 'VIDEO';
        let playish = isVid || /\bplay\b|start video|watch/.test(label);
        if (!playish && el.closest) { try { playish = !!el.closest('[class*="play" i],[class*="video" i],[class*="player" i],[aria-label*="play" i]'); } catch (_) {} }
        if (playish) {
          const dist = (v) => { const b = v.getBoundingClientRect(); const dx = Math.max(b.left - cx, 0, cx - b.right); const dy = Math.max(b.top - cy, 0, cy - b.bottom); return dx * dx + dy * dy; };
          const target = isVid ? el : vids.slice().sort((a, b) => dist(a) - dist(b))[0];
          setTimeout(() => {
            if (vids.every((v) => v.paused) && target) {
              target.muted = true;
              const pr = target.play();
              if (pr && pr.catch) pr.catch(() => {});
            }
          }, 250);
        }
      }
    } catch (_) {}
    return { ok: true };
  }
  el.focus();
  if (el.isContentEditable) {
    const sel = ((el.ownerDocument && el.ownerDocument.defaultView) || window).getSelection();
    const range = (el.ownerDocument || document).createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    (el.ownerDocument || document).execCommand('insertText', false, String(text));
    return { ok: true };
  }
  const ew = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const proto = el.tagName === 'TEXTAREA' ? (ew.HTMLTextAreaElement || HTMLTextAreaElement).prototype : (ew.HTMLInputElement || HTMLInputElement).prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value');
  if (setter && setter.set) setter.set.call(el, String(text)); else el.value = String(text);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return { ok: true };
}

// Scroll for the agent. window.scrollBy moved nothing on apps that scroll an inner
// container (ServiceNow University "My exams": 25 scrolls, same screenshot). This
// scrolls the container under (x, y) when given, else the window if it can move,
// else the largest visible scrollable element (open Shadow DOM and same-origin
// iframes included). Reports whether anything moved, so the agent can stop.
function scrollPage(direction, x, y) {
  const sign = direction === 'up' ? -1 : 1;
  const canMove = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const ew = el.ownerDocument && el.ownerDocument.defaultView;
    const st = ew && ew.getComputedStyle ? ew.getComputedStyle(el) : getComputedStyle(el);
    if (!/(auto|scroll|overlay)/.test(st.overflowY)) return false;
    if (el.scrollHeight <= el.clientHeight + 4) return false;
    return sign > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 2 : el.scrollTop > 2;
  };
  const describe = (el) => {
    if (!el) return 'window';
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    return el.tagName.toLowerCase() + id + cls;
  };
  const moveEl = (el) => {
    const before = el.scrollTop;
    // behavior 'instant' overrides CSS scroll-behavior: smooth (Articulate Rise), which
    // otherwise moved ~100 px before the check and read as "nothing moved".
    const to = before + sign * Math.max(200, Math.round(el.clientHeight * 0.8));
    try { el.scrollTo({ top: to, behavior: 'instant' }); } catch (_) { el.scrollTop = to; }
    return { moved: Math.abs(el.scrollTop - before) > 1, target: describe(el) };
  };
  let el = null;
  const px = Number(x);
  const py = Number(y);
  if (isFinite(px) && isFinite(py)) {
    let doc = document;
    let lx = px;
    let ly = py;
    for (let d = 0; d < 8 && doc; d += 1) {
      let hit = doc.elementFromPoint(lx, ly);
      let g = 0;
      while (hit && hit.shadowRoot && g < 15) { const inner = hit.shadowRoot.elementFromPoint(lx, ly); if (!inner || inner === hit) break; hit = inner; g += 1; }
      el = hit;
      if (hit && hit.tagName === 'IFRAME') {
        let sub = null;
        try { sub = hit.contentDocument; } catch (_) { sub = null; }
        if (!sub) break;
        const r = hit.getBoundingClientRect();
        lx -= r.left; ly -= r.top; doc = sub; continue;
      }
      break;
    }
    while (el && !canMove(el)) {
      el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
    }
    if (el) return moveEl(el);
  }
  const se = document.scrollingElement || document.documentElement;
  const wy = window.scrollY;
  const roomDown = se.scrollHeight - (wy + window.innerHeight);
  if ((sign > 0 && roomDown > 2) || (sign < 0 && wy > 2)) {
    const wto = wy + sign * Math.round(window.innerHeight * 0.8);
    try { window.scrollTo({ top: wto, behavior: 'instant' }); } catch (_) { window.scrollTo(0, wto); }
    if (Math.abs(window.scrollY - wy) > 1) return { moved: true, target: 'window' };
  }
  let best = null;
  let bestArea = 0;
  let seen = 0;
  const visit = (root) => {
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length && seen < 20000; i += 1) {
      const n = all[i];
      seen += 1;
      if (n.shadowRoot) visit(n.shadowRoot);
      if (n.tagName === 'IFRAME') { let sub = null; try { sub = n.contentDocument; } catch (_) { sub = null; } if (sub) visit(sub); }
      if (n.clientHeight < 80 || !canMove(n)) continue;
      const r = n.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      if (!best || w * h > bestArea) { bestArea = w * h; best = n; }
    }
  };
  visit(document);
  if (best) return moveEl(best);
  return { moved: false, target: 'none', atEnd: true };
}

// Extension step 1 of click / type by POINT (x, y in CSS pixels of the visible
// viewport, from a screenshot): find what is drawn there, through open Shadow DOM
// and same-origin iframes, tag it with a one-time marker plus the frame-local
// point, and return what the guards need. Nothing is clicked or typed here.
function markPoint(x, y, kind, marker) {
  const px = Number(x);
  const py = Number(y);
  if (!isFinite(px) || !isFinite(py) || px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight) {
    return { found: false, error: 'point_outside_view' };
  }
  let doc = document;
  let lx = px;
  let ly = py;
  let hit = null;
  for (let d = 0; d < 8; d += 1) {
    hit = doc.elementFromPoint(lx, ly);
    let guard = 0;
    while (hit && hit.shadowRoot && guard < 15) {
      guard += 1;
      const inner = hit.shadowRoot.elementFromPoint(lx, ly);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && hit.tagName === 'IFRAME') {
      let cd = null;
      try { cd = hit.contentDocument; } catch (_) {}
      if (cd) {
        const r = hit.getBoundingClientRect();
        lx -= r.left + (hit.clientLeft || 0);
        ly -= r.top + (hit.clientTop || 0);
        doc = cd;
        continue;
      }
    }
    break;
  }
  if (!hit) return { found: false };
  const clickSel = 'button,a[href],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],' +
    'input,select,textarea,summary,label,[contenteditable="true"]';
  const fieldSel = 'input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,[contenteditable="true"],[role=textbox]';
  const parentOf = (e) => e.parentElement || (e.getRootNode && e.getRootNode() && e.getRootNode().host) || null;
  let owner = null;
  for (let c = hit, i = 0; c && i < 10; c = parentOf(c), i += 1) {
    let m = false;
    try { m = c.matches && c.matches(clickSel); } catch (_) {}
    if (m) { owner = c; break; }
  }
  let el = hit;
  if (kind === 'type') {
    let isField = false;
    try { isField = !!(owner && owner.matches(fieldSel)); } catch (_) {}
    if (isField) el = owner;
    else if (!hit.isContentEditable) return { found: false, error: 'no_field_at_point' };
  }
  el.setAttribute('data-obto-target', marker);
  el.setAttribute('data-obto-pt', Math.round(lx) + ',' + Math.round(ly));
  const ie = owner || el;
  const tag = ie.tagName.toLowerCase();
  const type = (ie.getAttribute('type') || '').toLowerCase();
  const label = ie.labels && ie.labels[0] ? (ie.labels[0].innerText || ie.labels[0].textContent || '') : '';
  const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? ie.value : '';
  const txt = ((ie.innerText || '').trim() || (ie.textContent || '').trim()).replace(/\s+/g, ' ');
  return {
    found: true,
    info: {
      tag, type,
      autocomplete: ie.getAttribute('autocomplete') || '',
      name: ie.getAttribute('name') || '',
      id: ie.id || '',
      label,
      placeholder: ie.getAttribute('placeholder') || '',
      ariaLabel: ie.getAttribute('aria-label') || '',
      title: ie.getAttribute('title') || '',
      text: (txt + ' ' + btnValue + ' ' + (ie.getAttribute('aria-label') || '') + ' ' + (ie.getAttribute('title') || '')).trim().slice(0, 200),
      // A cross-origin frame: the guards cannot see inside from here. The extension
      // checks what is drawn at frame.x / frame.y inside that frame before clicking.
      frame: el.tagName === 'IFRAME' ? (() => { const fr = el.getBoundingClientRect(); return { src: String(el.src || ''), x: Math.round(lx - fr.left - (el.clientLeft || 0)), y: Math.round(ly - fr.top - (el.clientTop || 0)), w: el.clientWidth, h: el.clientHeight }; })() : null,
    },
  };
}

// Visual indicator while the OBTO agent controls a tab: a light purple
// illumination around the viewport and an OBTO purple cursor that moves smoothly
// to whatever the agent is reading, clicking, typing or scrolling. Built with
// DOM/SVG APIs (no innerHTML) so Trusted Types CSP (Outlook, Google, etc.) works.
async function showAgentVisual(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const HOST_ATTR = 'data-obto-overlay';
  const HOST_ID = '__obto_agent_visual__';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const vw = Math.max(window.innerWidth || 0, 320);
  const vh = Math.max(window.innerHeight || 0, 240);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  let host = document.getElementById(HOST_ID);
  let state = window.__obtoVisualState || null;
  if (!host || !state || state.host !== host) {
    if (host) { try { host.remove(); } catch (_) {} }
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute(HOST_ATTR, '1');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';
    const root = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent =
      '@keyframes obtoGlow{0%,100%{box-shadow:inset 0 0 24px 6px rgba(168,85,247,.32),inset 0 0 72px 10px rgba(192,132,252,.16),inset 0 0 0 3px rgba(168,85,247,.82)}50%{box-shadow:inset 0 0 36px 10px rgba(168,85,247,.46),inset 0 0 96px 14px rgba(192,132,252,.24),inset 0 0 0 3.5px rgba(192,132,252,.95)}}' +
      '@keyframes obtoPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}' +
      '@keyframes obtoRipple{0%{opacity:.9;transform:translate(-50%,-50%) scale(.25)}100%{opacity:0;transform:translate(-50%,-50%) scale(2.4)}}' +
      '.frame{position:fixed;inset:0;pointer-events:none;border-radius:4px;animation:obtoGlow 2.4s ease-in-out infinite;}' +
      '.pill{position:fixed;top:10px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;background:rgba(46,16,101,.88);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);border:1px solid rgba(192,132,252,.65);box-shadow:0 6px 20px rgba(109,40,217,.35);color:#f5f3ff;font:600 12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;letter-spacing:.01em;pointer-events:none;white-space:nowrap;}' +
      '.dot{width:8px;height:8px;border-radius:50%;background:#c084fc;box-shadow:0 0 10px #c084fc;animation:obtoPulse 1.4s ease-in-out infinite;flex:0 0 auto;}' +
      '.cursor{position:fixed;top:0;left:0;pointer-events:none;will-change:transform;transition:transform 360ms cubic-bezier(.22,1,.36,1);filter:drop-shadow(0 3px 8px rgba(109,40,217,.55));}' +
      '.tag{position:absolute;left:16px;top:18px;padding:2px 7px;border-radius:999px;background:#7c3aed;border:1.5px solid #f5f3ff;color:#ffffff;font:700 10px/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;letter-spacing:.03em;box-shadow:0 2px 8px rgba(109,40,217,.45);white-space:nowrap;}' +
      '.ripple{position:fixed;top:0;left:0;width:28px;height:28px;border-radius:50%;border:2.5px solid #a855f7;background:rgba(192,132,252,.22);pointer-events:none;opacity:0;}' +
      '.ripple.pop{animation:obtoRipple 420ms ease-out forwards;}';
    root.appendChild(style);

    const frame = document.createElement('div');
    frame.className = 'frame';
    root.appendChild(frame);

    const pill = document.createElement('div');
    pill.className = 'pill';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const labelEl = document.createElement('span');
    labelEl.textContent = 'OBTO agent';
    pill.appendChild(dot);
    pill.appendChild(labelEl);
    root.appendChild(pill);

    const ripple = document.createElement('div');
    ripple.className = 'ripple';
    root.appendChild(ripple);

    const cursor = document.createElement('div');
    cursor.className = 'cursor';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '26');
    svg.setAttribute('height', '26');
    svg.setAttribute('viewBox', '0 0 28 28');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', 'M4 3 L4 23 L9.8 17.6 L14.1 25.2 L17.3 23.5 L13.1 16 L21.2 16 Z');
    path.setAttribute('fill', '#9333ea');
    path.setAttribute('stroke', '#ffffff');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    cursor.appendChild(svg);
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = 'OBTO';
    cursor.appendChild(tag);
    root.appendChild(cursor);

    const startX = Math.round(vw * 0.5);
    const startY = Math.round(Math.min(72, vh * 0.14));
    cursor.style.transform = 'translate3d(' + startX + 'px,' + startY + 'px,0)';
    (document.documentElement || document.body).appendChild(host);
    state = { host, labelEl, cursor, ripple, x: startX, y: startY };
    window.__obtoVisualState = state;
  }

  state.labelEl.textContent = o.label ? 'OBTO agent · ' + String(o.label) : 'OBTO agent';

  const moveTo = async (x, y, pauseMs) => {
    const nx = Math.round(clamp(x, 16, vw - 44));
    const ny = Math.round(clamp(y, 16, vh - 44));
    state.x = nx;
    state.y = ny;
    state.cursor.style.transform = 'translate3d(' + nx + 'px,' + ny + 'px,0)';
    if (pauseMs) await wait(pauseMs);
  };

  const popRipple = (x, y) => {
    const r = state.ripple;
    r.classList.remove('pop');
    r.style.left = Math.round(clamp(x, 16, vw - 16)) + 'px';
    r.style.top = Math.round(clamp(y, 16, vh - 16)) + 'px';
    void r.offsetWidth;
    r.classList.add('pop');
  };

  const centerOf = (el) => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    return { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 };
  };

  const action = String(o.action || 'idle');
  if (o.marker) {
    const seenRoots = new WeakSet();
    const findMarked = (root, depth) => {
      if (!root || depth > 15 || seenRoots.has(root)) return null;
      seenRoots.add(root);
      try {
        const hit = root.querySelector('[data-obto-target="' + o.marker + '"]');
        if (hit) return hit;
      } catch (_) {}
      const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (let i = 0; i < els.length; i += 1) {
        const e = els[i];
        if (e.hasAttribute && e.hasAttribute(HOST_ATTR)) continue;
        if (e.shadowRoot) {
          const deep = findMarked(e.shadowRoot, depth + 1);
          if (deep) return deep;
        }
      }
      return null;
    };
    const el = findMarked(document, 0);
    if (el) {
      try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (_) {}
      await wait(40);
      const pt = centerOf(el);
      if (pt) {
        await moveTo(pt.x, pt.y, 340);
        popRipple(pt.x, pt.y);
        if (action === 'click') await wait(160);
        return { ok: true };
      }
    }
  }

  if (action === 'open') {
    await moveTo(vw * 0.44, vh * 0.28, 360);
    popRipple(state.x, state.y);
  } else if (action === 'read' || action === 'find') {
    const nodes = Array.from(document.querySelectorAll('h1,h2,main,[role="main"],article,[role="listitem"],[role="option"],p,a[href]')).filter((el) => {
      if (el.closest('[' + HOST_ATTR + ']')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 14 && r.top >= 40 && r.top < vh - 60 && r.left >= 0 && r.left < vw - 40;
    });
    const p1 = nodes.length ? centerOf(nodes[0]) : { x: vw * 0.34, y: vh * 0.28 };
    const p2 = nodes.length > 3 ? centerOf(nodes[Math.min(nodes.length - 1, Math.floor(nodes.length * 0.45))]) : { x: vw * 0.58, y: vh * 0.52 };
    if (p1) await moveTo(p1.x, p1.y, 340);
    if (p2) {
      await moveTo(p2.x, p2.y, 340);
      popRipple(p2.x, p2.y);
    }
  } else if (action === 'scroll') {
    const dy = o.direction === 'up' ? -110 : 110;
    await moveTo(vw * 0.52, state.y + dy, 240);
  }
  return { ok: true };
}

function hideAgentVisual() {
  const host = document.getElementById('__obto_agent_visual__');
  if (host) { try { host.remove(); } catch (_) {} }
  window.__obtoVisualState = null;
  return { ok: true };
}

const ObtoPage = { collectPage, elementInfo, markTarget, markPoint, scrollPage, actOnTarget, showAgentVisual, hideAgentVisual };
if (typeof module !== 'undefined' && module.exports) module.exports = ObtoPage;
else self.ObtoPage = ObtoPage;
