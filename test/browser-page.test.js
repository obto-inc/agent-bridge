'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { collectPage, markTarget, markPoint, scrollPage, actOnTarget } = require('../src/browser-page');

// Minimal DOM harness supporting open shadowRoot, querySelector/All, and events.
function makeDom() {
  class FakeEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init || {});
    }
  }

  class FakeNode {
    constructor(nodeType, tagName) {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toUpperCase() : '';
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = Object.create(null);
      this.shadowRoot = null;
      this._rect = { left: 10, top: 20, width: 100, height: 30 };
      this._style = { display: 'block', visibility: 'visible' };
      this._events = [];
      this._clicked = 0;
      this._focused = false;
      this.href = '';
      this.value = '';
      this.id = '';
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
    removeAttribute(k) { delete this.attrs[k]; }
    getBoundingClientRect() { return this._rect; }
    scrollIntoView() {}
    focus() { this._focused = true; }
    dispatchEvent(ev) { this._events.push(ev); return true; }
    click() { this._clicked += 1; this._events.push({ type: 'click' }); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      const parts = sel.split(',').map((s) => s.trim());
      return parts.some((p) => {
        if (p === '*') return true;
        if (p === '[data-obto-overlay]') return this.hasAttribute('data-obto-overlay');
        if (p === '[data-obto-ref]') return this.hasAttribute('data-obto-ref');
        if (p === '[data-obto-target]') return this.hasAttribute('data-obto-target');
        const eq = /^\[([a-z0-9-]+)="([^"]*)"\]$/i.exec(p);
        if (eq) return this.getAttribute(eq[1]) === eq[2];
        const roleM = /^\[role=([a-z]+)\]$/i.exec(p);
        if (roleM) return this.getAttribute('role') === roleM[1];
        if (p === 'a[href]') return this.tagName === 'A' && !!this.href;
        if (p === 'button') return this.tagName === 'BUTTON';
        if (p.startsWith('input:not(')) return this.tagName === 'INPUT' && this.getAttribute('type') !== 'hidden';
        return this.tagName.toLowerCase() === p.toLowerCase();
      });
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    get innerText() {
      return this.textContent;
    }
  }

  const el = (tag, attrs, text) => {
    const n = new FakeNode(1, tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k === 'href') n.href = v;
      else n.setAttribute(k, v);
    });
    if (text) {
      const t = new FakeNode(3);
      t.nodeValue = text;
      n.appendChild(t);
    }
    return n;
  };
  const attachShadow = (host) => {
    const sr = new FakeNode(11);
    host.shadowRoot = sr;
    return sr;
  };

  const doc = new FakeNode(11);
  const body = el('body');
  doc.body = body;
  doc.documentElement = body;
  doc.appendChild(body);
  return { doc, body, el, attachShadow, FakeEvent };
}

function withDom(dom, fn) {
  const prev = {
    document: global.document,
    window: global.window,
    getComputedStyle: global.getComputedStyle,
    PointerEvent: global.PointerEvent,
    MouseEvent: global.MouseEvent,
    Event: global.Event,
  };
  global.document = dom.doc;
  global.window = {};
  global.getComputedStyle = (n) => (n && n._style) || { display: 'block', visibility: 'visible' };
  global.PointerEvent = dom.FakeEvent;
  global.MouseEvent = dom.FakeEvent;
  global.Event = dom.FakeEvent;
  try { return fn(); } finally {
    Object.assign(global, prev);
  }
}

test('collectPage pierces nested open Shadow DOM for text and interactive refs', () => {
  const dom = makeDom();
  const shell = dom.el('sn-canvas-main');
  dom.body.appendChild(shell);
  const sr1 = dom.attachShadow(shell);
  const heading = dom.el('h1', {}, 'My Learning Dashboard');
  sr1.appendChild(heading);

  const card = dom.el('now-card');
  sr1.appendChild(card);
  const sr2 = dom.attachShadow(card);
  const certText = dom.el('p', {}, 'Certified System Administrator (CSA) - Active');
  const btn = dom.el('button', { 'aria-label': 'View Credentials' }, 'Credentials');
  const link = dom.el('a', { href: 'https://learning.servicenow.com/creds?foo=1' }, 'Transcript');
  sr2.appendChild(certText);
  sr2.appendChild(btn);
  sr2.appendChild(link);

  // Overlay must still be ignored
  const overlay = dom.el('div', { 'data-obto-overlay': '1' });
  overlay.appendChild(dom.el('button', {}, 'OBTO Stop'));
  dom.body.appendChild(overlay);

  const res = withDom(dom, () => collectPage({ refs: 50, text: 5000 }));
  assert.match(res.text, /My Learning Dashboard/);
  assert.match(res.text, /Certified System Administrator \(CSA\) - Active/);
  assert.doesNotMatch(res.text, /OBTO Stop/);
  assert.strictEqual(res.refs.length, 2);
  assert.deepStrictEqual(res.refs[0], { ref: 1, role: 'button', name: 'View Credentials' });
  assert.deepStrictEqual(res.refs[1], { ref: 2, role: 'link', name: 'Transcript', href: 'https://learning.servicenow.com/creds' });
});

