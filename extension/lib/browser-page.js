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
  document.querySelectorAll('[data-obto-ref]').forEach((e) => e.removeAttribute('data-obto-ref'));
  const refs = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (refs.length >= max.refs) break;
    if (el.closest('[data-obto-overlay]')) continue;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if ((r.width === 0 && r.height === 0) || st.visibility === 'hidden' || st.display === 'none') continue;
    n += 1;
    el.setAttribute('data-obto-ref', String(n));
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    let role = el.getAttribute('role');
    if (!role) {
      if (tag === 'a') role = 'link';
      else if (tag === 'button' || type === 'submit' || type === 'button') role = 'button';
      else if (tag === 'select') role = 'select';
      else if (type === 'checkbox' || type === 'radio') role = type;
      else role = 'textbox';
    }
    const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
    const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? el.value : '';
    const name = (el.getAttribute('aria-label') || label || el.getAttribute('placeholder') || el.innerText ||
      btnValue || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const item = { ref: n, role, name };
    if (tag === 'a') item.href = el.href.split('#')[0].split('?')[0];
    if (type === 'password') item.sensitive = true;
    refs.push(item);
  }
  const text = (document.body ? document.body.innerText : '').slice(0, max.text);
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
  document.querySelectorAll('[data-obto-target]').forEach((e) => e.removeAttribute('data-obto-target'));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return !((r.width === 0 && r.height === 0) || st.visibility === 'hidden' || st.display === 'none');
  };
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  let el = null;
  if (/^\d{1,4}$/.test(t)) el = document.querySelector('[data-obto-ref="' + t + '"]');
  if (!el) {
    const q = norm(t);
    const fields = 'input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,[contenteditable="true"],[role=textbox]';
    const clicks = 'button,a[href],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],input[type=submit],input[type=button],input[type=checkbox],input[type=radio],summary,label';
    const nameOf = (e) => norm([e.getAttribute('aria-label'), e.labels && e.labels[0] ? e.labels[0].innerText : '',
      e.getAttribute('placeholder'), e.getAttribute('title'), e.innerText, e.value && /submit|button/.test(e.type || '') ? e.value : ''].join(' '));
    const pool = Array.from(document.querySelectorAll(kind === 'type' ? fields : clicks)).filter(visible);
    el = pool.find((e) => norm(e.getAttribute('aria-label')) === q || norm(e.innerText) === q) ||
      pool.find((e) => nameOf(e).indexOf(q) !== -1) || null;
  }
  if (!el) return { found: false };
  el.setAttribute('data-obto-target', marker);
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const btnValue = tag === 'input' && (type === 'submit' || type === 'button') ? el.value : '';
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
      text: ((el.innerText || '') + ' ' + btnValue + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim().slice(0, 200),
    },
  };
}

// Extension step 2: act on the marked element (after the guards allowed it).
function actOnTarget(marker, kind, text) {
  const el = document.querySelector('[data-obto-target="' + marker + '"]');
  if (!el) return { ok: false, error: 'target_gone' };
  el.removeAttribute('data-obto-target');
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (_) {}
  if (kind === 'click') {
    el.click();
    return { ok: true };
  }
  el.focus();
  if (el.isContentEditable) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, String(text));
    return { ok: true };
  }
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value');
  if (setter && setter.set) setter.set.call(el, String(text)); else el.value = String(text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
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
    const el = document.querySelector('[data-obto-target="' + o.marker + '"]');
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

const ObtoPage = { collectPage, elementInfo, markTarget, actOnTarget, showAgentVisual, hideAgentVisual };
if (typeof module !== 'undefined' && module.exports) module.exports = ObtoPage;
else self.ObtoPage = ObtoPage;
