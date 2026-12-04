/* Homepage hero: live transaction network + cursor spotlight.
   Starts itself every time the homepage is drawn (the page redraws the
   homepage once it has loaded), and waits for the hero to have a real size. */
(() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const MINT = '217,243,106';
  const CREAM = '247,246,240';

  let hero = null, canvas = null, ctx = null;
  let w = 0, h = 0, dpr = 1;
  let nodes = [], packets = [], pulses = [];
  let pointer = { x: -999, y: -999, active: false };
  let glow = 0;
  let raf = 0, nextSpawn = 0, last = performance.now();
  let running = false;

  function resize() {
    if (!hero || !canvas) return;
    const r = hero.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = r.width; h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    buildNodes();
  }

  function buildNodes() {
    const count = Math.max(14, Math.min(44, Math.round((w * h) / 22000)));
    nodes = Array.from({ length: count }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      vx: (Math.random() - .5) * .18,
      vy: (Math.random() - .5) * .18,
      r: Math.random() < .18 ? 2.6 : 1.6
    }));
  }

  function nearest(x, y, skip) {
    let best = null, bd = Infinity;
    for (const n of nodes) {
      if (n === skip) continue;
      const d = (n.x - x) ** 2 + (n.y - y) ** 2;
      if (d < bd) { bd = d; best = n; }
    }
    return best;
  }

  function spawnPacket() {
    if (nodes.length < 2 || packets.length > 26) return;
    const from = nodes[(Math.random() * nodes.length) | 0];
    const to = nearest(from.x, from.y, from);
    if (!to) return;
    const d = Math.hypot(to.x - from.x, to.y - from.y);
    if (d < 40) return;
    packets.push({ from, to, t: 0, speed: .55 + Math.random() * .5, kind: Math.random() < .22 ? 'check' : 'coin' });
  }

  function coin(x, y, a) {
    ctx.globalAlpha = a;
    ctx.strokeStyle = `rgba(${MINT},.95)`;
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(x, y, 3.4, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = `rgba(${MINT},.35)`;
    ctx.beginPath(); ctx.arc(x, y, 1.4, 0, Math.PI * 2); ctx.fill();
  }

  function check(x, y, a) {
    ctx.globalAlpha = a;
    ctx.strokeStyle = `rgba(${MINT},.95)`;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x - 3, y); ctx.lineTo(x - .6, y + 2.6); ctx.lineTo(x + 3.4, y - 2.8); ctx.stroke();
  }

  function draw(now) {
    if (!running || !ctx) return;
    const dt = Math.min(40, now - last); last = now;
    ctx.clearRect(0, 0, w, h);

    for (const n of nodes) {
      n.x += n.vx * dt * .06; n.y += n.vy * dt * .06;
      if (n.x < -10) n.x = w + 10; if (n.x > w + 10) n.x = -10;
      if (n.y < -10) n.y = h + 10; if (n.y > h + 10) n.y = -10;
    }

    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < 130) {
          ctx.globalAlpha = (1 - d / 130) * .16;
          ctx.strokeStyle = `rgba(${CREAM},1)`;
          ctx.lineWidth = .7;
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
      }
    }

    for (const n of nodes) {
      ctx.globalAlpha = .5;
      ctx.fillStyle = `rgba(${CREAM},1)`;
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.fill();
    }

    nextSpawn -= dt;
    if (nextSpawn <= 0) { spawnPacket(); nextSpawn = 260 + Math.random() * 420; }

    for (let i = packets.length - 1; i >= 0; i--) {
      const p = packets[i];
      p.t += (dt / 1000) * p.speed;
      const x = p.from.x + (p.to.x - p.from.x) * p.t;
      const y = p.from.y + (p.to.y - p.from.y) * p.t;
      const trail = Math.max(0, p.t - .18);
      const tx = p.from.x + (p.to.x - p.from.x) * trail;
      const ty = p.from.y + (p.to.y - p.from.y) * trail;
      const grad = ctx.createLinearGradient(tx, ty, x, y);
      grad.addColorStop(0, `rgba(${MINT},0)`);
      grad.addColorStop(1, `rgba(${MINT},.55)`);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = grad; ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(x, y); ctx.stroke();
      if (p.kind === 'check') check(x, y, 1); else coin(x, y, 1);
      if (p.t >= 1) {
        pulses.push({ x: p.to.x, y: p.to.y, t: 0 });
        packets.splice(i, 1);
      }
    }

    for (let i = pulses.length - 1; i >= 0; i--) {
      const s = pulses[i];
      s.t += dt / 700;
      if (s.t >= 1) { pulses.splice(i, 1); continue; }
      ctx.globalAlpha = (1 - s.t) * .5;
      ctx.strokeStyle = `rgba(${MINT},1)`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(s.x, s.y, 4 + s.t * 22, 0, Math.PI * 2); ctx.stroke();
    }

    glow += ((pointer.active ? 1 : 0) - glow) * .08;
    if (glow > .01) {
      const r = 220;
      const g = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, r);
      g.addColorStop(0, `rgba(${MINT},${.16 * glow})`);
      g.addColorStop(.45, `rgba(${MINT},${.05 * glow})`);
      g.addColorStop(1, `rgba(${MINT},0)`);
      ctx.globalAlpha = 1;
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(pointer.x, pointer.y, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = .35 * glow;
      ctx.strokeStyle = `rgba(${MINT},1)`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(pointer.x, pointer.y, 46, 0, Math.PI * 2); ctx.stroke();
    }

    ctx.globalAlpha = 1;
    raf = requestAnimationFrame(draw);
  }

  function move(e) {
    if (!hero) return;
    const r = hero.getBoundingClientRect();
    pointer.x = e.clientX - r.left;
    pointer.y = e.clientY - r.top;
    pointer.active = true;
    hero.style.setProperty('--mx', pointer.x + 'px');
    hero.style.setProperty('--my', pointer.y + 'px');
    hero.classList.add('is-lit');
  }

  function leave() {
    pointer.active = false;
    if (hero) hero.classList.remove('is-lit');
  }

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
    raf = 0;
  }

  function start() {
    hero = document.querySelector('.hero');
    canvas = hero && hero.querySelector('.hero-fx');
    if (!hero || !canvas) return;
    ctx = canvas.getContext('2d');
    if (!ctx) return;

    stop();
    nodes = []; packets = []; pulses = [];
    pointer = { x: -999, y: -999, active: false };
    glow = 0; nextSpawn = 0; last = performance.now();
    hero.classList.remove('is-lit');

    if (!hero.dataset.fxBound) {
      hero.dataset.fxBound = '1';
      hero.addEventListener('pointermove', move, { passive: true });
      hero.addEventListener('pointerleave', leave);
    }

    resize();
    if (!w || !h) {
      // hero not laid out yet: measure again on the next frames
      let tries = 0;
      const wait = () => {
        resize();
        if ((!w || !h) && tries++ < 60) requestAnimationFrame(wait);
      };
      requestAnimationFrame(wait);
    }

    running = true;
    if (reduce) {
      nextSpawn = 0;
      for (let i = 0; i < 10; i++) spawnPacket();
      for (const p of packets) p.t = Math.random();
      draw(performance.now());
      stop();
      return;
    }
    raf = requestAnimationFrame(draw);
  }

  window.addEventListener('resize', () => { if (running) resize(); });
  window.addEventListener('hashchange', () => {
    if (location.hash.replace(/^#/, '').split('?')[0] || '/') {
      const raw = location.hash.replace(/^#/, '').split('?')[0] || '/';
      if (raw === '/') setTimeout(start, 0);
      else stop();
    }
  });

  // The homepage is redrawn after the site finishes loading, so start
  // again whenever a new hero appears in the page.
  const observe = () => {
    const main = document.getElementById('app') || document.body;
    new MutationObserver(() => {
      const h = document.querySelector('.hero');
      if (h && h !== hero) start();
      else if (!h && running) stop();
    }).observe(main, { childList: true, subtree: true });
  };

  start();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { start(); observe(); });
  else observe();
})();