test('markTarget and actOnTarget pierce Shadow DOM and dispatch pointer+mouse click sequence', () => {
  const dom = makeDom();
  const host = dom.el('sn-header');
  dom.body.appendChild(host);
  const sr = dom.attachShadow(host);
  const menuBtn = dom.el('button', { 'aria-label': 'Divyansh Verma' }, 'Divyansh Verma');
  sr.appendChild(menuBtn);

  withDom(dom, () => {
    const page = collectPage({ refs: 50, text: 5000 });
    assert.strictEqual(page.refs.length, 1);

    const marked = markTarget('1', 'click', 'm123');
    assert.strictEqual(marked.found, true);
    assert.strictEqual(marked.info.ariaLabel, 'Divyansh Verma');
    assert.strictEqual(menuBtn.getAttribute('data-obto-target'), 'm123');

    const acted = actOnTarget('m123', 'click', '');
    assert.deepStrictEqual(acted, { ok: true });
    assert.strictEqual(menuBtn.getAttribute('data-obto-target'), null);
    assert.strictEqual(menuBtn._focused, true);
    assert.strictEqual(menuBtn._clicked, 1);
    const types = menuBtn._events.map((e) => e.type);
    assert.deepStrictEqual(types, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    assert.strictEqual(menuBtn._events[0].composed, true);
    assert.strictEqual(menuBtn._events[1].composed, true);
  });
});

test('markTarget finds Shadow DOM button by visible text when no ref is given', () => {
  const dom = makeDom();
  const host = dom.el('sn-nav');
  dom.body.appendChild(host);
  const sr = dom.attachShadow(host);
  const btn = dom.el('button', {}, 'My Credentials');
  sr.appendChild(btn);

  const marked = withDom(dom, () => markTarget('My Credentials', 'click', 'm999'));
  assert.strictEqual(marked.found, true);
  assert.strictEqual(btn.getAttribute('data-obto-target'), 'm999');
});

test('markPoint finds the element drawn at x/y through Shadow DOM and actOnTarget clicks at that point', () => {
  const dom = makeDom();
  const host = dom.el('sn-header');
  dom.body.appendChild(host);
  const sr = dom.attachShadow(host);
  const btn = dom.el('button', { 'aria-label': 'Account menu' });
  sr.appendChild(btn);
  const span = dom.el('span', {}, 'DV');
  btn.appendChild(span);
  span.parentElement = btn;
  dom.doc.elementFromPoint = () => host;
  sr.elementFromPoint = () => span;

  withDom(dom, () => {
    global.window = { innerWidth: 1200, innerHeight: 800 };
    const marked = markPoint(640, 30, 'click', 'mpt1');
    assert.strictEqual(marked.found, true);
    assert.strictEqual(marked.info.ariaLabel, 'Account menu');
    assert.strictEqual(span.getAttribute('data-obto-target'), 'mpt1');
    assert.strictEqual(span.getAttribute('data-obto-pt'), '640,30');
    const acted = actOnTarget('mpt1', 'click', '');
    assert.deepStrictEqual(acted, { ok: true });
    assert.strictEqual(span._clicked, 1);
    assert.strictEqual(span._events[0].clientX, 640);
    assert.strictEqual(span._events[0].clientY, 30);
    assert.strictEqual(span.getAttribute('data-obto-pt'), null);
  });
});

test('markPoint refuses a point outside the viewport and a type with no field there', () => {
  const dom = makeDom();
  const div = dom.el('div', {}, 'Dashboard');
  dom.body.appendChild(div);
  dom.doc.elementFromPoint = () => div;
  withDom(dom, () => {
    global.window = { innerWidth: 1200, innerHeight: 800 };
    assert.strictEqual(markPoint(5000, 10, 'click', 'a').error, 'point_outside_view');
    assert.strictEqual(markPoint(10, 10, 'type', 'b').error, 'no_field_at_point');
    assert.strictEqual(markPoint(10, 10, 'click', 'c').found, true);
  });
});

test('scrollPage scrolls the inner container when the window cannot move, and says when nothing moved', () => {
  const dom = makeDom();
  const host = dom.el('sn-page');
  dom.body.appendChild(host);
  const sr = dom.attachShadow(host);
  const panel = dom.el('div', {}, 'My exams');
  sr.appendChild(panel);
  panel._style = { display: 'block', visibility: 'visible', overflowY: 'auto' };
  panel.scrollHeight = 2000;
  panel.clientHeight = 500;
  panel.scrollTop = 0;
  withDom(dom, () => {
    global.window = { innerWidth: 1200, innerHeight: 800, scrollY: 0, scrollBy() {} };
    const r1 = scrollPage('down');
    assert.strictEqual(r1.moved, true);
    assert.strictEqual(r1.target, 'div');
    assert.strictEqual(panel.scrollTop, 400);
    panel.scrollTop = 1500;
    const r2 = scrollPage('down');
    assert.strictEqual(r2.moved, false);
    assert.strictEqual(r2.atEnd, true);
  });
});

test('collectPage lists image alt text, such as certification badge names', () => {
  const dom = makeDom();
  const host = dom.el('sn-exams');
  dom.body.appendChild(host);
  const sr = dom.attachShadow(host);
  sr.appendChild(dom.el('h2', {}, 'My Current Exams'));
  sr.appendChild(dom.el('img', { alt: 'Certified System Administrator' }));
  sr.appendChild(dom.el('img', { alt: '' }));
  const page = withDom(dom, () => collectPage({ refs: 50, text: 5000 }));
  assert.ok(/Images \(alt text\): Certified System Administrator/.test(page.text), page.text);
});
