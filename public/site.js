'use strict';
(function () {
  // Mobile navigation
  const toggle = document.querySelector('.nav-toggle');
  const links = document.querySelector('.nav-links');
  if (toggle && links) {
    const close = () => { links.classList.remove('open'); toggle.setAttribute('aria-expanded', 'false'); };
    toggle.addEventListener('click', () => {
      const open = links.classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(open));
    });
    links.querySelectorAll('a').forEach(link => link.addEventListener('click', close));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && links.classList.contains('open')) { close(); toggle.focus(); } });
    window.matchMedia('(min-width: 761px)').addEventListener('change', e => { if (e.matches) close(); });
  }

  // Click-to-copy (CESPy install command, SHA-256 checksum)
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise((resolve, reject) => {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      ok ? resolve() : reject(new Error('copy failed'));
    });
  }
  document.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', () => {
      const text = btn.getAttribute('data-copy');
      const status = btn.parentElement.querySelector('.copy-status');
      const original = btn.textContent;
      copyText(text).then(() => {
        if (status) { status.textContent = 'Copied'; setTimeout(() => { status.textContent = ''; }, 1800); }
        else { btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = original; }, 1800); }
      }).catch(() => {
        if (status) { status.textContent = text; setTimeout(() => { status.textContent = ''; }, 3000); }
      });
    });
  });

  // DeepScan / Resolve showcase tabs
  const tabs = Array.from(document.querySelectorAll('.tab[role="tab"]'));
  function selectTab(tab) {
    tabs.forEach(t => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !on;
    });
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', e => {
      let next = null;
      if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
      if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (next) { e.preventDefault(); selectTab(next); next.focus(); }
    });
  });

  // Monthly / annual pricing toggle
  const billingButtons = Array.from(document.querySelectorAll('.billing-option'));
  function setBilling(period) {
    billingButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.billing === period)));
    document.querySelectorAll('[data-monthly]').forEach(el => { el.hidden = period !== 'monthly'; });
    document.querySelectorAll('[data-annual]').forEach(el => { el.hidden = period !== 'annual'; });
  }
  billingButtons.forEach(b => b.addEventListener('click', () => setBilling(b.dataset.billing)));

  // Stripe checkout hooks: follow the Payment Link when one is configured,
  // otherwise open the contact dialog for that plan.
  const dialog = document.getElementById('checkout-dialog');
  document.querySelectorAll('.stripe-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const url = (btn.getAttribute('data-stripe-url') || '').trim();
      if (/^https:\/\/buy\.stripe\.com\//.test(url)) { window.location.href = url; return; }
      if (!dialog) return;
      const plan = btn.getAttribute('data-plan-name') || 'DeepScan & Resolve';
      dialog.querySelector('[data-dialog-plan]').textContent = plan;
      dialog.querySelector('[data-dialog-price]').textContent = btn.getAttribute('data-plan-price') || '';
      dialog.querySelector('[data-dialog-mail]').href = 'mailto:danny@mercysystems.com?subject=' +
        encodeURIComponent('Purchase Request: ' + plan) + '&body=' +
        encodeURIComponent('Hello,\n\nI would like to purchase ' + plan + ' (' + (btn.getAttribute('data-plan-price') || '') + ').\n\nOrganization:\nNumber of seats:\n');
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    });
  });
  if (dialog) {
    dialog.querySelectorAll('[data-dialog-close]').forEach(b => b.addEventListener('click', () => dialog.close()));
  }
})();
