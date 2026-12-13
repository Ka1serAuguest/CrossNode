// No project data, IPC or external resources in the early document.
((dark) => {
  if (window.top !== window || location.href !== 'about:blank') return;
  function paint() {
    if (location.href !== 'about:blank' || !document.body || document.getElementById('cn-start')) return;
    const stage = document.createElement('div');
    stage.id = 'cn-start';
    stage.setAttribute('role', 'status');
    stage.style.cssText = 'position:fixed;inset:0;display:grid;place-content:center;justify-items:center;gap:16px;user-select:none;font:600 18px/24px "Segoe UI",sans-serif';
    stage.style.background = dark ? '#0a0a0a' : '#f0eee6';
    stage.style.color = dark ? '#f2ede4' : '#28231e';
    stage.innerHTML = `<svg aria-hidden="true" width="50" height="50" viewBox="0 0 32 32">
      <circle cx="9" cy="20" r="6" fill="#ed7949"/>
      <circle cx="7.4" cy="19" r="1.1" fill="#2a211a"/>
      <circle cx="10.6" cy="19" r="1.1" fill="#2a211a"/>
      <circle cx="23" cy="12" r="6" fill="${dark ? '#d29dbc' : '#934d71'}"/>
      <rect x="11" y="14.2" width="10" height="3.6" rx="1.8" fill="currentColor" transform="rotate(-34 16 16)"/>
    </svg><span>Crossnode</span>`;
    document.body.appendChild(stage);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stage.querySelector('svg').animate([{opacity: 1}, {opacity: 0.55}, {opacity: 1}], {duration: 1400, iterations: Infinity});
    }
  }
  if (document.body) paint();
  else document.addEventListener('DOMContentLoaded', paint, {once: true});
})(__CROSSNODE_DARK__);
